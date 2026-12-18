// Edge Function: lembrete-evento-confirmado — pedido do usuário
// (2026-10-01, avaliação de conversão): achamos que 66,4% de quem
// CONFIRMA presença num evento gratuito não aparece — a hipótese mais
// provável não é desinteresse (a pessoa já disse "sim"), é esquecimento/
// fricção de agenda, já que o evento é de graça. Um lembrete automático
// no dia anterior ataca exatamente isso.
//
// Mesmo princípio de sempre: 100% determinístico (quem recebe o
// lembrete é decidido por regra fixa — evento_leads.resposta_convite =
// 'confirmado' + evento acontece amanhã), nenhuma IA envolvida — isto é
// só um lembrete factual, não precisa de "inteligência" nenhuma.
//
// Chamada por pg_cron 1x/dia (migracao_agendamento_lembrete_evento.sql),
// de manhã (10h Brasília) — dá um dia inteiro de antecedência mesmo pra
// evento à noite.
//
// Texto LIVRE só entrega dentro da janela de 24h. Desde 30/10/2026 o
// lembrete só sai para quem nos escreveu nas últimas 24h
// (_shared/janela-wpp.ts); os demais ficam sem lembrete até existir um
// modelo aprovado próprio para isso.
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { leadsComJanelaAberta, PAUSA_ENTRE_ENVIOS_MS } from "../_shared/janela-wpp.ts";
import { linkMapsDaFilial } from "../_shared/filiaisInfo.ts";

// 18/12/2026 (pedido do dono, comunicação só pelo robô): o lembrete vale para TODOS os inscritos
// (confirmados pela conversa ou inscritos no Ulisses), não só para quem está com a janela aberta.
// Fora da janela sai o modelo aprovado "lembrete_evento" (UTILITY):
//   "Olá, {{1}}! Passando para lembrar da {{2}}, que acontece em {{3}}. Se precisar de alguma
//    informação, é só responder esta mensagem. Até lá!"
// Modelo também conta no limite diário da Meta, que as campanhas usam: no máximo
// MAX_LEMBRETES_MODELO por dia, e nada sai por modelo com o pagamento do número pendente.
const MODELO_LEMBRETE = "lembrete_evento";
const MAX_LEMBRETES_MODELO = 60;


function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
    const cors = handleCors(req);
    if (cors) return cors;
    if (req.method !== "POST") return json({ ok: false, erro: "method_not_allowed" }, 405);

    const amanhaISO = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));

    const { data: eventosAmanha, error: erroEventos } = await supabaseAdmin
        .from("eventos")
        .select("id, nome, hora, filial, data")
        .eq("ativo", true)
        .eq("data", amanhaISO);
    if (erroEventos) return json({ ok: false, erro: "falha_buscar_eventos", detalhe: erroEventos.message }, 500);
    if (!eventosAmanha || eventosAmanha.length === 0) return json({ ok: true, processados: 0, motivo: "nenhum_evento_amanha" });

    const mapaEventos = new Map(eventosAmanha.map((e: any) => [e.id, e]));
    const idsEventos = eventosAmanha.map((e: any) => e.id);

    const { data: candidatos, error: erroCandidatos } = await supabaseAdmin
        .from("evento_leads")
        .select("id, evento_id, pessoaIdentificador, resposta_convite, origem")
        .in("evento_id", idsEventos)
        .or("resposta_convite.eq.confirmado,origem.eq.ulisses")
        .neq("resposta_convite", "recusado")
        .is("lembrete_enviado_em", null);
    if (erroCandidatos) return json({ ok: false, erro: "falha_buscar_candidatos", detalhe: erroCandidatos.message }, 500);
    if (!candidatos || candidatos.length === 0) return json({ ok: true, processados: 0, motivo: "nenhum_confirmado_pendente" });

    const idsLead = [...new Set(candidatos.map((c: any) => c.pessoaIdentificador))];
    const { data: leads } = await supabaseAdmin
        .from("leads_inscricoes")
        .select('pessoaIdentificador, pessoaNome, como_prefere_ser_chamado, filial')
        .in("pessoaIdentificador", idsLead);
    const mapaLeads = new Map((leads || []).map((l: any) => [String(l.pessoaIdentificador), l]));

    const filiaisUnicas = [...new Set([...(leads || []).map((l: any) => l.filial), ...eventosAmanha.map((e: any) => e.filial)].filter(Boolean))];
    const { data: filiais } = filiaisUnicas.length > 0
        ? await supabaseAdmin.from("filiais").select("nome, nome_com_preposicao, endereco, link_maps_ulisses").in("nome", filiaisUnicas)
        : { data: [] as any[] };
    const mapaFiliais = new Map((filiais || []).map((f: any) => [f.nome, f]));

    const urlWhatsappSend = `${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`;
    const authServiceRole = `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`;

    // Texto livre só sai para quem nos escreveu nas últimas 24h (ver
    // _shared/janela-wpp.ts). Quem está fora da janela fica sem envio e sem
    // marcação. Envios um por vez, com pausa: rajada já rendeu aviso da Meta.
    const janelaAberta = await leadsComJanelaAberta(idsLead.map(String));
    let enviados = 0, falharam = 0, semLead = 0, foraDaJanela = 0, porModelo = 0;
    let primeiro = true;
    // Modelo só com o número da agência sem pendência de pagamento (trava de 18/12/2026).
    const { data: pag } = await supabaseAdmin.from("whatsapp_pagamento").select("bloqueado")
        .eq("phone_number_id", Deno.env.get("WHATSAPP_PHONE_NUMBER_ID_DEFAULT") || "").maybeSingle();
    const modeloLiberado = pag?.bloqueado !== true;
    const diaSemana = (iso: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", weekday: "long" }).format(new Date(`${iso}T12:00:00Z`));
    const jaLembrados = new Set<string>();
    // Quem confirmou na conversa vem antes de quem só se inscreveu.
    const ordenados = [...(candidatos as any[])].sort((a, b) => Number(b.resposta_convite === "confirmado") - Number(a.resposta_convite === "confirmado"));
    for (const c of ordenados) {
        const pid = String(c.pessoaIdentificador);
        if (jaLembrados.has(pid)) continue; // inscrita em 2 atividades do mesmo dia: um lembrete só
        if (!janelaAberta.has(pid)) {
            const lead = mapaLeads.get(pid), evento = mapaEventos.get(c.evento_id);
            if (!lead || !evento) { semLead++; continue; }
            if (!modeloLiberado || porModelo >= MAX_LEMBRETES_MODELO) { foraDaJanela++; continue; }
            const bruto = String(lead.como_prefere_ser_chamado || (lead.pessoaNome || "").trim().split(/\s+/)[0] || "").trim();
            const nome = bruto ? bruto[0].toUpperCase() + bruto.slice(1).toLowerCase() : "tudo bem";
            const fEv = mapaFiliais.get(evento.filial) || {};
            const onde = fEv.nome_com_preposicao ? `, na Nova Acrópole ${fEv.nome_com_preposicao}` : "";
            const params = [nome, `atividade "${String(evento.nome).replace(/\s+/g, " ").trim()}"`,
                `${amanhaISO.slice(8, 10)}/${amanhaISO.slice(5, 7)} (${diaSemana(amanhaISO)})${evento.hora ? ", às " + String(evento.hora).slice(0, 5) : ""}${onde}`];
            const previa = `Olá, ${params[0]}! Passando para lembrar da ${params[1]}, que acontece em ${params[2]}. Se precisar de alguma informação, é só responder esta mensagem. Até lá!`;
            if (!primeiro) await new Promise((r) => setTimeout(r, PAUSA_ENTRE_ENVIOS_MS));
            primeiro = false;
            jaLembrados.add(pid);
            try {
                const resp = await fetch(urlWhatsappSend, {
                    method: "POST", headers: { "Content-Type": "application/json", Authorization: authServiceRole },
                    body: JSON.stringify({ pessoaIdentificador: c.pessoaIdentificador, tipo: "template", templateNome: MODELO_LEMBRETE, templateIdioma: "pt_BR",
                        templateParams: params, templatePreview: previa, atendenteNome: "Lembrete automático", origemEnvio: "manual" }),
                });
                const data = await resp.json();
                if (data?.ok) {
                    enviados++; porModelo++;
                    const agora = new Date().toISOString();
                    await supabaseAdmin.from("evento_leads").update({ lembrete_enviado_em: agora, lembrete_modelo_em: agora }).eq("id", c.id);
                } else falharam++;
            } catch { falharam++; }
            continue;
        }
        jaLembrados.add(pid);
        await (async () => {
            if (!primeiro) await new Promise((r) => setTimeout(r, PAUSA_ENTRE_ENVIOS_MS));
            primeiro = false;
            const lead = mapaLeads.get(String(c.pessoaIdentificador));
            const evento = mapaEventos.get(c.evento_id);
            if (!lead || !evento) { semLead++; return; }

            const nome = lead.como_prefere_ser_chamado || (lead.pessoaNome || "").split(" ")[0] || "";
            // O lugar é o da escola do EVENTO (antes usava a escola do cadastro, errado para evento de outra escola).
            const filialInfo = mapaFiliais.get(evento.filial) || mapaFiliais.get(lead.filial) || {};
            const filialFalada = filialInfo.nome_com_preposicao ? `na Nova Acrópole ${filialInfo.nome_com_preposicao}` : `na Nova Acrópole${evento.filial ? ` ${evento.filial}` : ""}`;
            // Pedido do usuário (2026-10-01): "quando colocar o endereço,
            // coloque sempre o link da localização do google maps" — texto
            // livre, sem link clicável separado, então o link entra como
            // uma frase própria logo depois do endereço.
            const endereco = filialInfo.endereco ? ` — ${filialInfo.endereco}` : "";
            const linkMapsTxt = linkMapsDaFilial(filialInfo);
            const linkMaps = linkMapsTxt ? `\nLocalização: ${linkMapsTxt}` : "";
            const horaTxt = evento.hora ? ` às ${String(evento.hora).slice(0, 5)}` : "";

            const texto = `Oi${nome ? `, ${nome}` : ""}! Passando só pra lembrar: amanhã é o dia da "${evento.nome}"${horaTxt}, aqui ${filialFalada}${endereco}.${linkMaps}\nTe esperamos! 🙏`;

            try {
                const resp = await fetch(urlWhatsappSend, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Authorization: authServiceRole },
                    body: JSON.stringify({ pessoaIdentificador: c.pessoaIdentificador, tipo: "texto", texto, atendenteNome: "Lembrete automático", origemEnvio: "manual" }),
                });
                const data = await resp.json();
                // Marca só quando saiu de verdade (antes marcava antes e quem era bloqueado nunca era tentado de novo).
                if (data?.ok) { enviados++; await supabaseAdmin.from("evento_leads").update({ lembrete_enviado_em: new Date().toISOString() }).eq("id", c.id); }
                else falharam++;
            } catch {
                falharam++;
            }
        })();
    }

    return json({ ok: true, processados: candidatos.length, enviados, falharam, por_modelo: porModelo, sem_lead_ou_evento: semLead, fora_da_janela: foraDaJanela, modelo_liberado: modeloLiberado });
});
