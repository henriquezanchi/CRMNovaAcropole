// Edge Function: envia uma mensagem de WhatsApp (texto livre ou template)
// pra um lead, via Meta Cloud API, e grava o resultado em mensagens_whatsapp.
//
// Chamada pelo frontend via `supabaseClient.functions.invoke('whatsapp-send', {...})`.
// Mantém verificação de JWT padrão (o supabase-js já manda a chave publishable
// como Bearer automaticamente) — ver supabase/config.toml.
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { supabaseAdmin, NOME_TABELA_LEADS, NOME_TABELA_MENSAGENS } from "../_shared/supabaseAdmin.ts";
import { alterarTags } from "../_shared/tags.ts";
import { montarNumeroE164 } from "../_shared/telefone.ts";
import { motivoBloqueioContato, motivoIntegridadeContato, temTagNaoContatar, TEXTO_CONFIRMACAO_NAO_CONTATAR } from "../_shared/preferencia-contato.ts";
import { motivoRascunhoAgente } from "../_shared/rascunho-agente.mjs";
import { aplicarReacao } from "../_shared/reacoes.ts";
import { bloqueioDoNumero, GRAPH_VERSION, numeroParaNovaMensagem, numeroValidoParaCampanha, tokenDoNumero } from "../_shared/whatsapp-numeros.ts";
import { chaveTelefone, envioDeHumano, MODELO_PORTAL, MODELO_RETORNO_ATENDIMENTO } from "../_shared/portal.ts";
import { ehChamadaDeServidor, ehChamadaDoPortal } from "../_shared/autorizacao.ts";

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
}

// Inscrição em evento do Ulisses (histórico importado ou vínculo vindo do
// Ulisses) conta como evidência de contato permitido — ver preferencia-contato.ts.
async function temInscricaoUlisses(pessoa: string, historico: unknown): Promise<boolean> {
    let lista: unknown = historico;
    try { if (typeof lista === 'string') lista = JSON.parse(lista); } catch { lista = null; }
    if (Array.isArray(lista) && lista.length > 0) return true;
    const { count } = await supabaseAdmin.from('evento_leads').select('id', { count: 'exact', head: true }).eq('pessoaIdentificador', pessoa).eq('origem', 'ulisses');
    return (count || 0) > 0;
}

Deno.serve(async (req) => {
    const cors = handleCors(req);
    if (cors) return cors;

    if (req.method !== "POST") return json({ ok: false, erro: "method_not_allowed" }, 405);

    let corpoReq: {
        pessoaIdentificador?: string;
        // Responder um número "não identificado" (mensagem recebida sem
        // nenhum lead casado por telefone, ver whatsapp-webhook) — quando
        // vem preenchido SEM pessoaIdentificador, manda texto livre direto
        // pra esse número, sem lead/filial nenhum resolvido. Não suportado
        // pra template/imagem/documento (não faz sentido sem lead pra
        // resolver as variáveis) — só texto.
        telefoneWhatsapp?: string;
        tipo?: "texto" | "template" | "imagem" | "documento" | "audio" | "reacao";
        texto?: string;
        templateNome?: string;
        templateIdioma?: string;
        templateParams?: string[];
        templatePreview?: string;
        imagemUrl?: string;
        documentoUrl?: string;
        audioUrl?: string;
        nomeArquivo?: string;
        caption?: string;
        atendenteNome?: string;
        mensagemAlvoId?: string;
        emoji?: string;
        // Responder a UMA mensagem específica (pedido do usuário,
        // 2026-09-29: "igual no whatsapp real") — `contextoMessageId` é o
        // wa_message_id da mensagem citada, exigido pela Graph API pra
        // montar o `context` da resposta; `contextoPreview`/`contextoRemetente`
        // são só nossos, guardados em payload_bruto pra renderizar a
        // citação no balão sem precisar resolver de novo depois (ver
        // resolverCitacaoWpp(), js/whatsapp.js).
        contextoMessageId?: string;
        contextoPreview?: string;
        contextoRemetente?: string;
        // Pedido do usuário (2026-10-01): "quando for eu, coloque meu
        // nome, quando for API, coloque API, e mude para o nome do SDR
        // que assumir a conversa" — a fila automática antiga (round-robin
        // entre qualquer usuário com módulo tab-whatsapp, mesmo quem
        // nunca logou — ver bug real da Ediliene) foi substituída por
        // isto: `wpp_atendente_responsavel` passa a refletir quem REALMENTE
        // mandou a última mensagem. 'campanha' = disparo em massa
        // (Convidar API/Janela Aberta) — grava "API", não o nome de quem
        // clicou o botão (não é uma resposta pessoal a ESTA conversa).
        // Omitido/'manual' = resposta de verdade de um atendente (1:1,
        // inclusive sugestão de IA revisada e enviada) — grava o nome
        // real de quem está logado.
        // "aniversario" = parabéns automático (parabenizar-aniversariantes):
        // só vale com o modelo `aniversario`, e aí não é campanha — só quem
        // pediu para não ser contatado bloqueia.
        origemEnvio?: "manual" | "campanha" | "aniversario" | "aviso_dono";
        // Número escolhido pelo agendador de campanhas (agência ou número extra, 28/11/2026). Só vale para modelo
        // de campanha; qualquer outro envio segue a regra de sempre.
        phoneNumberIdEnvio?: string;
        rascunhoAgente?: {tipo:"geral"|"convite";id:number};
        // Conversa da seção "Portal" (alunos do Portal do Aluno, 29/11/2026): enviada pelo TELEFONE (o aluno pode não
        // ter cadastro no CRM). Vale para texto, anexos, reação e o modelo do Portal; o número precisa estar em
        // portal_contatos. A mensagem é gravada no cadastro do CRM da última mensagem desse telefone, se houver.
        portal?: boolean;
    };
    try {
        corpoReq = await req.json();
    } catch {
        return json({ ok: false, erro: "json_invalido" }, 400);
    }

    const { pessoaIdentificador, telefoneWhatsapp, tipo, texto, templateNome, templateIdioma, templateParams, templatePreview, imagemUrl, documentoUrl, audioUrl, nomeArquivo, caption, atendenteNome, mensagemAlvoId, emoji, contextoMessageId, contextoPreview, contextoRemetente, origemEnvio, phoneNumberIdEnvio } = corpoReq;
    const envioPortal = !pessoaIdentificador && corpoReq.portal === true;
    if ((!pessoaIdentificador && !telefoneWhatsapp) || !tipo) return json({ ok: false, erro: "parametros_faltando" }, 400);
    // Aviso ao dono vindo do Portal (origemEnvio "aviso_dono") só com credencial de servidor (11/12/2026, varredura: a
    // função está publicada sem JWT e a chave publicável é pública). O resto do site do CRM continua como está até o
    // login passar para o Supabase Auth (decisão do dono pendente).
    if (origemEnvio === "aviso_dono" && !ehChamadaDeServidor(req) && !ehChamadaDoPortal(req)) return json({ ok: false, erro: "nao_autorizado" }, 401);
    if (!pessoaIdentificador && tipo !== "texto" && !envioPortal) return json({ ok: false, erro: "tipo_exige_lead" }, 400);
    // 18/12/2026: além do aviso, o retorno neutro (portal_retorno_atendimento) pode sair na seção Portal fora da janela de 24 h.
    if (envioPortal && tipo === "template" && templateNome !== MODELO_PORTAL && templateNome !== MODELO_RETORNO_ATENDIMENTO) return json({ ok: false, erro: "modelo_nao_permitido", detalhe: { message: "Na seção Portal só os modelos do Portal (aviso e retorno) podem ser enviados." } }, 400);
    if (tipo === "texto" && !texto?.trim()) return json({ ok: false, erro: "texto_vazio" }, 400);
    if (tipo === "template" && !templateNome) return json({ ok: false, erro: "template_nome_faltando" }, 400);
    if (tipo === "imagem" && !imagemUrl?.trim()) return json({ ok: false, erro: "imagem_url_faltando" }, 400);
    if (tipo === "documento" && !documentoUrl?.trim()) return json({ ok: false, erro: "documento_url_faltando" }, 400);
    if (tipo === "audio" && !audioUrl?.trim()) return json({ ok: false, erro: "audio_url_faltando" }, 400);
    // "reacao" — emoji vazio é válido (remove uma reação já enviada, mesmo
    // comportamento do WhatsApp real), só o id da mensagem alvo é obrigatório.
    if (tipo === "reacao" && !mensagemAlvoId?.trim()) return json({ ok: false, erro: "mensagem_alvo_faltando" }, 400);

    // Busca telefone/filial do lead no servidor — não confia no que vier do
    // front. Quando não há pessoaIdentificador (respondendo um número
    // "não identificado", ver whatsapp-webhook), usa o telefone bruto
    // direto, sem filial nenhuma resolvida (cai no número padrão).
    let numeroE164: string | null = null;
    let filial: string | null = null;
    // Cadastro do CRM onde a mensagem do Portal é gravada (só registro; as travas de lead não se aplicam ao Portal,
    // exceto o pedido de não contato no envio de modelo).
    let pessoaRegistro: string | null = null;
    if (pessoaIdentificador) {
        const { data: lead, error: erroLead } = await supabaseAdmin
            .from(NOME_TABELA_LEADS)
            .select('pessoaTelefoneDDD, pessoaTelefoneNumero, pessoaNome, filial, acompanhamento, tags, historico_eventos')
            .eq('pessoaIdentificador', pessoaIdentificador)
            .single();
        if (erroLead || !lead) return json({ ok: false, erro: "lead_nao_encontrado" }, 404);
        const integridade = motivoIntegridadeContato(lead.tags);
        if (integridade) return json({ok:false,erro:'cadastro_em_conferencia',detalhe:{message:integridade}},409);
        // Escola que só responde (Alto da Glória, 04/12/2026): nada por iniciativa nossa (modelo, convite,
        // parabéns). Texto livre só sai com a janela aberta, ou seja, respondendo quem escreveu.
        if (lead.filial && (tipo === 'template' || origemEnvio === 'campanha' || origemEnvio === 'aniversario')) {
            const { data: escola } = await supabaseAdmin.from('filiais').select('somente_responder').eq('nome', lead.filial).maybeSingle();
            if (escola?.somente_responder) return json({ ok: false, erro: 'escola_so_responde', detalhe: { message: `${lead.filial} não recebe mensagens por iniciativa nossa; só respondemos quem escrever.` } }, 409);
        }
        const parabens = origemEnvio === 'aniversario' && tipo === 'template' && templateNome === 'aniversario';
        const envioCampanha = !parabens && (origemEnvio === 'campanha' || tipo === 'template');
        const inscritoUlisses = envioCampanha && lead.acompanhamento?.contato !== 'permitido' ? await temInscricaoUlisses(pessoaIdentificador, lead.historico_eventos) : false;
        const bloqueioContato = motivoBloqueioContato(lead.acompanhamento, envioCampanha, Date.now(), inscritoUlisses) || (temTagNaoContatar(lead.tags)?'Pedido de não contato registrado.':'');
        // Exceção única: a confirmação de saída (texto fixo) para quem pediu para parar nos últimos 10 min.
        let confirmacaoSaida = false;
        if (bloqueioContato && tipo === 'texto' && texto === TEXTO_CONFIRMACAO_NAO_CONTATAR) {
            const desde = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            const { count: recentes } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select('id', { count: 'exact', head: true })
                .eq('pessoaIdentificador', pessoaIdentificador).eq('direcao', 'entrada').gte('criado_em', desde);
            confirmacaoSaida = !!recentes;
        }
        if (bloqueioContato && tipo !== 'reacao' && !confirmacaoSaida) return json({ ok: false, erro: 'preferencia_contato', detalhe: { message: bloqueioContato } }, 409);
        if(corpoReq.rascunhoAgente){
            const motivo=await motivoRascunhoAgente(supabaseAdmin,corpoReq.rascunhoAgente,pessoaIdentificador,lead.filial,lead);
            if(motivo)return json({ok:false,erro:'rascunho_desatualizado',detalhe:{message:motivo}},409);
        }
        numeroE164 = montarNumeroE164(lead.pessoaTelefoneDDD, lead.pessoaTelefoneNumero);
        if (!numeroE164) return json({ ok: false, erro: "lead_sem_telefone" }, 422);
        filial = lead.filial;
    } else if (envioPortal) {
        const chave = chaveTelefone(telefoneWhatsapp);
        const { data: contato } = chave ? await supabaseAdmin.from("portal_contatos").select("chave").eq("chave", chave).maybeSingle() : { data: null };
        if (!contato) return json({ ok: false, erro: "nao_e_aluno_do_portal", detalhe: { message: "Este número não está na lista de alunos do Portal." } }, 403);
        let digitos = (telefoneWhatsapp || "").replace(/\D/g, "");
        if (digitos.length === 10 || digitos.length === 11) digitos = montarNumeroE164(digitos.slice(0, 2), digitos.slice(2)) || "";
        numeroE164 = digitos || null;
        if (!numeroE164) return json({ ok: false, erro: "telefone_invalido" }, 422);
        const { data: ultimaComCadastro } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select('"pessoaIdentificador", filial')
            .eq("chave_telefone", chave).not("pessoaIdentificador", "is", null).order("criado_em", { ascending: false }).limit(1).maybeSingle();
        pessoaRegistro = ultimaComCadastro?.pessoaIdentificador ?? null;
        filial = ultimaComCadastro?.filial ?? null;
        if (tipo === "template") {
            if (pessoaRegistro) {
                const { data: lead } = await supabaseAdmin.from(NOME_TABELA_LEADS).select("tags").eq("pessoaIdentificador", pessoaRegistro).maybeSingle();
                if (lead && temTagNaoContatar(lead.tags)) return json({ ok: false, erro: "preferencia_contato", detalhe: { message: "Pedido de não contato registrado." } }, 409);
            }
        } else if (tipo !== "reacao") {
            // Fora do modelo, só responde quem escreveu nas últimas 24 h (janela da Meta).
            const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
            const { count: recebidas } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select("id", { count: "exact", head: true })
                .eq("chave_telefone", chave).eq("direcao", "entrada").gte("criado_em", desde);
            if (!recebidas) return json({ ok: false, erro: "janela_fechada", detalhe: { message: "Só é possível responder quem escreveu nas últimas 24h." } }, 200);
        }
    } else {
        numeroE164 = (telefoneWhatsapp || "").replace(/\D/g, "") || null;
        if (!numeroE164) return json({ ok: false, erro: "telefone_invalido" }, 422);
        // Número avulso só serve para RESPONDER quem escreveu para nós nas
        // últimas 24h (conversa "não identificada"). Sem esta checagem,
        // qualquer um com a chave pública mandava texto do número da escola
        // para qualquer telefone, por fora das travas de "Não Contatar".
        const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const { count: recebidas } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS)
            .select("id", { count: "exact", head: true })
            .eq("telefone_whatsapp", numeroE164).eq("direcao", "entrada").gte("criado_em", desde);
        if (!recebidas) return json({ ok: false, erro: "janela_fechada", detalhe: { message: "Só é possível responder números que escreveram nas últimas 24h." } }, 403);
    }

    // Número que envia (26/11/2026, WhatsApp oficial das escolas): a conversa é respondida pelo número em que a
    // pessoa escreveu; reação sai pelo número da mensagem reagida; modelo (mensagem nova) sai pelo número da escola
    // quando ela liberou o uso no CRM, senão pelo da filial/agência como antes. Número de escola sem "usar no CRM"
    // não envia nada, nem dos robôs.
    let phoneNumberId: string | null = null;
    if (tipo === "reacao") {
        const { data: alvo } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select("phone_number_id_meta")
            .eq("wa_message_id", mensagemAlvoId).maybeSingle();
        phoneNumberId = alvo?.phone_number_id_meta || null;
    } else if (tipo !== "template") {
        let consulta = supabaseAdmin.from(NOME_TABELA_MENSAGENS).select("phone_number_id_meta")
            .eq("direcao", "entrada").not("phone_number_id_meta", "is", null)
            .order("criado_em", { ascending: false }).limit(1);
        consulta = pessoaIdentificador ? consulta.eq("pessoaIdentificador", pessoaIdentificador)
            : envioPortal ? consulta.eq("chave_telefone", chaveTelefone(numeroE164)) : consulta.eq("telefone_whatsapp", numeroE164);
        const { data: ultima } = await consulta;
        phoneNumberId = ultima?.[0]?.phone_number_id_meta || null;
    }
    if (!phoneNumberId && tipo === "template" && origemEnvio === "campanha" && phoneNumberIdEnvio) {
        if (!(await numeroValidoParaCampanha(String(phoneNumberIdEnvio)))) {
            return json({ ok: false, erro: "numero_campanha_invalido", detalhe: { message: "Número escolhido para a campanha não está liberado." } }, 409);
        }
        phoneNumberId = String(phoneNumberIdEnvio);
    }
    if (!phoneNumberId) phoneNumberId = await numeroParaNovaMensagem(filial);
    const bloqueioNumero = await bloqueioDoNumero(phoneNumberId);
    if (bloqueioNumero) return json({ ok: false, erro: "numero_escola_bloqueado", detalhe: { message: bloqueioNumero } }, 409);
    const tokenEnvio = await tokenDoNumero(phoneNumberId);

    const bodyGraph = tipo === "template"
        ? {
            messaging_product: "whatsapp",
            to: numeroE164,
            type: "template",
            template: {
                name: templateNome,
                // Precisa bater EXATO com o idioma registrado na Meta pra
                // esse template (campo "Selecione o idioma" na criação) —
                // template com idioma errado falha o envio na hora. A
                // maioria é pt_BR, mas alguns foram registrados como
                // en_US por engano e ainda não foram reenviados — ver
                // TEMPLATES_WHATSAPP em js/whatsapp.js.
                language: { code: templateIdioma || "pt_BR" },
                components: [{
                    type: "body",
                    parameters: (templateParams || []).map((p) => ({ type: "text", text: p })),
                }],
            },
        }
        : tipo === "imagem"
        ? {
            // "link" (não upload de mídia) — a própria Meta busca a imagem
            // nessa URL pra montar a mensagem; o destinatário recebe a FOTO
            // de verdade (mensagem de mídia real, não um link de texto pra
            // clicar) — pedido explícito do usuário ("não deve ser
            // compartilhado o link da imagem, e sim a imagem propriamente
            // dita"). Pensado pro "Convite Compartilhável": a pessoa recebe
            // a foto do evento já pronta pra repassar no Status/Stories
            // (o próprio WhatsApp já tem um botão de "compartilhar" nativo
            // em qualquer imagem recebida).
            messaging_product: "whatsapp",
            to: numeroE164,
            type: "image",
            image: caption ? { link: imagemUrl, caption } : { link: imagemUrl },
        }
        : tipo === "documento"
        ? {
            // Mesmo raciocínio do tipo "imagem" — "link", não upload de
            // mídia; a própria Meta busca o arquivo nessa URL. Usado pelo
            // anexo livre do compose bar (enviarComAnexo(), js/whatsapp.js),
            // que sobe o arquivo pro Supabase Storage (bucket
            // `whatsapp-midia`, público) antes de chamar esta function.
            messaging_product: "whatsapp",
            to: numeroE164,
            type: "document",
            document: caption
                ? { link: documentoUrl, filename: nomeArquivo, caption }
                : { link: documentoUrl, filename: nomeArquivo },
        }
        : tipo === "audio"
        ? {
            // Mesmo raciocínio de imagem/documento — "link", a própria
            // Meta busca o arquivo. Usado hoje só por "Encaminhar
            // mensagem" (áudio recebido de um lead, re-hospedado no
            // Storage, encaminhado como áudio de verdade pra outro lead
            // — ver confirmarEncaminharWpp(), js/whatsapp.js).
            messaging_product: "whatsapp",
            to: numeroE164,
            type: "audio",
            audio: { link: audioUrl },
        }
        : tipo === "reacao"
        ? {
            // Pedido do usuário (2026-09-28): reagir com emoji igual o
            // WhatsApp real. `emoji: ""` é o jeito da própria Graph API de
            // REMOVER uma reação já enviada — nunca cria uma mensagem nova
            // no chat, só atualiza a reação da mensagem alvo (ver
            // aplicarReacao() em _shared/reacoes.ts, chamado abaixo).
            messaging_product: "whatsapp",
            to: numeroE164,
            type: "reaction",
            reaction: { message_id: mensagemAlvoId, emoji: emoji || "" },
        }
        : {
            messaging_product: "whatsapp",
            to: numeroE164,
            type: "text",
            text: { body: texto },
        };

    // Responder a uma mensagem específica (pedido do usuário, 2026-09-29)
    // — a Graph API aceita `context.message_id` em QUALQUER tipo de
    // mensagem de saída (não só texto), então basta anexar aqui, depois
    // de `bodyGraph` já montado pro tipo certo.
    if (contextoMessageId) (bodyGraph as any).context = { message_id: contextoMessageId };

    const corpoTexto = tipo === "template" ? (templatePreview || `[Template: ${templateNome}]`)
        : tipo === "imagem" ? (caption || "[Imagem]")
        : tipo === "documento" ? (caption || `[Documento: ${nomeArquivo || "arquivo"}]`)
        : tipo === "audio" ? "[Áudio]"
        : texto;
    // Guarda a URL/nome junto do payload bruto — a resposta da Graph API
    // não devolve isso de volta, e o chat precisa pra RENDERIZAR a
    // imagem/o cartão de documento/o player de áudio de verdade (não só
    // a legenda). Ver htmlMensagemWpp() em js/whatsapp.js.
    const payloadExtra = {
        ...(tipo === "imagem" ? { imagem_url: imagemUrl } : {}),
        ...(tipo === "documento" ? { documento_url: documentoUrl, nome_arquivo: nomeArquivo } : {}),
        ...(tipo === "audio" ? { audio_url: audioUrl } : {}),
        // Guarda os parâmetros originais do template — necessário pra um
        // reenvio automático futuro conseguir reconstruir a MESMA chamada
        // (ver whatsapp-reenviar-falhas) — sem isso, só teríamos o texto
        // já renderizado (corpo_texto), que não dá pra mandar de volta
        // como template de verdade pra Graph API.
        ...(tipo === "template" ? { template_nome: templateNome, template_idioma: templateIdioma || "pt_BR", template_params: templateParams || [] } : {}),
        ...(contextoMessageId ? { contexto_preview: contextoPreview || null, contexto_remetente: contextoRemetente || null } : {}),
    };

    let respGraph: Response;
    let respJson: any;
    try {
        respGraph = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
            method: "POST",
            headers: { Authorization: `Bearer ${tokenEnvio}`, "Content-Type": "application/json" },
            body: JSON.stringify(bodyGraph),
        });
        respJson = await respGraph.json();
    } catch (e) {
        return json({ ok: false, erro: "falha_rede_meta", detalhe: String(e) }, 502);
    }

    if (!respGraph.ok) {
        const codigo = respJson?.error?.code;
        const mensagemErro = String(respJson?.error?.message || "");
        // 131047 é o código real da Meta pra "fora da janela de 24h", mas a
        // Meta já mudou detalhes de erro entre versões — checa o texto também.
        const foraDaJanela = codigo === 131047 || /24 hour/i.test(mensagemErro);

        // Reação nunca vira uma linha própria em mensagens_whatsapp — só
        // atualiza a mensagem alvo (e, se a Meta recusou, nem isso).
        if (tipo !== "reacao") {
            await supabaseAdmin.from(NOME_TABELA_MENSAGENS).insert({
                pessoaIdentificador: pessoaIdentificador ?? pessoaRegistro ?? null,
                telefone_whatsapp: numeroE164,
                filial,
                direcao: "saida",
                tipo,
                corpo_texto: corpoTexto,
                wa_status: "falhou",
                wa_status_erro: respJson?.error ?? { message: "erro desconhecido" },
                phone_number_id_meta: phoneNumberId,
                payload_bruto: { ...respJson, ...payloadExtra },
                atendente_nome: atendenteNome || null,
            });
        }

        return json({ ok: false, erro: foraDaJanela ? "janela_fechada" : "erro_meta", detalhe: respJson?.error }, 200);
    }

    // Alguém da equipe respondeu um aluno do Portal (pela seção Portal ou pela conversa do cadastro): o robô do
    // Portal sai da conversa. Só atualiza conversa que já está na seção (não cria; ver portal-responder).
    if (["texto", "imagem", "documento", "audio"].includes(tipo) && envioDeHumano(atendenteNome, origemEnvio)) {
        // Uma pessoa da equipe assumiu a conversa: o robô da campanha pausa nela até alguém religar.
        const pidHumano = pessoaIdentificador ?? pessoaRegistro ?? null;
        if (pidHumano) {
            await supabaseAdmin.from("leads_inscricoes")
                .update({ robo_pausado_em: new Date().toISOString(), robo_pausado_por: atendenteNome })
                .eq("pessoaIdentificador", pidHumano).is("robo_pausado_em", null)
                .then(() => {}, () => {});
        }
        const chaveDestino = chaveTelefone(numeroE164);
        if (chaveDestino) {
            await supabaseAdmin.from("portal_atendimentos")
                .update({ bot_ligado: false, atendente_nome: atendenteNome, atualizado_em: new Date().toISOString() })
                .eq("chave", chaveDestino).eq("bot_ligado", true)
                .then(() => {}, () => {});
        }
    }

    if (tipo === "reacao") {
        const resultado = await aplicarReacao(supabaseAdmin, NOME_TABELA_MENSAGENS, mensagemAlvoId, "atendente", emoji);
        if (!resultado.ok) return json({ ok: false, erro: resultado.erro }, 200);
        return json({ ok: true });
    }

    const waMessageId = respJson.messages?.[0]?.id;
    await supabaseAdmin.from(NOME_TABELA_MENSAGENS).insert({
        pessoaIdentificador: pessoaIdentificador ?? pessoaRegistro ?? null,
        telefone_whatsapp: numeroE164,
        filial,
        direcao: "saida",
        tipo,
        corpo_texto: corpoTexto,
        wa_message_id: waMessageId,
        wa_status: "enviado",
        phone_number_id_meta: phoneNumberId,
        payload_bruto: { ...respJson, ...payloadExtra },
        atendente_nome: atendenteNome || null,
    });

    // Respostas atravessadas (bug real, 30/10/2026): uma sugestão da IA que
    // ficou pendente continuava válida depois que a equipe já tinha respondido,
    // e o comando "SIM" mandava a resposta velha por cima. Qualquer envio nosso
    // torna as sugestões pendentes deste lead desatualizadas. Quem envia a
    // própria sugestão marca 'enviada' por id em seguida, então não é afetado.
    if (pessoaIdentificador) {
        await supabaseAdmin.from("sugestoes_resposta_wpp").update({ status: "descartada" })
            .eq("pessoaIdentificador", pessoaIdentificador).eq("status", "pendente")
            .then(() => {}, () => {});
        await supabaseAdmin.from("classificacoes_resposta_convite").update({ status: "descartada" })
            .eq("pessoaIdentificador", pessoaIdentificador).eq("status", "pendente")
            .then(() => {}, () => {});
    }

    // "Último contato" (pedido do usuário, 2026-09-30) — carimbado
    // automaticamente aqui, ÚNICO ponto por onde todo envio real de
    // WhatsApp passa (individual, template, convite em massa, aniversário
    // etc.) — evita duplicar essa lógica em cada chamador do frontend.
    // Best-effort: nunca falha o envio (que já aconteceu de verdade) por
    // causa disso.
    if (pessoaIdentificador) {
        const responsavel = origemEnvio === "campanha" || origemEnvio === "aniversario" ? "API" : (atendenteNome || null);
        // "Contato Recente: 7/30 dias" (pedido do usuário, 2026-10-06:
        // "evitamos enviar mensagem de novo") — adicionadas JÁ AQUI, na
        // hora do envio (não espera o cron do dia seguinte rodar) — quem
        // remove essas tags depois que o prazo vence é só o cron diário
        // `sincronizar_tags_contato_recente()` (migracao_tags_contato_recente.sql,
        // já que nenhum EVENTO dispara a remoção, só o tempo passando).
        // Mutuamente exclusivas (pedido do usuário, 2026-10-06): um envio
        // agora sempre cai dentro de "7 dias" — a de "30 dias", se
        // existia, vira redundante e é removida. Alteração atômica no banco.
        await alterarTags(pessoaIdentificador, {
            remover: ["Contato Recente: 7 dias", "Contato Recente: 30 dias"],
            adicionar: ["Contato Recente: 7 dias"],
        });

        await supabaseAdmin.from(NOME_TABELA_LEADS)
            .update({
                ultimo_contato_em: new Date().toISOString(),
                // Pedido do usuário (2026-10-01) — ver comentário no tipo
                // `origemEnvio` acima. Só atualiza quando há um valor real
                // pra gravar (nunca apaga um responsável já existente só
                // porque este envio específico não trouxe atendenteNome).
                ...(responsavel ? { wpp_atendente_responsavel: responsavel } : {}),
            })
            .eq("pessoaIdentificador", pessoaIdentificador)
            .then(() => {}, () => {});
    }

    return json({ ok: true, wa_message_id: waMessageId });
});
