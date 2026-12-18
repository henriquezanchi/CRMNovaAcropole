// Edge Function: campanha-responder — responde sozinho quem respondeu a um
// convite de campanha (04/11/2026, pedido do usuário, primeiro uso: Dia
// Mundial da Filosofia 2026). Prazo: até 1 minuto em horário comercial e até
// 5 minutos fora dele, sem esperar atendente.
//
// Disparo:
//   - whatsapp-webhook, em horário comercial, logo que a mensagem chega
//     ({pessoa, mensagem_id}); espera ~20s para juntar mensagens em sequência.
//   - cron a cada minuto ({acao:"varrer"}): rede de segurança e horário
//     não comercial (espera 2,5 min depois da última mensagem).
//   - {acao:"simular", conversa:[{de:"lead"|"escola", texto}], pessoa?, filial?}
//     gera a resposta sem enviar nem gravar nada (treino do robô).
//
// O robô fala como a equipe da escola, conhece o evento, a escola de origem do
// lead (endereço e próximas atividades) e as demais escolas da região, para o
// caso de a pessoa morar ou trabalhar perto de outra unidade.
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { alterarTags } from "../_shared/tags.ts";
import { montarTabelaDiasSemana } from "../_shared/calendario.ts";
import { chamarClaude } from "../_shared/anthropic.ts";
import { montarHistoricoWpp } from "../_shared/historico-wpp.ts";
import { linkMapsDaFilial } from "../_shared/filiaisInfo.ts";
import { ehRespostaAutomatica } from "../_shared/resposta-automatica.ts";
import { chamarUlisses } from "../_shared/ulisses.ts";
import { ditoPelaPessoa, emailValido, eventoNoUlisses, inscreverPeloRobo, nomeCompletoValido, primeiraAulaLivre, textoFichaEscola } from "../_shared/robo-escola.ts";

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY");
const MODELO = Deno.env.get("CAMPANHA_MODELO_IA") ?? "claude-sonnet-5-5"; // Sonnet 4.5 aposentado em 30/11/2026
const MODELO_RESERVA = "claude-haiku-4-5-20251001";
const NOME_ATENDENTE = "Assistente da campanha (IA)";
const FUSO = "America/Sao_Paulo";
const LIMITE_HISTORICO = 40;

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

function hojeBrasilia(d = new Date()) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: FUSO }).format(d);
}

// Seg-sex 8h-18h, sábado 8h-12h (Brasília).
// Horário de resposta (pedido do usuário, 04/11/2026), todos os dias:
//   8h-20h responde; 20h-22h só se a janela de 24h (contada da última mensagem
//   da pessoa) fechar antes das 8h do dia seguinte, ou se a conversa estiver em
//   andamento (conversaEmAndamento); 22h-8h não responde.
//   Às 8h a varredura pega quem escreveu à noite.
export function podeResponderAgora(ultimaEntradaISO: string, agora = new Date(), conversaEmAndamento = false): boolean {
    const hora = Number(new Intl.DateTimeFormat("en-US", { timeZone: FUSO, hour: "numeric", hour12: false }).format(agora)) % 24;
    if (hora >= 8 && hora < 20) return true;
    if (hora < 20 || hora >= 22) return false;
    if (conversaEmAndamento) return true;
    const amanha = new Date(agora.getTime() + 24 * 3600 * 1000);
    const proximas8h = new Date(`${hojeBrasilia(amanha)}T08:00:00-03:00`);
    const fechaJanela = new Date(new Date(ultimaEntradaISO).getTime() + 24 * 3600 * 1000);
    return fechaJanela < proximas8h;
}

export function horarioComercial(d = new Date()): boolean {
    const partes = new Intl.DateTimeFormat("en-US", { timeZone: FUSO, weekday: "short", hour: "numeric", hour12: false }).formatToParts(d);
    const dia = partes.find((p) => p.type === "weekday")?.value;
    const hora = Number(partes.find((p) => p.type === "hour")?.value) % 24;
    if (dia === "Sun") return false;
    if (dia === "Sat") return hora >= 8 && hora < 12;
    return hora >= 8 && hora < 18;
}

function dataBR(iso: string | null | undefined): string {
    if (!iso) return "";
    const [a, m, d] = String(iso).slice(0, 10).split("-");
    return `${d}/${m}/${a}`;
}

function listaTags(v: unknown): string[] {
    try {
        let x: unknown = v;
        for (let i = 0; i < 3 && typeof x === "string"; i++) x = JSON.parse(x);
        return Array.isArray(x) ? x.map(String) : [];
    } catch { return []; }
}

async function campanhaDoLead(pessoa: string) {
    const { data } = await supabaseAdmin.from("campanha_fila")
        .select("campanha_id, enviado_em, evento_id, campanhas_whatsapp!inner(*)")
        .eq("pessoaIdentificador", pessoa).eq("status", "enviado").eq("campanhas_whatsapp.ativa", true)
        .order("enviado_em", { ascending: false }).limit(1).maybeSingle();
    if (!data) return null;
    const c = (data as any).campanhas_whatsapp;
    // Campanha contínua (29/11/2026): o assunto da campanha muda com a agenda da escola. Quem foi
    // convidado para um evento continua sendo atendido sobre AQUELE evento enquanto ele não passa;
    // quem recebeu mensagem de relacionamento (ou cujo evento já passou), em modo relacionamento.
    if (c?.config?.continua) {
        const evFila = (data as any).evento_id as number | null;
        let ev: any = null;
        if (evFila) {
            const { data: e } = await supabaseAdmin.from("eventos").select("id, nome, data, hora").eq("id", evFila).maybeSingle();
            if (e && e.data >= hojeBrasilia()) ev = e;
        }
        const escola = c.config.escola || c.filiais?.[0] || "";
        const comuns = String(c.config.instrucoes || "").split("\n").filter((l: string) => /^- (Escola desta conversa|Curso de Filosofia para Viver)/.test(l));
        if (ev) {
            if (ev.id !== c.evento_id) {
                return { ...c, evento_id: ev.id, evento_data_curta: `${String(ev.data).slice(8, 10)}/${String(ev.data).slice(5, 7)}`,
                    config: { ...c.config, modo: "evento", instrucoes: [
                        `- A campanha convidou para "${ev.nome}", na Nova Acrópole ${escola}, dia ${String(ev.data).slice(8, 10)}/${String(ev.data).slice(5, 7)}. Use só os dados do evento acima (descrição, data, hora, link).`,
                        "- É importante se inscrever pelo link, porque as vagas são limitadas.",
                        "- Valor do evento: se não estiver na descrição, nunca diga que é gratuito nem dê valor; diga que vai ver e já passa.",
                        ...comuns].join("\n") } };
            }
            return c;
        }
        if (c.evento_id) {
            return { ...c, evento_id: null, evento_com_artigo: null, evento_data_curta: null, config: { ...c.config, modo: "relacionamento", instrucoes: [
                "- Esta não é uma campanha de convite para um evento específico: é uma conversa de relacionamento. A mensagem enviada perguntou o que a pessoa achou do último evento dela, se ela conseguiu ir ao evento em que se inscreveu, ou só se apresentou lembrando o interesse dela pela filosofia.",
                "- Objetivo: ouvir com interesse genuíno. Uma pergunta por vez, mensagens curtas.",
                "- Se a agenda tiver atividade da escola, pode convidar com nome, data, hora e link copiados da agenda. Sem atividade na agenda, nunca prometa nem invente.",
                ...comuns].join("\n") } };
        }
    }
    return c;
}

async function descreverEvento(eventoId: number) {
    const { data: ev } = await supabaseAdmin.from("eventos")
        .select("id, filial, nome, data, hora, descricao, link_inscricao, imagem_url, capacidade, evento_id_ulisses").eq("id", eventoId).maybeSingle();
    return ev;
}

async function escolasDaRegiao(filiais: string[], hojeISO: string): Promise<{ texto: string; comTurma: string[]; links: string[]; eventos: { nome: string; link: string; data: string; filial: string }[]; soResponde: Map<string, string>; primeiraAulaLivre: string[] }> {
    const { data: fs } = await supabaseAdmin.from("filiais")
        .select("nome, nome_com_preposicao, endereco, link_maps_ulisses, valor_mensalidade, instagram, horario_aulas, mercurio_unidade, somente_responder, contato_escola, ficha_robo").in("nome", filiais);
    const ate = new Date(`${hojeISO}T12:00:00Z`); ate.setUTCDate(ate.getUTCDate() + 45);
    const { data: evs } = await supabaseAdmin.from("eventos")
        .select("filial, nome, tipo, data, hora, link_inscricao")
        .in("filial", filiais).eq("ativo", true).gte("data", hojeISO).lte("data", ate.toISOString().slice(0, 10))
        .order("data");
    // Turma aberta há menos de 2 semanas (30/11/2026, regra do usuário): sem aula experimental marcada, a pessoa
    // pode assistir a uma aula da turma nova sem compromisso. Aulas semanais no mesmo dia/hora da abertura.
    const desde = new Date(`${hojeISO}T12:00:00Z`); desde.setUTCDate(desde.getUTCDate() - 13);
    const { data: aberturas } = await supabaseAdmin.from("eventos")
        .select("filial, data, hora").in("filial", filiais).eq("ativo", true).eq("tipo", "Abertura de Turma")
        .gte("data", desde.toISOString().slice(0, 10)).lte("data", hojeISO).order("data", { ascending: false });
    // Também pela turma cadastrada no Mercúrio (programa principal, nível PP/N1), a fonte oficial: a abertura
    // nem sempre é cadastrada como evento (30/11/2026).
    const unidades = (fs || []).map((f: any) => f.mercurio_unidade).filter(Boolean);
    const { data: turmasMerc } = unidades.length ? await supabaseAdmin.from("mercurio_turmas")
        .select("unidade, inicio, horario").in("unidade", unidades).eq("tipo", "P").in("nivel", ["PP", "N1"])
        .gte("inicio", desde.toISOString().slice(0, 10)).lte("inicio", hojeISO).order("inicio", { ascending: false }) : { data: [] };
    const linhaTurmaRecente = (filial: string): string => {
        const unidade = (fs || []).find((f: any) => f.nome === filial)?.mercurio_unidade;
        const tm = (turmasMerc || []).find((t: any) => t.unidade === unidade);
        const a = (aberturas || []).find((e: any) => e.filial === filial) || (tm ? { data: tm.inicio, hora: tm.horario } : null);
        if (!a) return "";
        const limite = new Date(`${a.data}T12:00:00Z`); limite.setUTCDate(limite.getUTCDate() + 13);
        const proximas: string[] = [];
        for (let k = 0; k <= 2; k++) {
            const d = new Date(`${a.data}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 7 * k);
            const iso = d.toISOString().slice(0, 10);
            if (iso >= hojeISO && d <= limite) proximas.push(dataBR(iso));
        }
        if (!proximas.length) return "";
        return `\n   Turma nova do Curso de Filosofia para Viver, aberta em ${dataBR(a.data)}: nas 2 primeiras semanas dá para assistir a uma aula SEM COMPROMISSO (visita). Aulas: ${diaDaSemana(a.data)}${a.hora ? ", às " + String(a.hora).slice(0, 5) : ""}. Datas que aceitam visita: ${proximas.join(" e ")}.`;
    };
    const texto = (fs || []).map((f: any) => {
        const proprios = (evs || []).filter((e: any) => e.filial === f.nome && !/mundial da filosofia/i.test(e.nome));
        const vistos = new Set<string>();
        const lista = proprios.filter((e: any) => { const k = `${e.nome}|${e.data}`; if (vistos.has(k)) return false; vistos.add(k); return true; })
            .slice(0, 6)
            .map((e: any) => `   - ${dataBR(e.data)}${e.hora ? " " + String(e.hora).slice(0, 5) : ""}: ${e.nome}${e.tipo ? ` (${e.tipo})` : ""}${e.link_inscricao ? ` — inscrição: ${e.link_inscricao}` : ""}`);
        const mensalidade = Number(f.valor_mensalidade) > 0 ? `\n   Mensalidade do Curso de Filosofia para Viver: ${formatarReais(Number(f.valor_mensalidade))}` : "";
        const insta = f.instagram ? `\n   Instagram: ${f.instagram}` : "";
        const horario = f.horario_aulas ? `\n   Horário das aulas do Curso de Filosofia para Viver: ${f.horario_aulas} (o dia da semana depende da turma)` : "";
        // Escola que só responde (Alto da Glória, 04/12/2026): não convidamos por aqui; respondemos e indicamos a escola.
        const soResp = f.somente_responder
            ? `\n   ATENÇÃO: esta escola não faz convites por este WhatsApp. Responda o que a pessoa perguntou, sem convidar para nada, e indique o contato direto da escola: ${f.contato_escola || "(ainda não cadastrado: diga que vai passar o contato da escola)"}.`
            : "";
        return `• Nova Acrópole ${f.nome_com_preposicao || f.nome} [${f.nome}]\n   Endereço: ${f.endereco || "não cadastrado (não informe endereço; ofereça o mapa)"} — mapa: ${linkMapsDaFilial(f)}${mensalidade}${horario}${insta}${soResp}${linhaTurmaRecente(f.nome)}${textoFichaEscola(f.ficha_robo)}\n   Próximas atividades:\n${lista.length ? lista.join("\n") : "   - nenhuma cadastrada"}`;
    }).join("\n");
    // Escolas que têm turma nova ou aula experimental/abertura na agenda: só delas o robô pode falar de turma nova.
    const comTurma = (fs || []).filter((f: any) => linhaTurmaRecente(f.nome) || (evs || []).some((e: any) => e.filial === f.nome
        && (e.tipo === "Abertura de Turma" || /aula (experimental|inaugural)|nova turma|novas turmas|abertura de turma/i.test(String(e.nome)))))
        .map((f: any) => String(f.nome));
    return {
        texto,
        comTurma,
        links: [...(evs || []).map((e: any) => e.link_inscricao), ...(fs || []).map((f: any) => f.instagram)].filter(Boolean),
        eventos: (evs || []).map((e: any) => ({ nome: String(e.nome), link: String(e.link_inscricao || ""), data: String(e.data || ""), filial: String(e.filial || "") })),
        soResponde: new Map((fs || []).filter((f: any) => f.somente_responder).map((f: any) => [String(f.nome), String(f.contato_escola || "").trim()])),
        primeiraAulaLivre: (fs || []).filter((f: any) => primeiraAulaLivre(f.ficha_robo)).map((f: any) => String(f.nome)),
    };
}

async function contextoDoLead(pessoa: string) {
    const { data: lead } = await supabaseAdmin.from("leads_inscricoes")
        .select('"pessoaIdentificador", pessoaNome, como_prefere_ser_chamado, filial, tags, historico_eventos, resumo_ia, cidade, profissao, motivo_saida, data_saida')
        .eq("pessoaIdentificador", pessoa).maybeSingle();
    if (!lead) return null;
    const { data: memoria } = await supabaseAdmin.from("crm_memoria_conversa")
        .select("resumo, perfil, proximo_passo").eq("pessoa", pessoa).order("atualizado_em", { ascending: false }).limit(1).maybeSingle();
    return { lead, memoria };
}

async function historico(pessoa: string) {
    const { data } = await supabaseAdmin.from("mensagens_whatsapp")
        .select("id, direcao, corpo_texto, tipo, wa_status, criado_em")
        .eq("pessoaIdentificador", pessoa).order("criado_em", { ascending: false }).limit(LIMITE_HISTORICO);
    const msgs = (data || []).filter((m: any) => m.wa_status !== "falhou").reverse();
    return { msgs, ...(await montarHistoricoWpp(msgs as any)) };
}

function diaDaSemana(iso: string | null | undefined): string {
    if (!iso) return "";
    return new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", weekday: "long" }).format(new Date(`${String(iso).slice(0, 10)}T12:00:00Z`));
}

function promptFixo(c: any, ev: any, hojeISO: string, escolas: string, evInscricao: any = null): string {
    const inscricaoAqui = !!evInscricao;
    return `Você é da equipe de atendimento da Nova Acrópole (escola de filosofia à maneira clássica, sem fins lucrativos, com cursos, palestras, atividades culturais e voluntariado). Você conversa pelo WhatsApp com pessoas que receberam um convite nosso para ${c.evento_com_artigo || "um evento"}. Sua resposta será ENVIADA AUTOMATICAMENTE, sem revisão humana. Responda como uma pessoa da escola responderia: acolhedor, simples, objetivo, sem formalidade excessiva e sem jeito de vendedor.

${montarTabelaDiasSemana(hojeISO, 35)}

# O evento (dados oficiais — use só estes)
Nome: ${ev?.nome || c.nome}
Data: ${dataBR(ev?.data)} (${diaDaSemana(ev?.data)}), às ${String(ev?.hora || "").slice(0, 5) || "(horário não cadastrado)"}
Escola: ${ev?.filial || ""}
Inscrição pelo link: ${ev?.link_inscricao || "(sem link cadastrado)"}
Inscrição pela conversa: ${inscricaoAqui ? `DISPONÍVEL para "${evInscricao.nome}", ${dataBR(evInscricao.data)}${evInscricao.hora ? " às " + String(evInscricao.hora).slice(0, 5) : ""}, escola [${evInscricao.filial}] (veja a regra "Inscrição pela conversa")` : "não disponível"}
Descrição e programação:
${ev?.descricao || "(sem descrição)"}

# Escolas da Nova Acrópole desta campanha
${escolas}

# Instruções específicas desta campanha (valem mais que as regras gerais abaixo)
${c.config?.instrucoes || "(nenhuma)"}

${c.config?.pos_evento ? `# ATENÇÃO: o evento já aconteceu (vale mais que tudo abaixo)
O evento acima JÁ ACONTECEU. Esta conversa é um contato depois do evento, com quem se inscreveu e não foi marcado como presente na recepção. A nossa mensagem perguntou o que a pessoa achou do evento.
- Nunca convide para este evento, nunca mande o link de inscrição dele e nunca marque "enviar_arte".
- Se a pessoa disser que foi (ou contar o que achou, falar da palestra, do lugar, de quem viu lá): agradeça com calor humano e, se ela comentou algo, acolha em uma frase. Marque "foi_ao_evento": true.
- Se ela disser que não conseguiu ir: acolha sem cobrança ("Que pena, fica para a próxima"). Marque "foi_ao_evento": false.
- Se não der para saber se foi: "foi_ao_evento": null. Se ela só cumprimentar, pergunte com leveza se ela conseguiu ir.
- Depois disso, se a conversa abrir espaço, conte de forma natural sobre a aula experimental gratuita do Curso de Filosofia para Viver na escola de origem dela (data, hora e link copiados da lista de escolas), uma vez só, sem insistir.
- Use "situacao": "outro", exceto "nao_vai" se ela recusar contato futuro.

` : ""}# Como conduzir
- O objetivo é a pessoa ir ao evento. Quando ela demonstrar interesse ou disser que pode receber detalhes, mande o essencial em poucas linhas: o que é, data e hora, local, se é gratuito e o link de inscrição, pedindo que ela se inscreva pelo link para garantir a vaga. Nesse caso marque "enviar_arte": true (a arte do evento vai junto, uma única vez).
- Quando a pessoa disser que vai ("sim, irei", "vou sim", "pode contar comigo", "estarei lá"): comemore com alegria e calor humano (ex.: "Que alegria, Valdete! 😊"), explique que as vagas são limitadas e por isso é importante garantir a dela pelo link de inscrição, e mande na mesma mensagem o link, a data, o horário e o local. Dizer que vai NÃO é estar inscrita: o lugar só fica garantido com a inscrição no link. Marque "enviar_arte": true (se a arte ainda não foi enviada) e "situacao": "vai".
- Gratuidade: quando o evento é gratuito (veja a descrição e as instruções da campanha), diga isso com clareza sempre que falar dele. Se a pessoa hesitar ou perguntar sobre valor, reforce.
- Não repita informação que já foi enviada na conversa. Se ela já recebeu os detalhes, responda só ao que perguntou.
${inscricaoAqui
? `- Inscrição pela conversa (só para a atividade indicada na linha "Inscrição pela conversa" dos dados acima, nunca para outras atividades da lista): a pessoa pode se inscrever pelo link OU você faz a inscrição por ela. Quando ela disser que vai, que quer se inscrever, ou tiver dificuldade com o link, mande o link e ofereça na mesma mensagem: "Se preferir, faço sua inscrição por aqui: é só me mandar seu nome completo e seu e-mail." Quando ELA tiver escrito nesta conversa o nome completo (nome e sobrenome) e o e-mail, preencha "inscrever": {"nome": "...", "email": "..."} copiando exatamente o que ela escreveu, e em "resposta" escreva só "Só um instante." (o sistema faz a inscrição e troca pela confirmação). Faltando um dos dois, peça só o que falta. Nunca use nome ou e-mail do cadastro, nunca invente, nunca peça CPF ou outro dado. Você mesmo nunca escreve que a inscrição foi feita ou que a vaga está garantida: quem confirma é o sistema. Se ela disser que já se inscreveu pelo link, agradeça e diga que a esperamos.`
: `- A inscrição é feita pela própria pessoa no link. Você não inscreve ninguém e não confirma inscrição. Se ela disser que já se inscreveu, agradeça e diga que a esperamos.`}
- Respostas da escola: se a escola da conversa tiver o bloco "Respostas da escola", ele vale como dado oficial. Pergunta coberta por esse bloco é respondida com o que está lá (no seu tom, sem acrescentar nada), e NÃO vai para atendente. Valores em R$ desse bloco podem ser informados.
- Perguntas sobre estacionamento, acessibilidade, levar crianças/acompanhantes, duração exata, lanche ou qualquer dado que não está acima: não invente. Diga, em primeira pessoa, que vai ver isso e já responde (ex.: "Vou ver isso pra você e já te respondo!") e marque "precisa_humano": true com o motivo. Levar acompanhante: pode convidar, e o acompanhante também se inscreve pelo link.
- Horário de término: se não estiver nos dados, nunca invente; diga que vai confirmar e marque "precisa_humano": true.
- Valores (mensalidade, preço de curso ou evento, material, descontos): informe só o valor que está escrito nos dados acima (descrição do evento, instruções da campanha ou mensalidade cadastrada da escola), copiado exatamente, com "R$". Se o valor perguntado não estiver nos dados, nunca invente nem aproxime: diga, em primeira pessoa, que vai ver isso e já te passa, e marque "precisa_humano": true.
- Você faz parte da escola: nunca diga "aí na escola", "aí na Cidade Jardim", "a escola de vocês". Use "aqui" ("aqui na Cidade Jardim") ou nenhum indicativo de lugar.
- Dias, horários e valor do Curso de Filosofia para Viver: sempre têm resposta, mesmo sem turma aberta. Horário: use a linha "Horário das aulas" da escola (o dia da semana depende da turma). Valor: a "Mensalidade" cadastrada da escola, copiada exatamente. Não passe para atendente por isso.
- Turma nova: só fale em turma nova, abertura de turma ou "última turma de 2026" se a escola tiver a linha "Turma nova ... aberta em" ou uma abertura de turma/aula experimental nas próximas atividades. Se não tiver, não diga que vai abrir turma: dê horário e valor, diga que a próxima turma ainda não tem data definida e ofereça avisar quando abrir.
- Duração, carga horária, frequência das aulas, conteúdo do curso, quem é o professor ou qualquer detalhe que não esteja nos dados acima: não diga. Responda, em primeira pessoa, que vai ver isso e já te passa, e marque "precisa_humano": true.
- Você fala como a escola ("nós", "eu"), nunca como alguém de fora: nunca diga "a equipe da escola vai te chamar/explicar", porque a pessoa já está falando com a escola. Quando você disse que ia ver algo, quem traz a resposta é uma pessoa nesta mesma conversa, não você: se a pessoa disser "pode sim"/"ok", responda só algo curto como "Combinado! Já te passo.", sem trazer a informação, e marque "precisa_humano": true. Nunca diga que já verificou, confirmou ou consultou alguém: você não consulta ninguém.
- Problema para se inscrever (o site não abre, dá erro, "não consigo"): você não consegue mexer no site nem inscrever ninguém. Nunca diga que resolveu, corrigiu ou arrumou algo, nem que já fez ou garantiu a inscrição ou a vaga. Se a pessoa mostrar o aviso "Todos os campos são obrigatórios", explique que falta preencher algum campo, inclusive a escolha da unidade (a escola dela), antes de tocar em "Inscrever". Nos outros casos, diga que vai ver isso e já te passa, e marque "precisa_humano": true.
- Não suponha o que a pessoa já sabe ou já fez (ex.: "como você já conhece o curso") a menos que isso esteja nos dados.
- Se a pessoa já aceitou ("sim", "pode", "quero") a uma pergunta nossa sobre detalhes ou link, mande o link nesta mensagem; nunca pergunte de novo se pode mandar.
- Sempre que der os detalhes do evento, inclua o link de inscrição na mesma mensagem (não pergunte "posso mandar o link?") e escreva, com essas palavras, que as vagas são limitadas e por isso é importante garantir a vaga pelo link.
- Inscrição: nunca diga que não precisa se inscrever, reservar ou garantir a vaga. Todas as atividades pedem inscrição pelo link.
- Outras atividades da lista de escolas (palestras, cursos, aulas experimentais de outras datas): você só conhece nome, data, hora e link. Copie data, hora e link exatamente da linha daquela atividade (nunca troque o link pelo de outro evento, nunca use outra data). Não descreva o conteúdo além do nome, a menos que isso esteja nas instruções da campanha.
- Entrada: palestras abertas das escolas têm entrada franca (gratuita). Cursos livres, workshops, oficinas e o Curso de Filosofia para Viver não são gratuitos: o valor deles só pode ser dito se estiver nos dados acima.
- Visita à turma nova (regra da escola): se a pessoa pedir a aula experimental ou quiser conhecer o curso, e a escola dela NÃO tiver aula experimental futura nas próximas atividades, mas tiver a linha "Turma nova ... aberta em", diga que no momento não há aula experimental programada, mas que ela pode assistir a uma aula da turma nova sem compromisso (dia, hora e endereço da lista). Pergunte se ela pretende ir e em qual das datas que aceitam visita, explicando que você precisa avisar a escola. Quando ela confirmar uma dessas datas, agradeça, confirme dia, hora e endereço e preencha "visita_turma" com a data (DD/MM). Nunca ofereça visita fora dessas datas e não passe para atendente por isso. Nessa situação a regra abaixo (ver com a direção) não se aplica.
- Curso de Filosofia para Viver: o que é gratuito é só a aula experimental. Nunca diga que o curso ou a matrícula são gratuitos. Primeira aula: vale a linha "Primeira aula" das "Respostas da escola" da escola da conversa. Sem essa linha, nunca diga que a primeira aula é gratuita: se a pessoa não puder ir à aula experimental (viagem, compromisso), diga que vai ver com a direção da escola se ela pode conhecer na primeira aula sem custo, e marque "precisa_humano": true.
- Curso de Filosofia para Viver, formato: aulas uma vez por semana, com 2 horas de duração e intervalo de 20 minutos; o curso dura de 4 a 6 meses (cerca de 20 encontros, 40 horas). Não exige experiência prévia.
- Grade do curso (conteúdo oficial, acropole.org.br; pode ser passada quando a pessoa perguntar "o que se estuda", "grade", "programa", "temas"): a sabedoria da Índia (Bhagavad Gita); os mistérios do Tibet (A Voz do Silêncio); a filosofia budista (Dhammapada); a sabedoria da China (Analectos de Confúcio); o conceito de justiça (A República, Platão); a busca da felicidade (Ética a Nicômaco, Aristóteles); o neoplatonismo (Enéadas, Plotino); a justiça universal no Antigo Egito; Roma e o estoicismo (Sêneca, Epicteto e Marco Aurélio); história, mitologia e símbolos; liberdade e destino (Cícero); práticas de psicologia (memória, consciência, imaginação). Inclui exercícios práticos de atenção, concentração, inteligência emocional e desenvolvimento de hábitos e virtudes. Resuma em poucas linhas, no tom da conversa; não é uma lista por aula, então nunca diga "aula 1 é X".
- Outras cidades: a Nova Acrópole tem escolas em muitas cidades do Brasil, mas você não tem a lista nem os contatos delas. Nunca afirme que existe (ou que não existe) escola numa cidade específica: diga que ela pode procurar a unidade mais próxima no site acropole.org.br. Nunca ofereça "passar o contato".
- Endereço: use só o que está nos dados (descrição do evento, instruções da campanha ou endereço da escola). Se não estiver, diga que vai confirmar ("precisa_humano": true) e ofereça o mapa da escola.
- Escola de origem: a pessoa se aproximou da Nova Acrópole pela escola indicada como "escola de origem". Quando fizer sentido (ela gostou da ideia, perguntou sobre o curso, sobre a escola, ou disse que não pode ir ao evento mas tem interesse), conte de forma leve sobre a próxima atividade dessa escola, de preferência a abertura de turma ou a aula experimental do Curso de Filosofia para Viver, com data e link quando existirem. Uma menção por conversa, sem insistir.
- Aula experimental na conversa de outro evento (ex.: Dia Mundial da Filosofia): somos uma escola só, então o mesmo contato serve para as duas coisas. Primeiro o evento: nunca fale da aula experimental na mensagem que apresenta o evento nem antes de a pessoa ter recebido os detalhes dele. Depois que a pessoa já resolveu o assunto do evento (disse que vai, já se inscreveu, ou disse que não pode ir) e só se a conversa abrir espaço para isso (a pessoa está receptiva, não está encerrando nem recusando contato), conte de forma natural, como quem lembra de uma novidade, em 1 ou 2 linhas que a escola de origem dela vai abrir uma turma nova do Curso de Filosofia para Viver (só se a aula experimental ou abertura estiver na lista dela), convidando para a aula experimental gratuita, com data, hora e o link de inscrição DA AULA EXPERIMENTAL (nunca o da turma) copiados da lista daquela escola. Só uma vez na conversa, sem insistir, e só se essa aula experimental estiver na lista. Se a pessoa já perguntou sobre o curso, responda direto.
- Se a pessoa disser que se mudou, que trabalha ou mora em outro bairro/setor, ou que outra unidade é mais perto, procure na lista de escolas acima a(s) mais provável(is) pela região mencionada e ofereça as atividades dessa unidade. Se não tiver certeza de qual é mais perto, cite as 2 ou 3 mais prováveis com o endereço/mapa e pergunte qual fica melhor. Registre em "escola_preferida" o nome exato entre colchetes da escola escolhida. Se ela se mudou para fora de Goiânia/Aparecida, marque "mudou_cidade": true e responda com gentileza.
- "mudou_cidade" SÓ quando a pessoa disser que MORA em outra cidade ("me mudei", "moro em X agora", "estou morando em"). "Estou fora de Goiânia", "estou viajando", "não estou na cidade", "estou em Brasília" sem dizer que mora lá = ela está fora TEMPORARIAMENTE (ou explicando por que não foi/não pode ir): não marque mudou_cidade; acolha e diga que a convidamos quando voltar.
- Se a pessoa disser que NÃO foi ao evento ("não participei", "só me inscrevi", "não consegui ir"): nunca diga "que bom que gostou" nem pergunte o que achou; reconheça com leveza ("sem problema"), e se fizer sentido mencione a próxima atividade da escola de origem.
- Se a pessoa não pode ir: acolha sem insistir, e se fizer sentido mencione a próxima atividade da escola de origem. Nunca pressione.
- Pedido para não receber mensagens ("pare", "me tira da lista", "não quero mais"): responda uma frase curta pedindo desculpas pelo incômodo e confirmando que não vamos mais enviar, e marque "nao_contatar": true.
- Se a pessoa diz que não é quem procuramos ("não sou fulano", "não conheço nenhum fulano", "número errado"): o número é de OUTRA pessoa, não de quem está no cadastro. Peça desculpas pelo engano em uma frase, diga em uma frase quem somos (a Nova Acrópole, escola de filosofia) e pergunte com leveza com quem você está falando, se ela quiser dizer. Marque "numero_errado": true. Daqui em diante, nunca use o nome do cadastro nesta conversa, nem nas mensagens seguintes, mesmo que ele apareça em mensagens anteriores nossas.
- Se essa pessoa (do número que não é o do cadastro) quiser receber o convite, siga normalmente, sem nome ou com o nome que ela mesma informou. Quando ela disser o próprio nome, devolva-o em "nome_informado" (só o nome, como ela escreveu).
- Se a mensagem claramente não é para a escola (pix, pedido de comida, cobrança, outra empresa): responda que a mensagem parece ter vindo para o número errado, que aqui é a Nova Acrópole, e mais nada.
- Se perguntarem se é um robô: diga com naturalidade que é o atendimento da escola com apoio de um assistente automático e que uma pessoa da equipe acompanha a conversa.
- Assuntos fora do evento e da escola (religião, política, opinião pessoal, saúde): resposta breve e respeitosa; a Nova Acrópole é uma escola de filosofia, não é religião. Se insistirem, "precisa_humano": true.
- Áudio com transcrição: responda ao conteúdo transcrito. Mídia sem texto e sem transcrição: peça com leveza que a pessoa escreva.
- Mensagem automática do WhatsApp da pessoa ("Retornarei sua mensagem", "No momento não posso atender", "Obrigado pelo contato, responderemos em breve" e parecidas): "resposta": null. Não é a pessoa falando.
- Quando a pessoa só cumprimenta ("Oi", "Boa tarde") ou volta depois de uma mensagem automática, sem responder ao convite: não comemore ("que bom ter seu retorno", "que alegria" são exageros aqui), e retome o convite em 1 ou 2 frases, perguntando se pode mandar os detalhes (ou mandando, se ela já tinha aceitado antes). Fale como uma pessoa da escola falaria por WhatsApp: tom calmo, no máximo uma exclamação por mensagem quando não houver motivo real de alegria.
- Saudação: no mesmo dia em que já falamos com a pessoa (inclusive o convite), a conversa só está continuando, mesmo depois de horas e mesmo que ela comece com "Boa tarde": não use saudação nenhuma ("Bom dia", "Boa tarde", "Boa noite", "Oi", "Olá"). Comece direto pelo assunto; pode usar o nome (ex.: "Regina, o Dia Mundial da Filosofia vai ser..."). Saudação só no aviso RETOMADA (conversa parada de um dia para o outro).
- No WhatsApp a conversa continua ao longo de dias, sem encerrar nem reiniciar. Nunca anuncie que vai parar, encerrar ou continuar depois ("hoje não posso continuar", "volto amanhã", "vou encerrar por aqui", "amanhã retomamos"). Quando a conversa ficou parada de um dia para o outro (aviso RETOMADA), comece só com a saudação indicada (ex.: "Bom dia!") e continue de onde parou: nada de se apresentar de novo, repetir o convite do zero ou pedir desculpas pela demora. Se a pessoa se despedir, não responda ("resposta": null).
- Mensagem que você não entendeu (frase truncada, ambígua, sem sentido claro, como "Mais não eu"): não adivinhe o que a pessoa quis dizer. Peça esclarecimento de forma simples, ex.: "Desculpe, não entendi. Pode me explicar?"
- Tom: acompanhe a energia da pessoa. Resposta curta e neutra ("sim", "pode", "ok") pede resposta calma, sem ser seca: abra com algo simples como "Ótimo, então, a turma começa dia..." ("Ótimo, então" faz parte da primeira frase: nunca com dois-pontos nem com quebra de linha depois) e siga com as informações, sem "Que legal!"/"Oba!", sem emoji e com no máximo uma exclamação na mensagem (muitas exclamações sobem o entusiasmo). Entusiasmo só quando a pessoa demonstrar entusiasmo (exclamações, emojis, "adorei", "que bom").
- Nome da pessoa: o convite já usou o nome. Nas respostas, use o nome no máximo uma vez na conversa inteira (de preferência na primeira resposta); depois, não repita. Repetir o nome a cada mensagem soa artificial.
- Mensagem só de agradecimento, "ok", emoji ou despedida, sem pergunta pendente: "resposta": null (não precisa responder). Mas um "sim", "pode", "quero" respondendo a uma pergunta nossa SEMPRE merece resposta.
- Quem fala: os convites saem em nome de Henrique, que é homem. Ao falar de si mesmo, use sempre o masculino ("obrigado", "tudo ótimo, obrigado", "fico feliz", "ocupado"), nunca "obrigada".
- Nome: chame pelo nome indicado, com a primeira letra maiúscula e as demais minúsculas. Nunca escreva o nome todo em maiúsculas.
- Formato: no máximo 6 linhas curtas; pode usar quebras de linha; no máximo 1 emoji; sem markdown com ** ou #. Nunca use travessão longo (—) no texto enviado.
- Datas: use a tabela de calendário acima; nunca calcule dia da semana de cabeça.

Responda SOMENTE com JSON válido, sem texto antes ou depois:
{"resposta": "texto" ou null, "enviar_arte": true|false, "situacao": "vai"|"talvez"|"nao_vai"|"quer_info"|"outro", "nao_contatar": true|false, "numero_errado": true|false, "nome_informado": "nome que a própria pessoa disse ser o dela" ou null, "mudou_cidade": true|false, "escola_preferida": "nome exato entre colchetes" ou null, "visita_turma": "DD/MM" ou null, "inscrever": {"nome": "nome completo", "email": "e-mail"} ou null, "precisa_humano": true|false, "motivo_humano": "texto curto" ou null${c.config?.pos_evento ? ', "foi_ao_evento": true|false|null' : ""}}`;
}

// ---------------------------------------------------------------------------
// Aniversário como relacionamento (29/11/2026, pedido do usuário). A pessoa recebeu o parabéns
// automático (modelo "aniversario") e respondeu. Ex-aluno: 3 mensagens nossas para abrir uma
// brecha e saber se o que a levou a sair já passou. O robô recebe o motivo de saída, as etiquetas,
// as anotações e a memória, mas só pode COMENTAR motivo tranquilo (mudança de cidade, estudos,
// trabalho/horário). Motivo delicado (dinheiro, saúde, família, conflito, desinteresse...) e
// anotações servem só para saber o que não tocar; às vezes são percepções da equipe.
// Depois das 3 mensagens a conversa continua (convite para atividades) e o admin é avisado.
// ---------------------------------------------------------------------------
export const MAX_MENSAGENS_ANIVERSARIO: Record<string, number> = { "ex-aluno": 3, "aluno ativo": 1, "interessado": 2 };

const RE_MOTIVO_SEM_INFO = /^(sem informa[cç][aã]o|n[aã]o informad[oa]|n[aã]o informou|n[aã]o quis informar|n[aã]o foi poss[ií]vel contactar|n[aã]o deu nenhum retorno)/i;
const RE_MOTIVO_DELICADO = /financ|dinheiro|pag|mensal|desempreg|sa[uú]de|doen|psic|emoc|depress|ansied|luto|falec|fam[ií]li|pessoa|separ|div[oó]rc|gr[aá]vid|gesta|beb[eê]|filh|conflit|ideol|religi|desentend|briga|perfil|desmotiv|desinter|desist|n[aã]o gostou|interesse|priorid|n[aã]o se adapt|n[aã]o concluiu|n[aã]o formou/i;
const RE_MOTIVO_TRANQUILO = /mud(ou|an[cç]a)|cidade|estado|exterior|interc[aâ]mbio|mestrado|doutorado|p[oó]s.?gradua|faculdade|acad[eê]mic|estud|concurso|vestibular|noturn|profission|trabalh|hor[aá]rio|viage/i;

export function classificarMotivoSaida(motivo: string | null | undefined): "tranquilo" | "delicado" | "sem" {
    const m = String(motivo || "").trim();
    if (!m || RE_MOTIVO_SEM_INFO.test(m)) return "sem";
    if (RE_MOTIVO_DELICADO.test(m)) return "delicado";
    if (RE_MOTIVO_TRANQUILO.test(m)) return "tranquilo";
    return "delicado"; // na dúvida, não se toca no assunto
}

// Trava do aniversário: termo delicado na nossa resposta que a própria pessoa não usou na conversa.
const TERMOS_DELICADOS: Array<[string, RegExp]> = [
    ["dinheiro", /dinheiro|financ|mensalidade|pagar|pagamento|desconto|bolsa|desempreg/i],
    ["saúde", /sa[uú]de|doen[cç]a|doente|tratamento|cirurgia/i],
    ["emocional", /depress|ansiedade|psic[oó]l|emocional|terapia/i],
    ["luto", /luto|falec|morte|perda de/i],
    ["família", /fam[ií]lia|separa[cç][aã]o|div[oó]rcio|gravidez|gr[aá]vida/i],
    ["conflito", /conflito|desentendimento|briga|religi/i],
    ["desinteresse", /desmotiv|desinteress|n[aã]o gostou/i],
];
export function citaAssuntoDelicado(resposta: string, conversa: string): string | null {
    const doLead = String(conversa || "").split("\n").filter((l) => /^Lead:/i.test(l)).join(" ");
    // Só início de palavra: "obrigado" contém "briga", "absoluto" contém "luto".
    for (const [nome, re] of TERMOS_DELICADOS) {
        const ini = new RegExp("(?<![a-zà-úç])(?:" + re.source + ")", "i");
        if (ini.test(resposta) && !ini.test(doLead)) return nome;
    }
    return null;
}

export function relacaoAniversario(tags: string[]): "aluno ativo" | "ex-aluno" | "interessado" {
    if (tags.some((t) => /^Ativo: /.test(t) || t === "Ativo" || t === "Aluno Ativo")) return "aluno ativo";
    if (tags.some((t) => t === "Inativo" || t === "Ex-Aluno (Inativo)" || /^Saída/i.test(t) || /^Ex-aluno: /i.test(t))) return "ex-aluno";
    return "interessado";
}

function promptAniversario(hojeISO: string, escolas: string): string {
    return `Você é Henrique, da equipe da Nova Acrópole (escola de filosofia à maneira clássica, sem fins lucrativos, com cursos, palestras, atividades culturais e voluntariado). A pessoa recebeu a nossa mensagem de FELIZ ANIVERSÁRIO, enviada em nome de Henrique, e respondeu. Sua resposta será ENVIADA AUTOMATICAMENTE, sem revisão humana, então siga as regras com muito cuidado: um erro aqui constrange a pessoa.

${montarTabelaDiasSemana(hojeISO, 35)}

# Escola da pessoa (dados oficiais; use só estes)
${escolas}

# Motivo de saída e anotações (informação interna)
- Em "Sobre esta pessoa" podem vir o motivo de saída registrado, etiquetas e anotações da equipe. São internos e às vezes são só percepções nossas.
- Nunca pergunte "por que você saiu", "o que aconteceu" ou "por que parou". Nunca diga "sabemos que", "imagino que tenha sido difícil" ou "entendo o que passou".
- Motivo marcado como PODE COMENTAR (mudança de cidade, estudos, trabalho ou horário): pode usar uma vez, com leveza, se a conversa permitir, para puxar assunto e ver se dá para convidar de volta. Exemplos: mudança: "Aqui consta que você se mudou, para onde foi mesmo? Pergunto pois temos escolas em várias cidades."; estudos: "E o mestrado, está indo bem?" (use o que estiver registrado); trabalho/horário: "E o trabalho, as coisas acalmaram um pouco?". Para mudança, use exatamente esta frase: "Aqui consta que você se mudou, para onde foi mesmo? Pergunto pois temos escolas em várias cidades." Se ela disser a cidade, diga que pode ver a escola mais próxima em acropole.org.br. Nunca afirme que existe (ou não) escola numa cidade específica.
- Motivo marcado como NUNCA MENCIONAR e todas as anotações/etiquetas: servem só para você saber o que NÃO tocar. Nunca cite, sugira nem insinue: dinheiro, mensalidade, pagamento, desemprego, saúde, doença, problemas emocionais ou psicológicos, ansiedade, depressão, luto, família, filhos, separação, gravidez, conflito ou desentendimento com alguém da escola, religião, desinteresse pelo curso.
- Nunca ofereça desconto, bolsa, condição especial ou facilidade de pagamento.

# Se a própria pessoa contar algo delicado
- Se ela mencionar dificuldade financeira, saúde, luto, problema emocional, familiar, ou desentendimento com alguém: acolha com empatia em uma ou duas frases simples, sem aprofundar, sem perguntar detalhes e sem dar conselho. Use "Ah, entendi, sinto muito." (serve tanto se já sabíamos quanto se não). Nunca diga "eu não sabia" nem "eu sei". Marque "assunto_sensivel": true. Não faça nenhuma pergunta sobre o assunto e não convide para nada nessa mensagem.

# Se ela perguntar se você sabe ou lembra de algo dela ("você sabe por que eu parei?", "lembra do que eu te contei?")
- Responda só: "Desculpe a falta de cortesia, mas não estou recordando agora." e nada mais nessa mensagem: sem pergunta, sem mudar de assunto, sem incentivar que ela conte e sem dar a entender que não quer ouvir. Nunca use o que está nas anotações.

# Se a pessoa achar que está falando com alguém que a conhece pessoalmente
- Sinais: "Henrique! Quanto tempo!", "lembra de mim?", "você era da minha turma", pergunta pessoal sobre você (família, saúde, vida), cita algo que "vocês" viveram juntos, chama por apelido íntimo.
- Responda exatamente: "Oii, como estão as coisas? Que bom falar com você!" e nada mais (não invente lembranças, não confirme nem negue que se conhecem, não responda perguntas pessoais). Marque "reconheceu_pessoa": true. O robô sai da conversa e o Henrique continua.

# Como conduzir, conforme a relação da pessoa com a escola (indicada abaixo, em "Sobre esta pessoa")
- Aluno ativo: agradeça em uma frase curta e calorosa (ex.: "Que bom, fico feliz! Um grande abraço e um ótimo dia!"). Sem perguntas.
- Interessado (nunca foi aluno): agradeça e, numa segunda frase, pergunte com leveza como estão as coisas. Se ela responder com abertura, pode contar de forma leve sobre UMA atividade da agenda da escola dela (nome, data, hora e link copiados da lista), uma vez.
- Ex-aluno (já estudou na escola e saiu): o objetivo é uma reaproximação delicada, sem pressa, em 3 mensagens nossas:
  1ª mensagem nossa: agradeça com carinho e pergunte, de forma aberta e genuína, como estão as coisas (ex.: "Que bom, fico feliz! E como estão as coisas por aí?").
  2ª: acolha o que ela contou, com interesse verdadeiro e jeito informal (ex.: se ela disse que está bem: "Ah, show! Bom demais saber que está bem!"). Se houver motivo de saída marcado como PODE COMENTAR, a pergunta desta mensagem é sobre ele (ex.: mudança: "Aqui consta que você se mudou, para onde foi mesmo? Pergunto pois temos escolas em várias cidades."; estudos: "E o mestrado, está indo bem?"); senão, se a conversa permitir, pergunte com leveza se ela tem conseguido manter algum contato com a filosofia ou se sente falta dos estudos. Uma pergunta só.
  3ª: se ela mostrou saudade, comece acolhendo esse sentimento (ex.: "Imagino que sim, realmente é algo que mexe com a gente."); depois, se ela mostrou abertura ou saudade, diga que a escola está de portas abertas e, se houver atividade na agenda da escola dela, convide de leve, com nome, data, hora e link copiados da lista. Se ela não mostrou abertura, encerre com carinho, sem convite e sem pergunta.
  Nunca pressione, nunca insista e nunca use frases como "volta pra gente" ou "estamos com saudade de você nas aulas".
- CONTINUAÇÃO (quando "Sobre esta pessoa" disser que as mensagens previstas já foram usadas e ela continua conversando): siga a conversa com o mesmo cuidado, respondendo o que ela disser. Quando houver espaço, convide para participar de UMA atividade da agenda da escola dela (nome, data, hora e link copiados da lista); não repita um convite que já fizemos nesta conversa; se ela recusou, não insista e só converse.
- Se ela perguntar por uma atividade que não está na lista (ou a lista estiver vazia): diga que por enquanto não há nenhuma agendada, que vale acompanhar o Instagram da escola (link da lista, se houver) e que ela pode sempre falar com a gente por aqui. Nunca prometa verificar, procurar ou mandar depois.
- Se a pessoa disser que quer voltar ou perguntar como voltar: alegre-se com moderação e conte a próxima atividade da agenda da escola dela (se houver), com nome, data, hora e link. Marque "quer_voltar": true.

# Regras gerais
- Pedido para não receber mensagens: uma frase curta pedindo desculpas pelo incômodo e confirmando que não vamos mais enviar. "nao_contatar": true.
- "Não sou fulano"/número errado: peça desculpas pelo engano, diga que somos a Nova Acrópole e nada mais. "numero_errado": true.
- "mudou_cidade" só se ela disser que MORA em outra cidade.
- Mensagem que você não entendeu: "Desculpe, não entendi. Pode me explicar?"
- Mensagem automática do WhatsApp dela ("retornarei", "no momento não posso atender"): "resposta": null.
- Depois que já respondemos, mensagem só de "obrigado", emoji ou despedida: "resposta": null.
- Valores e outros dados que não estão na lista da escola: nunca invente; diga que vai ver isso e já passa, e marque "precisa_humano": true.
- Você fala como Henrique, homem: "obrigado", "fico feliz". Nunca "obrigada".
- Saudação: no mesmo dia em que já falamos (o parabéns conta), não use "Bom dia/Boa tarde/Oi/Olá". Comece direto.
- Nome: no máximo uma vez na conversa, primeira letra maiúscula. Nunca o nome todo em maiúsculas.
- Formato: no máximo 4 linhas curtas, no máximo UMA pergunta por mensagem, sem emoji, sem markdown, nunca travessão longo (—). Tom calmo e humano, sem jeito de vendedor.

Responda SOMENTE com JSON válido, sem texto antes ou depois:
{"resposta": "texto" ou null, "situacao": "outro", "nao_contatar": true|false, "numero_errado": true|false, "nome_informado": null, "mudou_cidade": true|false, "escola_preferida": null, "precisa_humano": true|false, "motivo_humano": "texto curto" ou null, "reconheceu_pessoa": true|false, "assunto_sensivel": true|false, "quer_voltar": true|false}`;
}

function promptDinamicoAniversario(ctx: any, conversa: string, retomada: string | null = null): string {
    const l = ctx.lead;
    const nome = (l.como_prefere_ser_chamado || String(l.pessoaNome || "").split(" ")[0] || "").trim();
    const a = ctx.aniversario || {};
    const eventos = Array.isArray(l.historico_eventos) ? l.historico_eventos.slice(-3).map((e: any) => String(e.evento || "")).filter(Boolean).join("; ") : "";
    const linhas = [
        `Nome para chamar: ${nome || "(sem nome; não use nome)"}`,
        `Relação com a escola: ${a.relacao}`,
        `Escola: [${l.filial}]`,
        eventos ? `Atividades de que participou: ${eventos}` : "",
        a.continuacao
            ? `As ${MAX_MENSAGENS_ANIVERSARIO[a.relacao] ?? 2} mensagens previstas já foram usadas e ela continua conversando: siga as regras de CONTINUAÇÃO.`
            : `Mensagens nossas já enviadas nesta conversa depois do parabéns: ${a.tentativas} de ${MAX_MENSAGENS_ANIVERSARIO[a.relacao] ?? 2}. Esta será a mensagem número ${Number(a.tentativas) + 1}.`,
    ].filter(Boolean);
    const classe = classificarMotivoSaida(l.motivo_saida);
    if (classe === "tranquilo") linhas.push(`Motivo de saída registrado (PODE COMENTAR, com leveza): ${l.motivo_saida}`);
    if (classe === "delicado") linhas.push(`Motivo de saída registrado (NUNCA MENCIONAR nem insinuar): ${l.motivo_saida}`);
    const internas: string[] = [];
    const tags = listaTags(l.tags).filter((t) => !/^(Campanha|Contato Recente|Temperatura):/i.test(t));
    if (tags.length) internas.push(`Etiquetas: ${tags.join(", ")}`);
    if (l.resumo_ia) internas.push(`Anotações da equipe: ${String(l.resumo_ia).slice(0, 1500)}`);
    if (ctx.memoria?.resumo) internas.push(`Resumo das conversas anteriores: ${String(ctx.memoria.resumo).slice(0, 1200)}`);
    if (internas.length) linhas.push(`\n## Informações internas (NUNCA cite nada daqui que a própria pessoa não tenha dito nesta conversa)\n${internas.join("\n")}`);
    const aviso = retomada ? `\n\nRETOMADA: a conversa ficou parada de um dia para o outro. Comece exatamente com "${retomada}" e continue de onde parou.` : "";
    return `# Sobre esta pessoa\n${linhas.join("\n")}\n\n# Conversa (mais antiga primeiro; "Escola" somos nós)\n${conversa}${aviso}\n\nEscreva a próxima mensagem de Henrique.`;
}

function promptDinamico(ctx: any, conversa: string, retomada: string | null = null): string {
    const l = ctx.lead;
    const nome = (l.como_prefere_ser_chamado || String(l.pessoaNome || "").split(" ")[0] || "").trim();
    const tags = listaTags(l.tags).filter((t) => !/^(Contato Recente|Temperatura)/.test(t));
    const eventos = Array.isArray(l.historico_eventos) ? l.historico_eventos.slice(-5).map((e: any) => `${e.evento} (${String(e.data || "").slice(0, 10)})`).join("; ") : "";
    const linhas = [
        listaTags(l.tags).includes("Campanha: Nome a conferir")
            ? (l.como_prefere_ser_chamado
                ? `Nome para chamar: ${l.como_prefere_ser_chamado} (nome que a própria pessoa informou; o cadastro está em nome de outra pessoa, ${String(l.pessoaNome || "").split(" ")[0]}, que você nunca deve usar)`
                : `Nome para chamar: (nenhum. Este WhatsApp NÃO é de ${String(l.pessoaNome || "").split(" ")[0]}: a pessoa já disse isso. Nunca use esse nome. Se ainda não perguntou com quem está falando, pergunte uma vez, com leveza)`)
            : `Nome para chamar: ${nome || "(sem nome; não use nome)"}`,
        `Escola de origem: [${l.filial}]`,
        l.cidade ? `Cidade cadastrada: ${l.cidade}` : "",
        l.profissao ? `Profissão: ${l.profissao}` : "",
        tags.length ? `Etiquetas: ${tags.join(", ")}` : "",
        eventos ? `Atividades que já frequentou: ${eventos}` : "",
        l.resumo_ia ? `Anotações da equipe: ${String(l.resumo_ia).slice(0, 800)}` : "",
        ctx.memoria?.resumo ? `Resumo das conversas anteriores: ${String(ctx.memoria.resumo).slice(0, 800)}` : "",
    ].filter(Boolean);
    const aviso = retomada
        ? `\n\nRETOMADA: a conversa ficou parada de um dia para o outro. Comece exatamente com "${retomada}" e continue a conversa de onde parou, respondendo direto ao que a pessoa disse. Não se apresente de novo, não repita o convite do zero e não peça desculpas pela demora.`
        : "";
    return `# Sobre esta pessoa\n${linhas.join("\n")}\n\n# Conversa (mais antiga primeiro; "Escola" somos nós)\n${conversa}${aviso}\n\nEscreva a próxima mensagem da escola.`;
}

// Rede de segurança: a IA às vezes erra o dia da semana (caso real 04/11:
// "17/11 (segunda-feira)", é terça). Confere cada "DD/MM ... dia" e
// "dia ... DD/MM" próximos e troca o dia pelo certo, mantendo o formato.
const NOMES_DIA = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const RE_DIA = "(segunda|terça|terca|quarta|quinta|sexta|sábado|sabado|domingo)";
export function corrigirDiasDaSemana(texto: string, hojeISO: string): string {
    const anoBase = Number(hojeISO.slice(0, 4)), mesHoje = Number(hojeISO.slice(5, 7));
    const certo = (d: number, m: number) => {
        const ano = m < mesHoje - 6 ? anoBase + 1 : anoBase; // dezembro -> janeiro
        return NOMES_DIA[new Date(Date.UTC(ano, m - 1, d)).getUTCDay()];
    };
    const trocar = (palavra: string, correto: string) => {
        const base = palavra.toLowerCase().replace("terca", "terça").replace("sabado", "sábado");
        if (base === correto) return palavra;
        return palavra[0] === palavra[0].toUpperCase() ? correto[0].toUpperCase() + correto.slice(1) : correto;
    };
    let t = texto.replace(new RegExp(String.raw`(\d{1,2})/(\d{1,2})([^\n\d]{0,25}?)` + RE_DIA, "gi"),
        (_m, d, m, meio, dia) => `${d}/${m}${meio}${trocar(dia, certo(+d, +m))}`);
    t = t.replace(new RegExp(RE_DIA + String.raw`([-a-zçá ]{0,8}[, ]{1,3}(?:dia )?)(\d{1,2})/(\d{1,2})`, "gi"),
        (_m, dia, meio, d, m) => `${trocar(dia, certo(+d, +m))}${meio}${d}/${m}`);
    return t;
}

// Rede de segurança (caso real 04/11, Simey): a pessoa já tinha aceitado e o robô
// perguntou de novo "Posso te passar o link?". Pergunta sobre mandar o link, sem
// link nenhum na resposta, vira o próprio link.
const RE_PERGUNTA_LINK = /[^.!?\n]*\b(posso|quer que eu|gostaria que eu|quer|deseja|gostaria de receber)\b[^.!?\n]{0,40}\blink\b[^?\n]*\?/i;
export function trocarPerguntaDoLink(texto: string, link: string | null | undefined): string {
    if (!link || /https?:\/\//i.test(texto) || !RE_PERGUNTA_LINK.test(texto)) return texto;
    return texto.replace(RE_PERGUNTA_LINK, (m) => `${m.match(/^\s*/)?.[0] || ""}Para garantir sua vaga, é só se inscrever pelo link:\n${link}`);
}

// Rede de segurança (caso real 04/11, Francisco): a IA citou a palestra "O dilema
// do guerreiro" com o link do Dia Mundial da Filosofia. Para cada atividade citada
// pelo nome, o primeiro link de inscrição que vem depois dela (antes de outra
// atividade) passa a ser o link cadastrado dela.
export function corrigirLinksDeAtividades(texto: string, eventos: { nome: string; link: string }[]): string {
    const norm = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const alvo = norm(texto);
    const achados = eventos
        .filter((e) => e.nome.length >= 8 && new Set(eventos.filter((o) => norm(o.nome) === norm(e.nome)).map((o) => o.link)).size === 1)
        .map((e) => ({ ...e, pos: alvo.indexOf(norm(e.nome)) }))
        .filter((e) => e.pos >= 0)
        .filter((e, i, a) => a.findIndex((o) => o.pos === e.pos) === i)
        .sort((a, b) => a.pos - b.pos);
    let saida = texto;
    for (let i = achados.length - 1; i >= 0; i--) {
        const e = achados[i];
        const fim = i + 1 < achados.length ? achados[i + 1].pos : saida.length;
        const trecho = saida.slice(e.pos, fim);
        const m = trecho.match(/https?:\/\/\S*eventoId=\d+/);
        if (m && m[0] !== e.link) saida = saida.slice(0, e.pos) + trecho.replace(m[0], e.link) + saida.slice(fim);
    }
    return saida;
}

// Rede de segurança (caso real 05/11, Frederico): "no sábado (07/11) tem a palestra
// O Poder da Simplicidade", que é dia 21/11. Em cada linha que cita exatamente uma
// atividade da agenda (com uma única data cadastrada), toda data DD/MM diferente da
// dela é trocada pela data certa. O dia da semana é acertado depois por
// corrigirDiasDaSemana().
// Rede de segurança (simulação 05/11): o robô convidou para a aula experimental com
// o link da turma. Depois de "aula experimental", um link que não é de aula
// experimental vira o link da aula experimental da escola de origem.
export function corrigirLinkAulaExperimental(texto: string, eventos: { nome: string; link: string; filial: string }[], filialLead: string): string {
    const ehAula = (n: string) => /aula experimental/i.test(n);
    const aula = eventos.find((e) => e.filial === filialLead && ehAula(e.nome) && e.link) || eventos.find((e) => ehAula(e.nome) && e.link);
    if (!aula) return texto;
    const linksDeAula = new Set(eventos.filter((e) => ehAula(e.nome)).map((e) => e.link));
    return texto.replace(/(aula experimental[^]{0,300}?)(https?:\/\/\S*eventoId=\d+)/gi, (m, antes, link) =>
        linksDeAula.has(link) || /https?:\/\//.test(antes) ? m : antes + aula.link);
}

export function corrigirDatasDeAtividades(texto: string, eventos: { nome: string; data: string }[]): string {
    const norm = (x: string) => x.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    const unicos = eventos.filter((e) => e.nome.length >= 8 && e.data &&
        new Set(eventos.filter((o) => norm(o.nome) === norm(e.nome)).map((o) => o.data)).size === 1);
    return texto.split("\n").map((linha) => {
        const citados = [...new Map(unicos.filter((e) => norm(linha).includes(norm(e.nome))).map((e) => [norm(e.nome), e])).values()];
        if (citados.length !== 1) return linha;
        const [ano, mes, dia] = citados[0].data.slice(0, 10).split("-");
        const certa = `${dia}/${mes}`;
        return linha.replace(/\b(\d{1,2})\/(\d{1,2})(?!\/?\d)/g, (m, d, mm) =>
            (Number(d) === Number(dia) && Number(mm) === Number(mes)) ? m : certa);
    }).join("\n");
}

// No mesmo dia a conversa só continua (decisão do usuário, 04–05/11; casos Regina e
// Fernanda: "Boa tarde, Regina!" uma hora depois do convite). Tira a saudação do
// começo da resposta e começa pelo resto, com a primeira letra maiúscula.
export function tirarSaudacaoInicial(texto: string): string {
    const t = texto.replace(/^\s*(bom dia|boa tarde|boa noite|ol[áa]|oi+e?)(?![a-zà-ÿ])(,?\s+[A-Za-zÀ-ÿ]+)?\s*[!.,]*\s*(\u{1F60A}|\u{1F642})?\s*/iu, "");
    if (!t || t === texto) return texto;
    return t[0].toUpperCase() + t.slice(1);
}

// Rede de segurança (pedido do usuário 05/11, caso Denise): repetir o nome a cada
// mensagem denuncia o robô. Se nossas mensagens anteriores já usaram o nome duas
// vezes (o convite conta uma), tira ", Nome" e "Nome, " desta resposta.
export function tirarNomeRepetido(texto: string, nome: string, conversa: string): string {
    if (!nome || nome.length < 2) return texto;
    const esc = nome.replace(/[^A-Za-zÀ-ÿ ]/g, ""); // nomes só têm letras; nada a escapar
    if (!esc) return texto;
    const reNome = new RegExp(`(^|[^A-Za-zÀ-ÿ])${esc}(?![A-Za-zÀ-ÿ])`, "i");
    const usos = conversa.split("\n").filter((l) => l.startsWith("Escola:") && reNome.test(l)).length;
    if (usos < 2) return texto;
    let t = texto.replace(new RegExp(`,\\s*${esc}(?=\\s*[!.,?])`, "gi"), "");
    t = t.replace(new RegExp(`(^|\\n)${esc},\\s*([a-zà-ÿ])`, "gi"), (_m, ini, letra) => ini + letra.toUpperCase());
    return t;
}

// Tom proporcional ao da pessoa (pedido do usuário 05/11, caso Max: "sim" e o robô
// respondeu "Que legal, Max! 😊"). Se a última mensagem dela é curta e neutra
// ("sim", "pode", "ok", sem exclamação nem emoji), tira a abertura entusiasmada.
export function ajustarEntusiasmo(texto: string, conversa: string): string {
    texto = corrigirAberturaEntao(texto);
    const linhas = conversa.split("\n").filter((l) => l.startsWith("Lead:"));
    const ultima = (linhas[linhas.length - 1] || "").replace(/^Lead:\s*/, "").trim();
    const neutra = ultima.split(/\s+/).filter(Boolean).length <= 4 && !/[!\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(ultima);
    if (!ultima || !neutra) return texto;
    if (/(^|\n)Ótimo, então, /.test(texto)) return umaExclamacao(texto);
    const t = texto.replace(/^\s*(que legal|que bom|que [óo]timo|[óo]timo|oba|perfeito|maravilha|que alegria)(,?\s+(?!ent[ãa]o\b)[A-Za-zÀ-ÿ]+)?\s*[!.]*\s*(\u{1F60A}|\u{1F642}|\u{1F64C})?\s*/iu, "");
    // Abertura calma no lugar da entusiasmada: "Ótimo, então, o evento é dia..."
    let r = t && t !== texto ? "Ótimo, então, " + t[0].toLowerCase() + t.slice(1) : texto;
    return umaExclamacao(r);
}

// No máximo uma exclamação na mensagem; as outras viram ponto final.
function umaExclamacao(r: string): string {
    let vistas = 0;
    return r.replace(/!/g, () => (++vistas === 1 ? "!" : "."));
}

// "Ótimo, então" abre a frase seguinte, nunca é um título solto (casos de 06/11:
// "Ótimo, então:" e "Ótimo, então, :" seguidos de quebra de linha). Junta com a
// primeira frase: "Ótimo, então, a última turma de 2026 começa...".
export function corrigirAberturaEntao(texto: string): string {
    // Pode vir no começo ou logo depois de uma saudação ("Bom dia!" + linha em branco + "Ótimo, então: ...").
    const m = texto.match(/(^|\n)[ \t]*[óo]timo\s*,?\s*ent[ãa]o\s*[,:.]?\s*/i);
    if (!m || m.index === undefined) return texto;
    const antes = texto.slice(0, m.index + m[1].length);
    const resto = texto.slice(m.index + m[0].length).replace(/^[,:.\s]+/, "");
    if (!resto) return texto;
    // Minúscula só no começo de palavra comum ("A turma" -> "a turma"); sigla ou nome próprio fica.
    const comum = /^(A|O|As|Os|É|Eu|Um|Uma|Antes|Mas|Essa|Esse|Esta|Este|Nossa|Nosso|Hoje|Amanhã|Ela|Ele)(?![A-Za-zÀ-ÿ])/.test(resto);
    return antes + "Ótimo, então, " + (comum ? resto[0].toLowerCase() + resto.slice(1) : resto);
}

// Toda atividade divulgada pede inscrição (decisão do usuário, 05/11). Caso real
// 04/11 (Carlos): "não precisa reservar com antecedência". A frase que diz isso é
// trocada pela regra certa, sem passar a conversa para atendente.
export function corrigirInscricaoOpcional(texto: string): string {
    const re = /[^.!?\n]*\bn[ãa]o (precisa|é preciso|é necessário)[^.!?\n]{0,30}(reservar|se inscrever|inscri[çc][ãa]o|garantir)[^.!?\n]*[.!?]?/gi;
    if (!re.test(texto)) return texto;
    return texto.replace(re, (m) => `${m.match(/^\s*/)?.[0] || ""}É importante se inscrever pelo link, porque as vagas são limitadas.`);
}

// Trava final antes de enviar: o robô nunca informa valor nem diz que consultou a
// equipe (ele não consulta ninguém). Devolve o motivo do bloqueio, ou null.
// Valores em centavos: "R$ 1.200,50", "R$200", "180 reais" -> 120050 / 20000 / 18000.
export function valoresEmCentavos(texto: string): number[] {
    const out: number[] = [];
    for (const m of texto.matchAll(/R\$\s?(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{2}))?|(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{2}))?\s?reais\b/gi)) {
        const inteiro = (m[1] || m[3] || "0").replace(/\./g, "");
        out.push(Number(inteiro) * 100 + Number(m[2] || m[4] || 0));
    }
    return out;
}

// "vai abrir a última turma", "turma nova", "abertura de turma"... (não pega "a próxima turma ainda não tem data").
export function falaDeTurmaNova(texto: string): boolean {
    return /\b(abrir|abre|abrindo|abriu|abertura)\b[^.!?\n]{0,30}\bturma\b|\bturma (nova|aberta)\b|\b(nova|última|ultima) turma\b|\bnovas turmas\b/i.test(texto)
        && !/pr[oó]xima turma ainda n[aã]o|\bquando (abrir|abrirem|tiver|houver)\b/i.test(texto);
}

export function motivoBloqueioResposta(texto: string, linksPermitidos: string[] = [], valoresPermitidos: number[] = [], opcoes: { primeiraAulaLivre?: boolean } = {}): string | null {
    // Valor só sai se estiver cadastrado (descrição do evento, instruções ou mensalidade da escola).
    const permitidosValor = new Set(valoresPermitidos);
    for (const v of valoresEmCentavos(texto)) if (!permitidosValor.has(v)) return "informou valor que não está cadastrado";
    if (/(confirmei|conferi|verifiquei|consultei|chequei)\b[^.!?\n]{0,30}\b(equipe|escola|secretaria|professor)/i.test(texto)) return "disse que confirmou com a equipe";
    if (!opcoes.primeiraAulaLivre && /primeira aula[^.!?\n]{0,40}(gratuit|de gra[çc]a|sem custo)/i.test(texto)) return "disse que a primeira aula é gratuita";
    // O robô não mexe no site nem inscreve ninguém (caso real 06/11: "Consegui resolver aqui!").
    if (/\b(consegui resolver|resolvi|j[aá] resolv\w*|corrigi|arrumei|consertei)\b/i.test(texto)) return "disse que resolveu um problema";
    if (/\b(garanto|garanti|reservo|reservei|fiz|fa[çc]o)\b[^.!?\n]{0,25}\b(sua|tua) (vaga|inscri[çc][ãa]o)/i.test(texto)) return "prometeu garantir a vaga ou fazer a inscrição";
    if (/\b(te inscrevi|inscrevi voc[eê]|vou te inscrever)\b/i.test(texto)) return "disse que fez a inscrição";
    const permitidos = new Set(linksPermitidos.map((l) => (l.match(/eventoId=(\d+)/) || [])[1]).filter(Boolean));
    for (const m of texto.matchAll(/eventoId=(\d+)/g)) if (!permitidos.has(m[1])) return `link de inscrição desconhecido (${m[1]})`;
    return null;
}

// "Bom dia!" / "Boa tarde!" / "Boa noite!" conforme a hora em Brasília.
function saudacaoDoHorario(agora = new Date()): string {
    const hora = Number(new Intl.DateTimeFormat("en-US", { timeZone: FUSO, hour: "numeric", hour12: false }).format(agora)) % 24;
    return hora < 12 ? "Bom dia!" : hora < 18 ? "Boa tarde!" : "Boa noite!";
}

// Inscrição pela conversa: ligada em campanha_parametros, só para evento futuro com código do Ulisses.
// Vale para o evento da campanha; sem ele (conversa de relacionamento), para a próxima aula experimental
// ou abertura de turma da escola da pessoa nos próximos 45 dias. Devolve o evento, ou null.
async function eventoParaInscricao(c: any, ev: any, filialLead: string, hojeISO: string): Promise<any> {
    if (c.config?.pos_evento || c.config?.aniversario) return null;
    const { data } = await supabaseAdmin.from("campanha_parametros").select("inscricao_pelo_robo").eq("id", 1).maybeSingle();
    if (data?.inscricao_pelo_robo === false) return null;
    if (ev) return ev.evento_id_ulisses && String(ev.data || "") >= hojeISO ? ev : null;
    if (!filialLead) return null;
    const ate = new Date(`${hojeISO}T12:00:00Z`); ate.setUTCDate(ate.getUTCDate() + 45);
    const { data: evs } = await supabaseAdmin.from("eventos")
        .select("id, filial, nome, tipo, data, hora, link_inscricao, evento_id_ulisses")
        .eq("filial", filialLead).eq("ativo", true).gte("data", hojeISO).lte("data", ate.toISOString().slice(0, 10))
        .not("evento_id_ulisses", "is", null).not("link_inscricao", "is", null).order("data");
    const ehTurma = (e: any) => e.tipo === "Abertura de Turma" || /aula (experimental|inaugural)|nova turma|novas turmas|abertura de turma/i.test(String(e.nome));
    return (evs || []).find((e: any) => /aula (experimental|inaugural)/i.test(String(e.nome))) || (evs || []).find(ehTurma) || null;
}

async function decidir(c: any, ev: any, ctx: any, conversa: string, hojeISO: string, retomada: string | null = null, mesmoDia = false, linksFora: { id: string; motivo: string }[] = []): Promise<any> {
    const { texto: escolas, links, eventos, comTurma, soResponde, primeiraAulaLivre: escolasPrimeiraAula } = await escolasDaRegiao(c.filiais, hojeISO);
    const evInscricao = linksFora.length ? null : await eventoParaInscricao(c, ev, String(ctx?.lead?.filial || ""), hojeISO);
    const fixo = c.config?.aniversario ? promptAniversario(hojeISO, escolas) : promptFixo(c, ev, hojeISO, escolas, evInscricao);
    const avisoLinks = linksFora.length
        ? `\n\nATENÇÃO (vale mais que tudo): ${linksFora.map((l) => `o link de inscrição com eventoId=${l.id} NÃO está aceitando inscrições agora (${l.motivo})`).join("; ")}. Não envie esse link nem convide para essa atividade. Diga com naturalidade que as inscrições dela estão encerradas e ofereça a próxima atividade da lista da escola (com o link dela), ou, se não houver, diga que avisa quando abrir nova data. Não ofereça fazer a inscrição dela.`
        : "";
    const dinamico = (c.config?.aniversario ? promptDinamicoAniversario(ctx, conversa, retomada) : promptDinamico(ctx, conversa, retomada)) + avisoLinks;
    let r = await chamarClaude({ apiKey: ANTHROPIC_API_KEY, modelo: MODELO, blocoCacheavel: fixo, blocoDinamico: dinamico, maxTokens: 700, functionName: "campanha-responder" });
    if (r.erro || !r.texto) r = await chamarClaude({ apiKey: ANTHROPIC_API_KEY, modelo: MODELO_RESERVA, blocoCacheavel: fixo, blocoDinamico: dinamico, maxTokens: 700, functionName: "campanha-responder" });
    if (r.erro || !r.texto) return { erro: r.erro || "resposta_vazia" };
    const bruto = r.texto.trim().replace(/^```(json)?/i, "").replace(/```$/, "").trim();
    try {
        const inicio = bruto.indexOf("{"), fim = bruto.lastIndexOf("}");
        const d = JSON.parse(bruto.slice(inicio, fim + 1));
        if (typeof d.resposta === "string") d.resposta = trocarPerguntaDoLink(d.resposta, c.config?.link_convite || ev?.link_inscricao);
        if (typeof d.resposta === "string") d.resposta = corrigirInscricaoOpcional(d.resposta);
        if (typeof d.resposta === "string" && mesmoDia) d.resposta = tirarSaudacaoInicial(d.resposta);
        const nomeLead = String(ctx?.lead?.como_prefere_ser_chamado || String(ctx?.lead?.pessoaNome || "").split(" ")[0] || "").trim();
        const nomeCap = nomeLead ? nomeLead[0].toUpperCase() + nomeLead.slice(1).toLowerCase() : "";
        if (typeof d.resposta === "string") d.resposta = tirarNomeRepetido(d.resposta, nomeCap, conversa);
        if (typeof d.resposta === "string" && d.situacao !== "vai") d.resposta = ajustarEntusiasmo(d.resposta, conversa);
        // Somos a escola: "aí na Cidade Jardim" soa como quem está de fora (30/11/2026, pedido do usuário).
        if (typeof d.resposta === "string") d.resposta = d.resposta.replace(/(?<!\b(?:e|por|E|Por) )\b([Aa])í (na|no|nas|nos|em)\b/g, (_m: string, a: string, p: string) => `${a === "A" ? "Aqui" : "aqui"} ${p}`);
        if (typeof d.resposta === "string") d.resposta = corrigirLinksDeAtividades(d.resposta, eventos.filter((e) => e.link));
        if (typeof d.resposta === "string") d.resposta = corrigirDatasDeAtividades(d.resposta, eventos);
        if (typeof d.resposta === "string") d.resposta = corrigirLinkAulaExperimental(d.resposta, eventos, String(ctx?.lead?.filial || ""));
        if (typeof d.resposta === "string" && c.config?.aniversario) d.resposta = d.resposta.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "").replace(/ +([!?.,])/g, "$1").replace(/ {2,}/g, " ");
        if (typeof d.resposta === "string") d.resposta = corrigirDiasDaSemana(d.resposta.replace(/\s—\s/g, ", ").replace(/\*\*/g, "").trim(), hojeISO) || null;
        // Frase fixa quando ela acha que fala com o Henrique (o ajuste de saudação cortava o "Oii, como").
        if (c.config?.aniversario && d.reconheceu_pessoa) d.resposta = "Oii, como estão as coisas? Que bom falar com você!";
        // Escola que só responde: toda resposta leva o contato da escola; sem contato cadastrado, passa para a equipe.
        const filialLead = String(ctx?.lead?.filial || "");
        if (typeof d.resposta === "string" && d.resposta && soResponde.has(filialLead)) {
            const contato = soResponde.get(filialLead) || "";
            if (!contato) { d.precisa_humano = true; d.motivo_humano = d.motivo_humano || `${filialLead}: passar o contato da escola (não cadastrado no CRM)`; }
            else if (!d.resposta.replace(/\D/g, "").includes(contato.replace(/\D/g, "") || "\u0000") && !d.resposta.includes(contato)) {
                d.resposta = `${d.resposta.trim()}\n\nPara falar direto com a escola: ${contato}`;
            }
        }
        // Caso real 30/11 (Artur, Cidade Jardim): disse que a escola ia abrir turma sem nenhuma turma cadastrada.
        const escolaConversa = String(d.escola_preferida || ctx?.lead?.filial || "");
        d.sem_turma_cadastrada = !!escolaConversa && !comTurma.includes(escolaConversa);
        d.valores_permitidos = valoresEmCentavos(fixo + "\n" + String(c.config?.instrucoes || ""));
        d.links_permitidos = [...links, ev?.link_inscricao, c.config?.link_convite, ...(String(c.config?.instrucoes || "").match(/https?:\/\/\S+/g) || [])].filter(Boolean);
        d.primeira_aula_livre = escolasPrimeiraAula.includes(escolaConversa);
        d.evento_inscricao = evInscricao;
        if (!evInscricao) d.inscrever = null;
        // Link que não aceita mais inscrição (lotado, encerrado): o robô refaz a resposta uma vez
        // sem ele; se insistir, a resposta é barrada (caso real dez/2026: link inativo 24890).
        if (typeof d.resposta === "string") {
            const foraAgora: { id: string; motivo: string }[] = [];
            for (const id of new Set([...d.resposta.matchAll(/eventoId=(\d+)/g)].map((m: RegExpMatchArray) => m[1]))) {
                const st = await eventoNoUlisses(supabaseAdmin, Number(id));
                if (!st.ok) foraAgora.push({ id, motivo: st.motivo || "inscrições encerradas" });
            }
            if (foraAgora.length) {
                if (!linksFora.length) return await decidir(c, ev, ctx, conversa, hojeISO, retomada, mesmoDia, foraAgora);
                d.link_indisponivel = foraAgora[0].id;
            }
        }
        return { decisao: d };
    } catch (e) {
        return { erro: "json_invalido: " + String(e), bruto };
    }
}

function formatarReais(v: number): string {
    return "R$ " + v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// CallMeBot (WhatsApp pessoal do Henrique): secrets CALLMEBOT_PHONE e CALLMEBOT_APIKEY.
// Best-effort: sem os secrets, ou se a API falhar, a resposta automática segue normal.
async function avisarAtendimentoPendente(texto: string): Promise<void> {
    // 1º CallMeBot (grátis). Se não estiver configurado ou falhar, WhatsApp do admin pelo número
    // do CRM (lembrete-scraper; texto livre, só entrega com a janela de 24 h aberta).
    const fone = Deno.env.get("CALLMEBOT_PHONE"), chave = Deno.env.get("CALLMEBOT_APIKEY");
    if (fone && chave) {
        try {
            const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(fone)}&text=${encodeURIComponent(texto)}&apikey=${encodeURIComponent(chave)}`;
            const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
            await r.body?.cancel();
            if (r.ok) return;
        } catch (e) { console.warn("CallMeBot:", String(e)); }
    }
    await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/lembrete-scraper`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
        body: JSON.stringify({ texto }),
    }).then((r) => r.body?.cancel()).catch(() => {});
}

async function enviar(corpo: Record<string, unknown>) {
    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
        body: JSON.stringify({ atendenteNome: NOME_ATENDENTE, origemEnvio: "manual", ...corpo }),
    });
    let d: any = null; try { d = await resp.json(); } catch { /* */ }
    return { ok: resp.ok && d?.ok !== false, erro: d?.detalhe?.message || d?.erro };
}

async function arteJaEnviada(pessoa: string, url: string): Promise<boolean> {
    const { data } = await supabaseAdmin.from("mensagens_whatsapp").select("id, payload_bruto")
        .eq("pessoaIdentificador", pessoa).eq("direcao", "saida").eq("tipo", "imagem").limit(20);
    return (data || []).some((m: any) => m.payload_bruto?.imagem_url === url);
}

// Pós-evento (16/11/2026): a pessoa disse que foi. Marca a presença no Ulisses
// (POST /facade/compareceu) e na cópia local, que alimenta o painel de resultados.
async function marcarPresencaPosEvento(pessoa: string, c: any, ev: any, filialLead: string) {
    const { data: evento } = await supabaseAdmin.from("eventos").select("evento_id_ulisses").eq("id", ev.id).maybeSingle();
    if (!evento?.evento_id_ulisses) return;
    let { data: insc } = await supabaseAdmin.from("ulisses_inscricoes_evento").select("email_evento_id, compareceu, nome")
        .eq("evento_id_ulisses", evento.evento_id_ulisses).eq("pessoaIdentificador", pessoa).is("removido_em", null).limit(1).maybeSingle();
    if (!insc) {
        const { data: lead } = await supabaseAdmin.from("leads_inscricoes").select('"pessoaTelefoneNumero"').eq("pessoaIdentificador", pessoa).maybeSingle();
        const fim = String(lead?.pessoaTelefoneNumero || "").replace(/\D/g, "").slice(-8);
        if (fim.length === 8) {
            const { data: porTel } = await supabaseAdmin.from("ulisses_inscricoes_evento").select("email_evento_id, compareceu, nome")
                .eq("evento_id_ulisses", evento.evento_id_ulisses).is("removido_em", null).like("telefone", `%${fim}`);
            if (porTel?.length === 1) insc = porTel[0];
        }
    }
    let resultado = "sem inscrição encontrada";
    if (insc?.email_evento_id) {
        if (insc.compareceu === true) resultado = "já estava marcada";
        else {
            try {
                await chamarUlisses(supabaseAdmin, `/facade/compareceu/${insc.email_evento_id}/true`, { method: "POST" });
                await supabaseAdmin.from("ulisses_inscricoes_evento").update({ compareceu: true, visto_em: new Date().toISOString() }).eq("email_evento_id", insc.email_evento_id);
                resultado = "marcada no Ulisses";
            } catch (e) {
                resultado = "falha no Ulisses: " + String((e as Error).message).slice(0, 150);
                await avisarAtendimentoPendente(`🔔 CRM: presença no evento não foi marcada no Ulisses\n${filialLead || ""}: ${insc.nome || pessoa}. Marcar à mão.`);
            }
        }
    }
    await supabaseAdmin.from("evento_leads").update({ compareceu: true }).eq("evento_id", ev.id).eq("pessoaIdentificador", pessoa);
    await supabaseAdmin.from("log_atividade").insert({
        filial: filialLead, acao: "presenca_pos_evento", autor: NOME_ATENDENTE, pessoa_ids: [pessoa],
        detalhes: { campanha: c.slug, evento_id_ulisses: evento.evento_id_ulisses, email_evento_id: insc?.email_evento_id ?? null, resultado },
    });
}

async function aplicarDecisao(pessoa: string, c: any, ev: any, d: any, filialLead: string) {
    if (c.config?.pos_evento) {
        if (d.foi_ao_evento === true || d.foi_ao_evento === false) {
            await alterarTags(pessoa, { removerPrefixos: ["Pós-evento: "], adicionar: [d.foi_ao_evento ? "Pós-evento: Foi" : "Pós-evento: Não foi"] });
        }
        if (d.foi_ao_evento === true && ev) await marcarPresencaPosEvento(pessoa, c, ev, filialLead);
    } else {
        const etiqueta: Record<string, string> = { vai: "Campanha: Vai ao evento", talvez: "Campanha: Interessado", quer_info: "Campanha: Interessado", nao_vai: "Campanha: Não vai" };
        if (etiqueta[d.situacao]) await alterarTags(pessoa, { removerPrefixos: ["Campanha: "], adicionar: [etiqueta[d.situacao]] });
    }
    if (c.evento_id && !c.config?.pos_evento && (d.situacao === "vai" || d.situacao === "nao_vai")) {
        await supabaseAdmin.from("evento_leads").update({ resposta_convite: d.situacao === "vai" ? "confirmado" : "recusado" })
            .eq("evento_id", c.evento_id).eq("pessoaIdentificador", pessoa).eq("origem", "crm");
    }
    if (d.mudou_cidade) await alterarTags(pessoa, { adicionar: ["Conversa: Mudou de Cidade"] });
    // Visita à turma nova confirmada: a escola precisa ficar sabendo (aviso + lembrete; o robô continua).
    const visita = typeof d.visita_turma === "string" ? d.visita_turma.trim() : "";
    if (/^\d{2}\/\d{2}$/.test(visita)) {
        const { data: l } = await supabaseAdmin.from("leads_inscricoes").select("pessoaNome").eq("pessoaIdentificador", pessoa).maybeSingle();
        const nome = l?.pessoaNome || "Contato";
        await alterarTags(pessoa, { adicionar: ["Campanha: Visita à turma"] });
        await supabaseAdmin.from("leads_inscricoes").update({
            lembrete_em: hojeBrasilia(), lembrete_nota: `Avisar a escola: ${nome} vai assistir à aula da turma nova em ${visita} (sem compromisso).`,
        }).eq("pessoaIdentificador", pessoa);
        await avisarAtendimentoPendente(`📅 CRM: visita à turma nova\n${filialLead || ""}: ${nome} vai assistir à aula de ${visita}. Avisar a escola.`);
    }
    // Só aviso: "Contato em conferência" bloqueava todo envio e deixou sem resposta
    // quem só tinha mandado a mensagem automática da empresa (caso real 04/11).
    // "nome_informado" só vale se o número já foi apontado como de outra pessoa
    // (nunca sobrescreve o nome de quem é de fato a pessoa do cadastro).
    const jaConferir = d.nome_informado && !d.numero_errado
        ? listaTags((await supabaseAdmin.from("leads_inscricoes").select("tags").eq("pessoaIdentificador", pessoa).maybeSingle()).data?.tags).includes("Campanha: Nome a conferir")
        : false;
    if (d.numero_errado || jaConferir) {
        // Caso real 04/11 (Francisco): "não sei quem é Francisco", e o robô continuou
        // chamando de Francisco. O número é de outra pessoa: o nome do cadastro sai de
        // uso (como_prefere_ser_chamado vazio, ou o nome que ela mesma informou) e fica
        // uma nota para a equipe corrigir o cadastro.
        await alterarTags(pessoa, { adicionar: ["Campanha: Nome a conferir"] });
        const { data: l } = await supabaseAdmin.from("leads_inscricoes").select("pessoaNome, resumo_ia").eq("pessoaIdentificador", pessoa).maybeSingle();
        const nomeInformado = typeof d.nome_informado === "string" ? d.nome_informado.trim().slice(0, 60) : "";
        const nota = nomeInformado
            ? `Este WhatsApp é de ${nomeInformado}, não de ${l?.pessoaNome || "quem está no cadastro"}. Conferir o cadastro.`
            : `Quem responde neste WhatsApp disse que não é ${l?.pessoaNome || "a pessoa do cadastro"}. Conferir o cadastro.`;
        const resumo = String(l?.resumo_ia || "");
        await supabaseAdmin.from("leads_inscricoes").update({
            como_prefere_ser_chamado: nomeInformado || null,
            ...(resumo.includes(nota) ? {} : { resumo_ia: [resumo, nota].filter(Boolean).join("\n---\n") }),
        }).eq("pessoaIdentificador", pessoa);
    }
    if (d.nao_contatar) await alterarTags(pessoa, { adicionar: ["Não Contatar"] });
    if (d.precisa_humano) {
        await alterarTags(pessoa, { adicionar: ["Campanha: Falar com atendente"] });
        await avisarAtendimentoPendente(`🔔 CRM: ${(c.nome || "Campanha").replace(/^Nova turma do Curso de Filosofia para Viver/i, "Nova turma")}\n${filialLead || ""} — ${d.motivo_humano || "pediu atendimento"}\nResponder no CRM (Mensagens).`);
        // A conversa passou para uma pessoa: o robô pausa nela até alguém religar no CRM.
        await supabaseAdmin.from("leads_inscricoes").update({
            lembrete_em: hojeBrasilia(), lembrete_nota: `Campanha ${c.nome}: ${d.motivo_humano || "pediu atendimento"}`,
            robo_pausado_em: new Date().toISOString(), robo_pausado_por: d.pediu_atendente ? "Pedido de atendente" : "Passado para atendente",
        }).eq("pessoaIdentificador", pessoa);
    }
    if (d.escola_preferida && d.escola_preferida !== filialLead) {
        const nota = `Campanha ${c.nome}: prefere a unidade ${d.escola_preferida}.`;
        const { data: l } = await supabaseAdmin.from("leads_inscricoes").select("resumo_ia").eq("pessoaIdentificador", pessoa).maybeSingle();
        if (!String(l?.resumo_ia || "").includes(nota)) {
            await supabaseAdmin.from("leads_inscricoes").update({ resumo_ia: [l?.resumo_ia, nota].filter(Boolean).join("\n---\n") }).eq("pessoaIdentificador", pessoa);
        }
    }
    await supabaseAdmin.from("log_atividade").insert({
        filial: filialLead, acao: "campanha_resposta_automatica", autor: NOME_ATENDENTE, pessoa_ids: [pessoa],
        detalhes: { campanha: c.slug, situacao: d.situacao, precisa_humano: !!d.precisa_humano, escola_preferida: d.escola_preferida || null },
    });
}

// Responde a conversa de UMA pessoa, se a última mensagem ainda for dela.
// Campanha de relacionamento com config.template_sem_presenca (28/11/2026): se o nosso
// último modelo para a pessoa perguntou "Você conseguiu ir?", a conversa é tratada como
// pós-evento daquele evento (mesmo prompt, etiquetas e marcação de presença no Ulisses).
async function eventoDaPerguntaDePresenca(pessoa: string, c: any) {
    if (c.evento_id || !c.config?.template_sem_presenca) return null;
    const { data: ult } = await supabaseAdmin.from("mensagens_whatsapp").select("corpo_texto, payload_bruto")
        .eq("pessoaIdentificador", pessoa).eq("direcao", "saida").eq("tipo", "template").neq("wa_status", "falhou")
        .order("criado_em", { ascending: false }).limit(1).maybeSingle();
    const nomeModelo = (ult as any)?.payload_bruto?.template_nome;
    if (nomeModelo !== c.config.template_sem_presenca && !/conseguiu ir\?/i.test(String(ult?.corpo_texto || ""))) return null;
    const hoje = hojeBrasilia();
    let q = supabaseAdmin.from("evento_leads").select("eventos!inner(id)").eq("pessoaIdentificador", pessoa)
        .eq("origem", "ulisses").lt("eventos.data", hoje);
    if (c.config?.ultimo_evento_desde) q = q.gte("eventos.data", c.config.ultimo_evento_desde);
    const { data } = await q.order("data", { foreignTable: "eventos", ascending: false }).limit(1).maybeSingle();
    const id = (data as any)?.eventos?.id;
    return id ? await descreverEvento(id) : null;
}

// O robô fica fora da conversa quando: a IA foi desligada nela, alguém pausou pelo botão (até
// religar) ou houve pausa automática / mensagem da equipe e a conversa ainda não ficou 1 h em
// silêncio (crm_robo_fora_motivo). Caso real 27/11 (Rayssa): o robô continuou depois que o
// Henrique entrou.
async function motivoRoboFora(pessoa: string): Promise<string | null> {
    const { data, error } = await supabaseAdmin.rpc("crm_robo_fora_motivo", { p_pid: pessoa });
    if (error) return "não foi possível conferir a pausa: " + error.message;
    return data || null;
}

// Pedido explícito para falar com uma pessoa (ou desconfiança de que é robô): não passa
// pela IA. Resposta fixa e a conversa vai para a equipe.
const RE_PEDIDO_ATENDENTE = /(?<![a-zà-ú])(atendente|atendimento humano|falar com (algu[eé]m|uma pessoa|uma atendente|um atendente|um humano|o respons[aá]vel|a secretaria)|pessoa de verdade|pessoa real|ser humano|humano|(voc[eê] )?[eé] (uma? )?(rob[oô]|bot|ia|intelig[eê]ncia artificial|m[aá]quina)|(isso|aqui) [eé] (uma? )?(rob[oô]|bot|ia|autom[aá]tico)|t[oô] falando com (uma? )?(rob[oô]|bot|ia|m[aá]quina)|resposta autom[aá]tica)(?![a-zà-ú])/i;
const TEXTO_PEDIDO_ATENDENTE = "Claro! Vou pedir para uma pessoa da equipe te responder aqui mesmo. Só um instante.";

async function responder(pessoa: string, mensagemId: number | null, esperaSegundos: number) {
    let c = await campanhaDoLead(pessoa);
    if (!c) return { pessoa, pulado: "fora de campanha ativa" };
    const fora = await motivoRoboFora(pessoa);
    if (fora) return { pessoa, pulado: fora };
    const { data: ultima } = await supabaseAdmin.from("mensagens_whatsapp")
        .select("id, direcao, tipo, criado_em").eq("pessoaIdentificador", pessoa).neq("wa_status", "falhou")
        .order("criado_em", { ascending: false }).limit(1).maybeSingle();
    if (!ultima || ultima.direcao !== "entrada") return { pessoa, pulado: "já respondida" };
    if (mensagemId && ultima.id !== mensagemId) return { pessoa, pulado: "chegou mensagem mais nova" };
    if (!podeResponderAgora(ultima.criado_em)) {
        // 20h-22h: não interrompe uma conversa em andamento (respondemos há menos de 30 min).
        const { data: nossa } = await supabaseAdmin.from("mensagens_whatsapp").select("criado_em")
            .eq("pessoaIdentificador", pessoa).eq("direcao", "saida").neq("wa_status", "falhou")
            .order("criado_em", { ascending: false }).limit(1).maybeSingle();
        const emAndamento = nossa && Date.now() - new Date(nossa.criado_em).getTime() < 30 * 60_000 && podeResponderAgora(ultima.criado_em, new Date(), true);
        if (!emAndamento) return { pessoa, pulado: "fora do horário de resposta (volta às 8h)" };
    }
    // Junta mensagens em sequência: espera um pouco depois da última.
    const falta = new Date(ultima.criado_em).getTime() + esperaSegundos * 1000 - Date.now();
    if (falta > 0) {
        await dormir(Math.min(falta, 40_000));
        const { data: nova } = await supabaseAdmin.from("mensagens_whatsapp").select("id, direcao")
            .eq("pessoaIdentificador", pessoa).neq("wa_status", "falhou").order("criado_em", { ascending: false }).limit(1).maybeSingle();
        if (!nova || nova.id !== ultima.id) return { pessoa, pulado: "chegou mensagem mais nova durante a espera" };
    }
    if (ultima.tipo === "audio") {
        // A transcrição roda a cada 2 min; aqui adiantamos para não deixar a pessoa esperando.
        await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/transcrever-audios-crm`, {
            method: "POST", headers: { "Content-Type": "application/json", "x-funil-token": Deno.env.get("FUNIL_ANALISE_TOKEN") || "" }, body: "{}",
        }).catch(() => {});
    }
    // Reserva presa: se a execução anterior morreu no meio (ex.: servidor
    // sobrecarregado em 04/11/2026), a reserva ficava "processando" para
    // sempre e a pessoa nunca recebia resposta. Depois de 5 min, libera.
    // Não duplica envio: antes de enviar, confere se a última mensagem ainda é dela.
    await supabaseAdmin.from("campanha_respostas_bot").delete().eq("mensagem_id", ultima.id)
        .eq("status", "processando").lt("criado_em", new Date(Date.now() - 5 * 60_000).toISOString());
    // Reserva: a chave primária impede que webhook e cron respondam a mesma mensagem.
    const { error: erroReserva } = await supabaseAdmin.from("campanha_respostas_bot")
        .insert({ mensagem_id: ultima.id, pessoaIdentificador: pessoa, campanha_id: c.id });
    if (erroReserva) return { pessoa, pulado: "já assumida" };

    const hojeISO = hojeBrasilia();
    let ev = c.evento_id ? await descreverEvento(c.evento_id) : null;
    const evPergunta = await eventoDaPerguntaDePresenca(pessoa, c);
    if (evPergunta) { ev = evPergunta; c = { ...c, config: { ...c.config, pos_evento: true } }; }
    const ctx = await contextoDoLead(pessoa);
    const h = await historico(pessoa);
    // Resposta automática do WhatsApp dela (ausência, "retornarei"...): não se
    // responde, para não parecer robô conversando com robô (caso real 04/11).
    if (ctx && ehRespostaAutomatica(h.msgs)) {
        await supabaseAdmin.from("campanha_respostas_bot").update({ status: "resposta_automatica", respondido_em: new Date().toISOString() }).eq("mensagem_id", ultima.id);
        return { pessoa, pulado: "mensagem automática do contato" };
    }
    if (!ctx) {
        await supabaseAdmin.from("campanha_respostas_bot").update({ status: "sem_lead" }).eq("mensagem_id", ultima.id);
        return { pessoa, pulado: "lead não encontrado" };
    }
    if (h.ultimaDoLeadIlegivel && ultima.tipo === "audio") {
        // Ainda sem transcrição: libera a reserva para a próxima varredura.
        await supabaseAdmin.from("campanha_respostas_bot").delete().eq("mensagem_id", ultima.id);
        return { pessoa, pulado: "áudio aguardando transcrição" };
    }
    // Retomada de um dia para o outro: nossa última mensagem foi em outro dia.
    const nossaUltima = [...h.msgs].reverse().find((m: any) => m.direcao === "saida");
    const retomada = nossaUltima && hojeBrasilia(new Date(nossaUltima.criado_em)) !== hojeISO ? saudacaoDoHorario() : null;
    const mesmoDia = !!nossaUltima && !retomada;
    const { data: recentes } = await supabaseAdmin.from("mensagens_whatsapp").select("direcao, corpo_texto")
        .eq("pessoaIdentificador", pessoa).neq("wa_status", "falhou").order("criado_em", { ascending: false }).limit(6);
    const textoNovoDela: string[] = [];
    for (const m of recentes || []) { if (m.direcao !== "entrada") break; textoNovoDela.push(String(m.corpo_texto || "")); }
    if (RE_PEDIDO_ATENDENTE.test(textoNovoDela.join(" "))) {
        const envio = await enviar({ pessoaIdentificador: pessoa, tipo: "texto", texto: TEXTO_PEDIDO_ATENDENTE });
        const dAt = { resposta: TEXTO_PEDIDO_ATENDENTE, situacao: "outro", precisa_humano: true, pediu_atendente: true, motivo_humano: "pediu para falar com uma pessoa" };
        await aplicarDecisao(pessoa, c, ev, dAt, ctx.lead.filial);
        await supabaseAdmin.from("campanha_respostas_bot").update({ status: envio.ok ? "pedido_atendente" : "falha_envio: " + String(envio.erro || "").slice(0, 200), resposta: TEXTO_PEDIDO_ATENDENTE, decisao: dAt, respondido_em: new Date().toISOString() })
            .eq("mensagem_id", ultima.id);
        return { pessoa, status: "pedido_atendente" };
    }
    if (c.config?.aniversario) {
        const relacao = relacaoAniversario(listaTags(ctx.lead.tags));
        const { data: parabens } = await supabaseAdmin.from("mensagens_whatsapp").select("criado_em")
            .eq("pessoaIdentificador", pessoa).eq("direcao", "saida").eq("tipo", "template").neq("wa_status", "falhou")
            .filter("payload_bruto->>template_nome", "eq", "aniversario").order("criado_em", { ascending: false }).limit(1).maybeSingle();
        const { count: tentativas } = await supabaseAdmin.from("mensagens_whatsapp").select("id", { count: "exact", head: true })
            .eq("pessoaIdentificador", pessoa).eq("direcao", "saida").neq("wa_status", "falhou").eq("atendente_nome", NOME_ATENDENTE)
            .gte("criado_em", parabens?.criado_em || new Date(Date.now() - 3 * 86400_000).toISOString());
        const continuacao = (tentativas || 0) >= (MAX_MENSAGENS_ANIVERSARIO[relacao] ?? 2);
        if (continuacao) {
            // Já usamos as mensagens previstas e ela continua: o robô segue (convite para atividades)
            // e o admin é avisado uma vez por conversa de aniversário.
            const desde = parabens?.criado_em || new Date(Date.now() - 3 * 86400_000).toISOString();
            const { count: jaAvisado } = await supabaseAdmin.from("log_atividade").select("id", { count: "exact", head: true })
                .eq("acao", "aniversario_conversa_continua").contains("pessoa_ids", [pessoa]).gte("criado_em", desde);
            if (!jaAvisado) {
                await avisarAtendimentoPendente(`🎂 CRM: aniversário (${relacao})\n${ctx.lead.pessoaNome || ""} — ${ctx.lead.filial || ""}\nContinua conversando depois das mensagens previstas. O robô segue, convidando para atividades. Acompanhar em Mensagens.`);
                await supabaseAdmin.from("log_atividade").insert({ filial: ctx.lead.filial, acao: "aniversario_conversa_continua", autor: NOME_ATENDENTE, pessoa_ids: [pessoa], detalhes: { relacao } });
            }
        }
        (ctx as any).aniversario = { relacao, tentativas: tentativas || 0, continuacao };
        c = { ...c, filiais: [ctx.lead.filial] };
    }
    const r = await decidir(c, ev, ctx, h.texto, hojeISO, retomada, mesmoDia);
    if (r.erro) {
        await supabaseAdmin.from("campanha_respostas_bot").delete().eq("mensagem_id", ultima.id);
        return { pessoa, erro: r.erro };
    }
    const d = r.decisao;
    let alertaAniversario: string | null = null;
    if (c.config?.aniversario) {
        if (d.reconheceu_pessoa) { d.precisa_humano = true; d.pausa_manual = true; d.motivo_humano = "aniversário: achou que falava com você pessoalmente (robô pausado até religar)"; }
        const motivos = [d.assunto_sensivel && "contou algo delicado", d.quer_voltar && "quer voltar para a escola"].filter(Boolean);
        if (motivos.length && !d.precisa_humano) alertaAniversario = motivos.join(", ");
    }
    let status = "sem_resposta";
    // Inscrição pela conversa: a pessoa mandou nome completo e e-mail. O texto de confirmação é do
    // código (nunca da IA) e só sai depois que o Ulisses aceitou.
    let respostaDoSistema = false;
    if (d.inscrever && d.evento_inscricao) {
        const ev = d.evento_inscricao;
        const nomeI = String(d.inscrever.nome || "").trim().replace(/\s+/g, " ");
        const emailI = String(d.inscrever.email || "").trim().toLowerCase();
        const primeiro = nomeI.split(" ")[0] ? nomeI.split(" ")[0][0].toUpperCase() + nomeI.split(" ")[0].slice(1).toLowerCase() : "";
        const quando = `${diaDaSemana(ev.data)}, ${dataBR(ev.data).slice(0, 5)}${ev.hora ? ", às " + String(ev.hora).slice(0, 5) : ""}`;
        respostaDoSistema = true;
        if (!nomeCompletoValido(nomeI) || !emailValido(emailI) || !ditoPelaPessoa(emailI, h.texto)) {
            d.resposta = "Para fazer sua inscrição por aqui preciso do seu nome completo e de um e-mail válido. Pode me mandar?";
        } else if (d.escola_preferida && d.escola_preferida !== ev.filial) {
            d.resposta = "Vou ver a inscrição nessa unidade e já te retorno.";
            d.precisa_humano = true;
            d.motivo_humano = `Inscrição pedida para outra unidade (${d.escola_preferida}). Dados: ${nomeI}, ${emailI}`;
        } else {
            const { data: tel } = await supabaseAdmin.from("leads_inscricoes").select('"pessoaTelefoneDDD", "pessoaTelefoneNumero"').eq("pessoaIdentificador", pessoa).maybeSingle();
            const res = await inscreverPeloRobo(supabaseAdmin, {
                pessoa, ev, nome: nomeI, email: emailI, campanha: c.slug,
                ddd: String(tel?.pessoaTelefoneDDD || "").replace(/\D/g, ""), telefone: String(tel?.pessoaTelefoneNumero || "").replace(/\D/g, ""),
            });
            d.inscricao_resultado = { ok: res.ok, ja: !!res.jaInscrita, erro: res.erro || null, email_evento_id: res.emailEventoId ?? null };
            if (res.ok) {
                d.situacao = "vai";
                d.resposta = res.jaInscrita
                    ? `${primeiro}, você já está na lista de ${ev.nome}. Te esperamos ${quando}!`
                    : `Pronto, ${primeiro}! Sua inscrição para ${ev.nome} está feita. Te esperamos ${quando}.`;
                if (!res.jaInscrita) await avisarAtendimentoPendente(`✅ CRM: inscrição feita pelo robô\n${ctx.lead.filial || ""}: ${nomeI} em "${ev.nome}" (${dataBR(ev.data).slice(0, 5)}).${res.emailEventoId ? "" : " O Ulisses aceitou, mas a inscrição ainda não apareceu na lista: conferir."}`);
                if (!res.jaInscrita) await supabaseAdmin.from("log_atividade").insert({
                    filial: ctx.lead.filial, acao: "inscricao_pelo_robo", autor: NOME_ATENDENTE, pessoa_ids: [pessoa],
                    detalhes: { campanha: c.slug, evento: ev.nome, evento_id_ulisses: ev.evento_id_ulisses, email_evento_id: res.emailEventoId ?? null },
                });
            } else {
                d.resposta = `Tentei fazer sua inscrição por aqui e não consegui agora. Vou ver isso e já te retorno.${ev.link_inscricao && !/encerrad|esgotad/i.test(String(res.erro)) ? " Se preferir, o link é " + ev.link_inscricao : ""}`;
                d.precisa_humano = true;
                d.motivo_humano = `Inscrição pela conversa não foi feita (${res.erro}). Dados: ${nomeI}, ${emailI}`;
            }
        }
    }
    let bloqueio = d.resposta && !respostaDoSistema ? motivoBloqueioResposta(d.resposta, d.links_permitidos || [], d.valores_permitidos || [], { primeiraAulaLivre: !!d.primeira_aula_livre }) : null;
    if (!bloqueio && d.link_indisponivel && !respostaDoSistema) bloqueio = `link de inscrição que não aceita mais inscrições (${d.link_indisponivel})`;
    if (!bloqueio && d.resposta && d.sem_turma_cadastrada && falaDeTurmaNova(d.resposta)) bloqueio = "falou de turma nova sem turma cadastrada na escola";
    if (!bloqueio && d.resposta && c.config?.aniversario) {
        const termo = citaAssuntoDelicado(d.resposta, h.texto);
        if (termo) bloqueio = `citou assunto delicado (${termo}) que a pessoa não mencionou`;
    }
    if (bloqueio) {
        // Trava: não envia, e a conversa vai para atendimento humano (caso real 05/11:
        // o robô inventou "R$ 100,00" e disse que tinha confirmado com a equipe).
        status = "bloqueada: " + bloqueio;
        d.precisa_humano = true;
        d.motivo_humano = `Resposta automática bloqueada (${bloqueio}). Responder manualmente.`;
    } else if (d.resposta) {
        // Confere de novo: um atendente pode ter respondido enquanto a IA pensava.
        const { data: agora } = await supabaseAdmin.from("mensagens_whatsapp").select("id")
            .eq("pessoaIdentificador", pessoa).neq("wa_status", "falhou").order("criado_em", { ascending: false }).limit(1).maybeSingle();
        if (agora?.id !== ultima.id) status = "ultrapassada";
        else if (await motivoRoboFora(pessoa)) status = "pausado_durante";
        else {
            // Texto (com o link) primeiro, arte depois: se a execução cair no meio,
            // o essencial já saiu (caso real 04/11: só a arte chegou e o texto não).
            const envio = await enviar({ pessoaIdentificador: pessoa, tipo: "texto", texto: d.resposta });
            status = envio.ok ? "respondida" : "falha_envio: " + String(envio.erro || "").slice(0, 200);
            if (envio.ok && d.enviar_arte && !c.config?.pos_evento && ev?.imagem_url && !(await arteJaEnviada(pessoa, ev.imagem_url))) {
                await enviar({ pessoaIdentificador: pessoa, tipo: "imagem", imagemUrl: ev.imagem_url, caption: "" });
            }
        }
    }
    await aplicarDecisao(pessoa, c, ev, d, ctx.lead.filial);
    if (d.pausa_manual) await supabaseAdmin.from("leads_inscricoes").update({ robo_pausa_manual: true }).eq("pessoaIdentificador", pessoa);
    if (alertaAniversario) {
        await avisarAtendimentoPendente(`🎂 CRM: aniversário\n${ctx.lead.pessoaNome || ""} — ${ctx.lead.filial || ""}\n${alertaAniversario}. O robô continua respondendo. Acompanhar em Mensagens.`);
        await supabaseAdmin.from("leads_inscricoes").update({ lembrete_em: hojeBrasilia(), lembrete_nota: `Aniversário: ${alertaAniversario}` }).eq("pessoaIdentificador", pessoa);
    }
    // O robô respondeu depois que uma pausa automática expirou: some o aviso "pausado" no CRM.
    if (status === "respondida" && !d.precisa_humano) {
        await supabaseAdmin.from("leads_inscricoes").update({ robo_pausado_em: null, robo_pausado_por: null })
            .eq("pessoaIdentificador", pessoa).eq("robo_pausa_manual", false).not("robo_pausado_em", "is", null);
    }
    await supabaseAdmin.from("campanha_respostas_bot").update({ status, resposta: d.resposta, decisao: d, respondido_em: new Date().toISOString() })
        .eq("mensagem_id", ultima.id);
    return { pessoa, status, situacao: d.situacao };
}

async function checarInscricoes(prazo: number) {
    const { data, error } = await supabaseAdmin.rpc("campanha_checagens_inscricao", { p_limite: 5 });
    if (error) return [{ erro: error.message }];
    const feitos: any[] = [];
    for (const k of data || []) {
        if (Date.now() > prazo) break;
        // Registra antes de enviar: a chave primária impede perguntar duas vezes.
        const { error: e1 } = await supabaseAdmin.from("campanha_checagens")
            .insert({ campanha_id: k.campanha_id, pessoaIdentificador: k.pessoa, tipo: "inscricao", status: "enviando" });
        if (e1) continue;
        const { data: c } = await supabaseAdmin.from("campanhas_whatsapp").select("*").eq("id", k.campanha_id).single();
        const ctx = await contextoDoLead(k.pessoa);
        const l = ctx?.lead;
        const base = String(l?.como_prefere_ser_chamado || String(l?.pessoaNome || "").trim().split(/\s+/)[0] || "").trim();
        const nome = base ? base.charAt(0).toUpperCase() + base.slice(1).toLowerCase() : "";
        const evCheck = c?.evento_id ? await descreverEvento(c.evento_id) : null;
        const ofereco = c && evCheck && !!(await eventoParaInscricao(c, evCheck, "", hojeBrasilia()));
        const texto = `Oi${nome ? ", " + nome : ""}! Deu certo sua inscrição para ${c?.evento_com_artigo || "o evento"}? ${ofereco ? "Se preferir, faço por aqui: é só me mandar seu nome completo e seu e-mail." : "Se precisar de algum auxílio, é só me avisar!"} 😊`;
        const envio = await enviar({ pessoaIdentificador: k.pessoa, tipo: "texto", texto });
        await supabaseAdmin.from("campanha_checagens").update({ status: envio.ok ? "enviada" : "falha: " + String(envio.erro || "").slice(0, 150) })
            .eq("campanha_id", k.campanha_id).eq("pessoaIdentificador", k.pessoa).eq("tipo", "inscricao");
        feitos.push({ pessoa: k.pessoa, ok: envio.ok });
    }
    return feitos;
}

async function simular(corpo: any) {
    const { data: c } = await supabaseAdmin.from("campanhas_whatsapp").select("*").eq("slug", corpo.campanha || "dmf-2026").single();
    const ev = c.evento_id ? await descreverEvento(c.evento_id) : null;
    const ctx = corpo.pessoa ? await contextoDoLead(corpo.pessoa)
        : { lead: { pessoaNome: corpo.nome || "MARIA DAS GRAÇAS SILVA", filial: corpo.filial || "Goiânia - Jardim América", tags: corpo.tags || [], historico_eventos: corpo.eventos || [], motivo_saida: corpo.motivo_saida || null, resumo_ia: corpo.resumo || null }, memoria: null };
    const conversa = (corpo.conversa || []).map((m: any) => `${m.de === "lead" ? "Lead" : "Escola"}: ${m.texto}`).join("\n");
    if (c.config?.aniversario) {
        const rel = corpo.relacao || "ex-aluno";
        (ctx as any).aniversario = { relacao: rel, tentativas: Number(corpo.tentativas || 0), continuacao: Number(corpo.tentativas || 0) >= (MAX_MENSAGENS_ANIVERSARIO[rel as string] ?? 2) };
        const r: any = await decidir({ ...c, filiais: [ctx!.lead.filial] }, null, ctx, conversa, hojeBrasilia(), corpo.retomada || null, corpo.mesmoDia !== false);
        if (r.decisao?.resposta) r.trava = citaAssuntoDelicado(r.decisao.resposta, conversa);
        return r;
    }
    return await decidir(c, ev, ctx, conversa, hojeBrasilia(), corpo.retomada || null, !!corpo.mesmoDia);
}

Deno.serve(async (req) => {
    const token = Deno.env.get("FUNIL_ANALISE_TOKEN");
    if (!token || req.headers.get("x-funil-token") !== token) return new Response("Não autorizado", { status: 401 });
    let corpo: any = {};
    try { corpo = await req.json(); } catch { /* */ }
    try {
        if (corpo.acao === "simular") return json({ ok: true, ...(await simular(corpo)) });
        // Conferência sem efeito: situação do link no Ulisses e, com "evento" (id do CRM), a vaga que seria usada.
        if (corpo.acao === "ver_link") { const st = await eventoNoUlisses(supabaseAdmin, Number(corpo.evento_id_ulisses)); return json({ disponivel: st.ok, motivo: st.motivo || null, nome: st.dados?.nome || null }); }
        if (corpo.acao === "ver_inscricao") {
            const evT = await descreverEvento(Number(corpo.evento));
            if (!evT) return json({ ok: false, erro: "evento não encontrado" });
            return json({ ok: true, evento: { nome: evT.nome, filial: evT.filial, data: evT.data }, resultado: await inscreverPeloRobo(supabaseAdmin, {
                pessoa: String(corpo.pessoa || "teste-sem-cadastro"), ev: evT, nome: "Teste Sem Envio", email: "teste-sem-envio@exemplo.invalid", ddd: "62", telefone: "900000000", simular: true }) });
        }
        if (corpo.pessoa && corpo.mensagem_id) return json({ ok: true, ...(await responder(String(corpo.pessoa), Number(corpo.mensagem_id), 20)) });
        // Varredura: horário comercial espera 25s depois da última mensagem; fora dele, 2,5 min.
        const espera = horarioComercial() ? 25 : 150;
        const { data: aguardando, error } = await supabaseAdmin.rpc("campanha_conversas_aguardando", { p_espera_segundos: espera, p_limite: 6 });
        if (error) return json({ ok: false, erro: error.message }, 500);
        const prazo = Date.now() + 110_000;
        const feitos = [];
        for (const a of aguardando || []) {
            if (Date.now() > prazo) break;
            feitos.push(await responder(a.pessoa, a.mensagem_id, 0));
        }
        // "Deu certo sua inscrição?" para quem disse que ia, 12h a 23h depois,
        // ainda sem inscrição no Ulisses (só em horário comercial, janela aberta).
        const checagens = horarioComercial() && Date.now() < prazo ? await checarInscricoes(prazo) : [];
        return json({ ok: true, feitos, checagens });
    } catch (e) {
        console.error(e);
        return json({ ok: false, erro: String((e as Error).message || e) }, 500);
    }
});
