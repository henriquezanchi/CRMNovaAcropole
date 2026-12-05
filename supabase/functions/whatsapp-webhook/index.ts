// Edge Function: endpoint público chamado pela Meta.
// GET  = handshake de verificação do webhook.
// POST = mensagens recebidas + atualizações de status de mensagens enviadas.
//
// PRECISA ser deployada com verificação de JWT desligada (ver supabase/config.toml
// e `supabase functions deploy whatsapp-webhook --no-verify-jwt`) — a Meta não
// manda Authorization: Bearer, só X-Hub-Signature-256, que é validado abaixo.
import { supabaseAdmin, NOME_TABELA_LEADS, NOME_TABELA_MENSAGENS } from "../_shared/supabaseAdmin.ts";
import { alterarTags } from "../_shared/tags.ts";
import { candidatosNumeroBR, numeroBateComAdmin, separarFromMeta } from "../_shared/telefone.ts";
import { aplicarReacao } from "../_shared/reacoes.ts";
import { baixarEArmazenarMidiaRecebida } from "../_shared/midia.ts";
import { tratarComandoAdmin } from "../_shared/comandoAdmin.ts";
import { TEXTO_CONFIRMACAO_NAO_CONTATAR } from "../_shared/preferencia-contato.ts";
import { esquecerCacheNumeros, numeroEscolaPorId, type NumeroEscola } from "../_shared/whatsapp-numeros.ts";
import { chaveTelefone, contatoDoPortal } from "../_shared/portal.ts";

// Segredos dos apps que podem assinar o webhook: o da agência e, se for outro, o do cadastro incorporado
// (contas das escolas inscritas com override_callback_uri).
const APP_SECRETS = [...new Set([Deno.env.get("WHATSAPP_APP_SECRET"), Deno.env.get("WHATSAPP_ES_APP_SECRET")].filter(Boolean))] as string[];
const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN")!;
const WHATSAPP_NUMERO_ADMIN = Deno.env.get("WHATSAPP_NUMERO_ADMIN") ?? "";

async function validarAssinatura(rawBody: string, header: string | null): Promise<boolean> {
    for (const segredo of APP_SECRETS) if (await assinaturaBate(rawBody, header, segredo)) return true;
    return false;
}

async function assinaturaBate(rawBody: string, header: string | null, segredo: string): Promise<boolean> {
    if (!header?.startsWith("sha256=")) return false;
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(segredo),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const assinatura = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
    const hex = [...new Uint8Array(assinatura)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const recebido = header.slice(7);
    if (hex.length !== recebido.length) return false;
    // comparação em tempo constante — evita timing attack na validação da assinatura
    let diferenca = 0;
    for (let i = 0; i < hex.length; i++) diferenca |= hex.charCodeAt(i) ^ recebido.charCodeAt(i);
    return diferenca === 0;
}

function mapearTipoMeta(tipo: string): string {
    const tiposConhecidos = ["texto", "imagem", "audio", "documento", "video", "sticker", "localizacao", "botao"];
    const mapa: Record<string, string> = {
        text: "texto", image: "imagem", audio: "audio", document: "documento",
        video: "video", sticker: "sticker", location: "localizacao", button: "botao",
    };
    const mapeado = mapa[tipo];
    return mapeado && tiposConhecidos.includes(mapeado) ? mapeado : "outro";
}

// Pedido explícito de não ser contatado (2026-10-29, aprovado pelo usuário):
// vale para qualquer lead, inclusive aluno ativo — cuja conversa a IA não lê
// mais. Só frases inequívocas, sem IA; a etiqueta "Não Contatar" bloqueia
// convites, campanhas e parabéns. Nunca é removida automaticamente.
const PEDIDO_NAO_CONTATAR = [
    /n[ãa]o\s+(me\s+)?(mande|envie|mandem|enviem)\s+mais/i,
    /pa(re|rem)\s+de\s+(me\s+)?(mandar|enviar)/i,
    /(me\s+)?(tire|tirem|remova|removam|exclua|excluam)\s+(o\s+)?(meu\s+)?(n[uú]mero|contato|nome)?\s*(d[ae]\s+)?(sua\s+|da\s+)?lista/i,
    /(remover|excluir|tirar)\s+(o\s+)?meu\s+(n[uú]mero|contato|telefone)/i,
    /n[ãa]o\s+quero\s+(mais\s+)?receber\s+(mais\s+)?(mensage|contato|convite)/i,
    /n[ãa]o\s+(me\s+)?(contatem|contate|liguem)\s+mais/i,
    // Palavra sozinha ou botão "Parar mensagens" dos modelos de convite (09/11/2026).
    /^\s*(pare|parar|sair|stop|cancelar|descadastrar|parar mensagens|parar promo[çc][õo]es)\s*[.!]*\s*$/i,
];
async function registrarPedidoNaoContatar(pessoa: string, texto: string, confirmar = false) {
    if (!texto || !PEDIDO_NAO_CONTATAR.some((re) => re.test(texto))) return;
    try {
        const { data: lead } = await supabaseAdmin.from(NOME_TABELA_LEADS).select("tags, filial").eq("pessoaIdentificador", pessoa).maybeSingle();
        if (!lead) return;
        let tags: string[] = [];
        try { const p = typeof lead.tags === "string" ? JSON.parse(lead.tags) : lead.tags; tags = Array.isArray(p) ? p : []; } catch { tags = []; }
        if (tags.includes("Não Contatar")) return;
        await alterarTags(pessoa, { adicionar: ["Não Contatar"] });
        await supabaseAdmin.from("log_atividade").insert({
            filial: lead.filial || "GLOBAL", acao: "pedido_nao_contatar_detectado", autor: "Recebimento do WhatsApp",
            pessoa_ids: [pessoa], detalhes: { trecho: texto.slice(0, 200) },
        });
        // Agradece e confirma uma única vez (só quando a pessoa escreveu ou tocou no botão;
        // nunca no aviso 131050, em que ela parou o marketing pelo próprio WhatsApp).
        if (confirmar) {
            const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`, {
                method: "POST",
                headers: { Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json" },
                body: JSON.stringify({ pessoaIdentificador: pessoa, tipo: "texto", texto: TEXTO_CONFIRMACAO_NAO_CONTATAR, atendenteNome: "Confirmação automática" }),
            }).then((x) => x.json()).catch((e) => ({ ok: false, erro: String(e) }));
            if (!r?.ok) console.warn("Confirmação de saída não enviada:", JSON.stringify(r).slice(0, 300));
        }
    } catch (e) { console.warn("Falha ao registrar pedido de não contato:", (e as Error).message); }
}

// Engano no "Parar mensagens" (16/11/2026, caso real: "cliquei errado, desculpe"). Se a pessoa
// escreve que tocou sem querer até 24 h depois de a etiqueta ter sido posta AUTOMATICAMENTE por
// um pedido dela, a etiqueta sai. Etiqueta posta à mão pela equipe ou há mais tempo nunca sai sozinha.
const ENGANO_NAO_CONTATAR = [
    /(cliquei|apertei|toquei|marquei|clickei|selecionei)\s+(errado|sem\s+querer|por\s+engano|no\s+bot[aã]o\s+errado)/i,
    /(foi|era)\s+(sem\s+querer|engano|por\s+engano)/i,
    /^\s*(desculp[ae]s?,?\s*)?(foi\s+)?sem\s+querer/i,
    /n[ãa]o\s+(era|quis|queria)\s+(pra\s+|para\s+)?(parar|sair|clicar|apertar)/i,
    /pode\s+(continuar|mandar|me\s+mandar)\b.{0,25}mensage/i,
];
async function desfazerNaoContatarPorEngano(pessoa: string, texto: string) {
    if (!texto || !ENGANO_NAO_CONTATAR.some((re) => re.test(texto))) return;
    try {
        const { data: lead } = await supabaseAdmin.from(NOME_TABELA_LEADS).select("tags, filial").eq("pessoaIdentificador", pessoa).maybeSingle();
        if (!lead || !String(JSON.stringify(lead.tags || "")).includes("Não Contatar")) return;
        const { data: pedido } = await supabaseAdmin.from("log_atividade").select("id")
            .eq("acao", "pedido_nao_contatar_detectado").contains("pessoa_ids", [pessoa])
            .gte("criado_em", new Date(Date.now() - 24 * 3600_000).toISOString()).limit(1).maybeSingle();
        if (!pedido) return;
        await alterarTags(pessoa, { remover: ["Não Contatar"] });
        await supabaseAdmin.from("log_atividade").insert({
            filial: lead.filial || "GLOBAL", acao: "pedido_nao_contatar_desfeito", autor: "Recebimento do WhatsApp",
            pessoa_ids: [pessoa], detalhes: { trecho: texto.slice(0, 200), motivo: "a pessoa disse que tocou por engano" },
        });
    } catch (e) { console.warn("Falha ao desfazer Não Contatar:", (e as Error).message); }
}

function extrairTexto(msg: any): string {
    if (msg.type === "text") return msg.text?.body ?? "";
    if (msg.type === "button") return msg.button?.text ?? "[Botão]";
    if (msg.type === "interactive") return msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || "[Resposta interativa]";
    // Contato compartilhado (vCard) — pedido do usuário (2026-09-29):
    // "recebemos contatos pelo whatsapp, que não conseguimos ler" — antes
    // só gravava o texto genérico "[Mensagem tipo contacts]", mesmo o
    // payload da Meta já trazendo nome + telefone de verdade (guardado em
    // `msg.contacts`, e já preservado por completo em `payload_bruto`
    // desde sempre — só a coluna `corpo_texto`, que é o que aparece no
    // balão, nunca lia esses campos). Sem migração nova: continua
    // gravado com `tipo='outro'` (mensagens_whatsapp.tipo não tem
    // 'contato' no check constraint), só o TEXTO agora é legível.
    // Localização compartilhada — pedido do usuário (2026-09-29,
    // "implemente tudo que for possível"): a Meta manda lat/long direto
    // no payload (sem `id` de mídia pra baixar, diferente de imagem/
    // áudio/vídeo/figurinha) — já preservado por completo em
    // `payload_bruto` (spread de `msg`); só o TEXTO nunca lia isso.
    if (msg.type === "location" && msg.location) {
        const { latitude, longitude, name, address } = msg.location;
        const linkMaps = `https://www.google.com/maps?q=${latitude},${longitude}`;
        const rotulo = [name, address].filter(Boolean).join(" — ");
        return `📍 ${rotulo ? rotulo + " — " : ""}${linkMaps}`;
    }
    if (msg.type === "contacts" && Array.isArray(msg.contacts) && msg.contacts.length > 0) {
        return msg.contacts.map((c: any) => {
            const nome = c.name?.formatted_name || c.name?.first_name || "Contato sem nome";
            const telefones = (c.phones || []).map((p: any) => p.phone || p.wa_id).filter(Boolean).join(", ");
            return `📇 Contato compartilhado: ${nome}${telefones ? ` — ${telefones}` : ""}`;
        }).join("\n");
    }
    const rotulos: Record<string, string> = {
        image: "[Imagem recebida]", audio: "[Áudio recebido]", document: "[Documento recebido]",
        video: "[Vídeo recebido]", sticker: "[Figurinha recebida]", location: "[Localização recebida]",
    };
    return rotulos[msg.type] || `[Mensagem tipo ${msg.type}]`;
}

// Pedido do usuário (2026-09-29): "não consigo ouvir áudio pelo crm e
// preciso disso" — antes, `extrairTexto()` só gravava o texto literal
// "[Áudio recebido]", sem baixar a mídia de verdade em lugar nenhum.
// `baixarEArmazenarMidiaRecebida()` (_shared/midia.ts, compartilhada com
// whatsapp-backfill-midia) baixa da Graph API e re-hospeda no bucket
// público `whatsapp-midia` — best-effort: se falhar em qualquer etapa
// (token, rede, upload), devolve `null` e a mensagem ainda é gravada
// normalmente, só sem a mídia (cai no texto placeholder de
// extrairTexto()), nunca trava o webhook.

// Recalcula ultimo_contato_em/"Contato Recente: X" de UM lead a partir
// do zero — usado quando um status assíncrono vira 'falhou' DEPOIS de já
// termos carimbado otimisticamente no envio (ver bullet "Bug real" acima
// do chamador). Fonte de verdade: a mensagem de SAÍDA mais recente que
// NÃO falhou (pode não existir nenhuma — nesse caso os dois ficam
// vazios/ausentes, exatamente como deveria ser pra quem nunca teve
// contato de verdade confirmado).
async function recomputarContatoRecente(pessoaIdentificador: string) {
    const { data: ultimaOk } = await supabaseAdmin
        .from(NOME_TABELA_MENSAGENS)
        .select("criado_em")
        .eq("pessoaIdentificador", pessoaIdentificador)
        .eq("direcao", "saida")
        .in("wa_status", ["enviado", "entregue", "lido"])
        .order("criado_em", { ascending: false })
        .limit(1)
        .maybeSingle();

    const novoUltimoContato = ultimaOk?.criado_em ?? null;
    const adicionar: string[] = [];
    if (novoUltimoContato) {
        const horas = (Date.now() - new Date(novoUltimoContato).getTime()) / 36e5;
        if (horas <= 24 * 7) adicionar.push("Contato Recente: 7 dias");
        else if (horas <= 24 * 30) adicionar.push("Contato Recente: 30 dias");
    }
    await alterarTags(pessoaIdentificador, {
        remover: ["Contato Recente: 7 dias", "Contato Recente: 30 dias"],
        adicionar,
    });

    await supabaseAdmin.from(NOME_TABELA_LEADS)
        .update({ ultimo_contato_em: novoUltimoContato })
        .eq("pessoaIdentificador", pessoaIdentificador);
}

function mapearStatusMeta(status: string): string {
    if (status === "sent") return "enviado";
    if (status === "delivered") return "entregue";
    if (status === "read") return "lido";
    if (status === "failed") return "falhou";
    return "enviado";
}

// Bug real relatado pelo usuário (2026-09-28): "testei responder à
// mensagem que recebi do API pelo meu número pessoal, e caiu num lugar
// chamado 'não identificado'" — e "continua jogando as respostas em
// não identificados" numa 2ª rodada, com um caso real (IANNY GRASIELLY
// SILVA, lead 900000012, telefone 62 981255060, respondendo "já sou
// membro há 3 anos e meio"). A causa raiz de verdade, achada consultando
// o banco direto: esta função buscava TODOS os leads com o mesmo DDD
// (sem `.in()`/filtro por número na query) e filtrava os candidatos em
// JAVASCRIPT depois — mas o PostgREST corta em 1000 linhas por padrão
// (mesmo limite silencioso já documentado em vários outros lugares do
// projeto, ver "Aniversariantes"/"Ativos-Inativos" no CLAUDE.md), e só o
// DDD 62 tem quase 13 MIL leads. Sem `.order()`/paginação, a linha certa
// simplesmente podia nunca chegar a ser buscada — o lead da Ianny nunca
// aparecia nos 1000 primeiros devolvidos. Corrigido empurrando o filtro
// por NÚMERO pra dentro da própria query (`.in('pessoaTelefoneNumero',
// candidatos)`) — like isso, o Postgres já devolve só as poucas linhas
// que interessam, nunca esbarra no limite de 1000. A exclusão de leads
// na LIXEIRA (`lixeira_em`, achada numa investigação anterior) continua
// valendo, e nunca flexibiliza a escolha entre 2+ leads ATIVOS ambíguos
// (isso continua exigindo vínculo manual, de propósito).
async function buscarLeadsPorTelefone(ddd: string, candidatos: string[]) {
    if (!ddd || candidatos.length === 0) return [];
    const { data } = await supabaseAdmin
        .from(NOME_TABELA_LEADS)
        .select('pessoaIdentificador, filial, pessoaNome, pessoaTelefoneNumero')
        .eq('pessoaTelefoneDDD', ddd)
        .in('pessoaTelefoneNumero', candidatos)
        .is('lixeira_em', null);
    if (!data) return [];
    const candidatosSet = new Set(candidatos);
    return data.filter((l: any) => candidatosSet.has(String(l.pessoaTelefoneNumero || "").replace(/\D/g, "")));
}

// Bug real relatado pelo usuário (2026-09-29): "várias respostas continuam
// caindo no não identificados" — investigado contra dado real de produção,
// TODOS os casos encontrados eram o MESMO padrão: telefone duplicado entre
// 2+ filiais (mesma pessoa cadastrada 2x, ex: "GIORGIA TOMITÃO MÁRIO" em
// Jardim América E Goiânia II) — `buscarLeadsPorTelefone()` corretamente
// se recusa a escolher entre 2+ leads ATIVOS ambíguos (nunca arrisca
// atribuir a pessoa errada), então a resposta ficava presa sem
// pessoaIdentificador nenhum, mesmo sendo resolvível na prática.
//
// Sinal seguro pra desambiguar, achado consultando o histórico real: toda
// mensagem de SAÍDA (`whatsapp-send`) já sabe EXATAMENTE qual
// pessoaIdentificador estava mandando pra (nunca é ambígua — a chamada
// vem com o id certo desde o CRM), então "qual dos candidatos JÁ recebeu
// alguma mensagem nossa antes" é um sinal confiável de "é esse aqui que
// estamos contatando de verdade", nunca um chute. Testado contra os 4
// casos reais que geraram este bug (Kelly Susan, Nayana, Lorena, Giorgia):
// os 4 resolveriam corretamente com este critério (só 1 candidato de cada
// par/trio tinha histórico de mensagem). Só resolve quando EXATAMENTE 1
// candidato tem histórico — 2+ com histórico, ou nenhum, continua
// ambíguo (mesma cautela de sempre, nunca decide no chute).
async function resolverAmbiguidadePorHistorico(matches: any[]): Promise<any | null> {
    if (matches.length < 2) return null;
    const ids = matches.map((m: any) => String(m.pessoaIdentificador));
    const { data } = await supabaseAdmin
        .from(NOME_TABELA_MENSAGENS)
        .select('pessoaIdentificador')
        .in('pessoaIdentificador', ids)
        .limit(500);
    if (!data || data.length === 0) return null;
    const comHistorico = new Set(data.map((r: any) => String(r.pessoaIdentificador)));
    if (comHistorico.size !== 1) return null;
    const idResolvido = [...comHistorico][0];
    return matches.find((m: any) => String(m.pessoaIdentificador) === idResolvido) ?? null;
}

// Pedido do usuário (2026-10-06): "se nós iniciamos a conversa com o
// lead, não pode ficar como não identificado, mesmo que tenha
// duplicidade de telefone. Nesse caso, admite-se o lead que está ativo
// na conversa". Sinal AINDA mais forte que `resolverAmbiguidadePorHistorico()`
// acima (que só resolve quando EXATAMENTE 1 dos candidatos tem QUALQUER
// histórico, em QUALQUER número — falha se os 2 leads ambíguos já
// trocaram mensagem alguma vez, cada um no seu próprio momento): aqui
// olha especificamente quem foi o ÚLTIMO envio NOSSO (`direcao='saida'`)
// pra ESTE TELEFONE EXATO — é literalmente "pra quem nós mandamos
// mensagem nesse número por último", a definição de "quem está ativo
// nesta conversa agora". Cobre tanto ambiguidade (2+ leads com o mesmo
// telefone) quanto o caso de 0 candidatos em `leads_inscricoes` (ex: o
// SDR mandou pra um número com pequena variação do que está cadastrado)
// — nos dois casos, se JÁ conversamos com alguém por este número, é
// essa pessoa quem está respondendo agora, nunca um chute.
async function resolverPorUltimoEnvioNosso(ddd: string, candidatos: string[]): Promise<any | null> {
    // Bug real achado testando esta correção (2026-10-06): o que a Meta
    // manda de volta como `msg.from` numa mensagem RECEBIDA nem sempre
    // tem o mesmo formato (com/sem 9º dígito) do que `whatsapp-send`
    // gravou quando NÓS mandamos — ex: recebido "556281380210" (sem 9),
    // enviado "5562981380210" (com 9). Um match por string EXATA nunca
    // bateria. Por isso busca as 2 variantes completas (DDI+DDD+local,
    // com e sem o 9), igual `buscarLeadsPorTelefone()` já faz pro lado
    // de `leads_inscricoes`.
    const variantesCompletas = candidatos.map((v) => `55${ddd}${v}`);
    const { data } = await supabaseAdmin
        .from(NOME_TABELA_MENSAGENS)
        .select('pessoaIdentificador, filial')
        .in('telefone_whatsapp', variantesCompletas)
        .eq('direcao', 'saida')
        .not('pessoaIdentificador', 'is', null)
        .order('criado_em', { ascending: false })
        .limit(1)
        .maybeSingle();
    return data?.pessoaIdentificador ? data : null;
}

// REMOVIDO (2026-10-01, pedido do usuário): a fila automática por
// "menor carga" escolhia entre QUALQUER usuário com módulo tab-whatsapp
// ativo em `usuarios_crm` — inclusive quem nunca logou no CRM nem uma
// vez (bug real relatado: "a Ediliene está como responsável por algumas
// conversas, mas nem no CRM ela entrou ainda"). Substituído por um
// modelo bem mais simples e correto: `wpp_atendente_responsavel` agora
// reflete ATIVIDADE REAL — atualizado direto em `whatsapp-send` toda vez
// que alguém manda uma mensagem de verdade pra esse lead (o nome de quem
// está logado, ou "API" pra disparo em massa) — nunca mais atribuído
// "no escuro" pela chegada de uma mensagem recebida. Ver whatsapp-send/
// index.ts, parâmetro `origemEnvio`.

// Seg-sex 8h-18h, sábado 8h-12h (Brasília) — mesma regra de campanha-responder.
function horarioComercialAgora(): boolean {
    const partes = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", weekday: "short", hour: "numeric", hour12: false }).formatToParts(new Date());
    const dia = partes.find((p) => p.type === "weekday")?.value;
    const hora = Number(partes.find((p) => p.type === "hour")?.value) % 24;
    if (dia === "Sun") return false;
    if (dia === "Sat") return hora >= 8 && hora < 12;
    return hora >= 8 && hora < 18;
}

/*
 * ATENDIMENTO DO PORTAL DO ALUNO (29/11/2026). Mensagem de um aluno do Portal (telefone em portal_contatos) entra na
 * seção "Portal" do CRM (portal_atendimentos) e é respondida pelo robô do Portal (portal-responder), nunca pelo robô
 * das campanhas. O disparo sai pelo pg_net (assíncrono) como o das campanhas; o cron a cada minuto é a rede de segurança.
 */
// Pedido de não receber mais mensagens do Portal (30/11/2026, pedido do dono): as frases inequívocas de sempre
// (PEDIDO_NAO_CONTATAR) e mais "não quero receber" sozinho. Vai para portal_nao_contatar (pulado em todo disparo do
// aviso de pagamento) e recebe a confirmação de saída uma vez; o robô do Portal não responde essa mensagem.
const PEDIDO_NAO_CONTATAR_PORTAL = [
    ...PEDIDO_NAO_CONTATAR,
    /^\s*n[ãa]o\s+quero\s+(mais\s+)?receber(\s+mais)?\s*[.!]*\s*$/i,
    /^\s*n[ãa]o\s+(me\s+)?(mande|envie)\s+mais(\s+nada)?\s*[.!]*\s*$/i,
];

async function tratarMensagemDoPortal(numero: string, waMessageId: string, texto = "", confirmadoPeloCadastro = false): Promise<boolean> {
    const chave = chaveTelefone(numero);
    const contato = await contatoDoPortal(chave);
    if (!contato || !chave) return false;
    // Resposta a parabéns/campanha de quem é aluno do Portal fica com o robô da campanha (01/12/2026, caso Maria).
    const { data: daCampanha } = await supabaseAdmin.rpc("portal_conversa_eh_campanha", { p_chave: chave });
    if (daCampanha === true) return false;
    await supabaseAdmin.from("portal_atendimentos").upsert({ chave, telefone: numero }, { onConflict: "chave", ignoreDuplicates: true });
    const { data: m } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select("id").eq("wa_message_id", waMessageId).maybeSingle();
    if (texto && PEDIDO_NAO_CONTATAR_PORTAL.some((re) => re.test(texto))) {
        const { data: ja } = await supabaseAdmin.from("portal_nao_contatar").select("chave").eq("chave", chave).maybeSingle();
        await supabaseAdmin.from("portal_nao_contatar").upsert({ chave, telefone: numero, trecho: texto.slice(0, 200) }, { onConflict: "chave", ignoreDuplicates: true });
        // Reserva a mensagem para o robô do Portal não responder por cima.
        if (m) await supabaseAdmin.from("portal_respostas_bot").insert({ mensagem_id: m.id, chave, status: "respondido", acao: "nao_contatar", respondido_em: new Date().toISOString() }).then(() => {}, () => {});
        await supabaseAdmin.from("log_atividade").insert({
            filial: "GLOBAL", acao: "portal_pedido_nao_contatar", autor: "Recebimento do WhatsApp", pessoa_ids: [], detalhes: { chave, trecho: texto.slice(0, 200) },
        }).then(() => {}, () => {});
        if (!ja && !confirmadoPeloCadastro) {
            await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`, {
                method: "POST",
                headers: { Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json" },
                body: JSON.stringify({ telefoneWhatsapp: numero, portal: true, tipo: "texto", texto: TEXTO_CONFIRMACAO_NAO_CONTATAR, atendenteNome: "Confirmação automática" }),
            }).then((x) => x.body?.cancel()).catch((e) => console.warn("Confirmação de saída do Portal não enviada:", e));
        }
        return true;
    }
    // Engano em até 24 h ("cliquei errado", "pode continuar mandando"): sai da lista.
    if (texto && ENGANO_NAO_CONTATAR.some((re) => re.test(texto))) {
        await supabaseAdmin.from("portal_nao_contatar").delete().eq("chave", chave)
            .gte("criado_em", new Date(Date.now() - 24 * 3600_000).toISOString()).then(() => {}, () => {});
    }
    if (m) await supabaseAdmin.rpc("executar_portal_responder", { p_corpo: { chave, mensagem_id: m.id } });
    return true;
}

async function acionarRespostaCampanha(pessoa: string, waMessageId: string) {
    if (!horarioComercialAgora()) return;
    const { data: naCampanha } = await supabaseAdmin.from("campanha_fila").select("id, campanhas_whatsapp!inner(ativa)")
        .eq("pessoaIdentificador", pessoa).eq("status", "enviado").eq("campanhas_whatsapp.ativa", true).limit(1);
    if (!naCampanha?.length) return;
    const { data: m } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select("id").eq("wa_message_id", waMessageId).maybeSingle();
    if (!m) return;
    await supabaseAdmin.rpc("executar_campanha_responder", { p_corpo: { pessoa, mensagem_id: m.id } });
}

/* WHATSAPP OFICIAL DAS ESCOLAS (coexistência com o app WhatsApp Business, 26/11/2026) */

/** Lead de um número, dando preferência a quem é da escola dona do número. Mesmos passos do recebimento normal. */
async function casarLeadDoNumero(numeroCliente: string, escola: NumeroEscola | null) {
    const { ddd, numero } = separarFromMeta(numeroCliente);
    const candidatos = candidatosNumeroBR(numero);
    const matches = await buscarLeadsPorTelefone(ddd, candidatos);
    let match = matches.length === 1 ? matches[0] : null;
    if (!match && escola && !escola.extra) {
        const daEscola = matches.filter((m: any) => m.filial === escola.filial);
        if (daEscola.length === 1) match = daEscola[0];
    }
    if (!match) match = await resolverPorUltimoEnvioNosso(ddd, candidatos);
    if (!match && matches.length > 1) match = await resolverAmbiguidadePorHistorico(matches);
    return { match, matches };
}

/** Mídia de uma mensagem da escola (eco), baixada com o token da escola. */
async function midiaDaMensagem(msg: any, escola: NumeroEscola | null): Promise<Record<string, unknown>> {
    const token = escola?.token || undefined;
    const tipo = mapearTipoMeta(msg.type);
    const id = msg[msg.type]?.id;
    if (!id) return {};
    const m = ["audio", "imagem", "documento", "video", "sticker"].includes(tipo)
        ? await baixarEArmazenarMidiaRecebida(supabaseAdmin, id, token) : null;
    if (!m) return {};
    if (tipo === "audio") return { audio_url: m.url, audio_mime: m.mimeType };
    if (tipo === "imagem") return { imagem_url: m.url };
    if (tipo === "documento") return { documento_url: m.url, nome_arquivo: msg.document?.filename || "documento" };
    if (tipo === "video") return { video_url: m.url, video_mime: m.mimeType };
    return { sticker_url: m.url };
}

/**
 * Grava uma mensagem que não passou pelo recebimento normal: enviada pela equipe no celular/WhatsApp Web da escola
 * (eco) ou trazida do histórico do app. Não aciona robôs nem a detecção de "não contatar" (é passado ou é a própria
 * escola falando). Duplicadas são ignoradas pelo id da Meta.
 */
async function gravarMensagemDaEscola(msg: any, direcao: "entrada" | "saida", numeroCliente: string, escola: NumeroEscola | null,
    phoneNumberId: string | undefined, origem: "eco_app" | "historico_app", baixarMidia: boolean, statusHistorico?: string) {
    if (!msg?.id || !numeroCliente) return;
    const { match } = await casarLeadDoNumero(numeroCliente, escola);
    const midia = baixarMidia ? await midiaDaMensagem(msg, escola) : {};
    const statusMeta: Record<string, string> = { read: "lido", played: "lido", delivered: "entregue", sent: "enviado", error: "falhou", pending: "enviando" };
    const { error } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).upsert({
        pessoaIdentificador: match?.pessoaIdentificador ?? null,
        telefone_whatsapp: numeroCliente,
        filial: match?.filial ?? (escola?.extra ? null : escola?.filial) ?? null,
        direcao,
        tipo: mapearTipoMeta(msg.type),
        corpo_texto: extrairTexto(msg),
        wa_message_id: msg.id,
        wa_status: direcao === "entrada" ? "entregue" : (statusMeta[statusHistorico || ""] || "enviado"),
        phone_number_id_meta: phoneNumberId ?? escola?.phoneNumberId ?? null,
        atendente_nome: direcao === "saida" ? `WhatsApp da escola${origem === "historico_app" ? " (histórico)" : ""}` : null,
        payload_bruto: { ...msg, ...midia, origem },
        criado_em: msg.timestamp ? new Date(Number(msg.timestamp) * 1000).toISOString() : new Date().toISOString(),
    }, { onConflict: "wa_message_id", ignoreDuplicates: true });
    if (error) console.error(`Erro ao gravar mensagem (${origem}):`, error);
}

/** Mensagens que a equipe mandou pelo app ou pelo WhatsApp Web da escola. */
async function tratarEcos(value: any, escola: NumeroEscola | null, phoneNumberId: string | undefined) {
    for (const eco of value.message_echoes ?? []) {
        await gravarMensagemDaEscola(eco, "saida", String(eco.to || ""), escola, phoneNumberId, "eco_app", true);
    }
}

/** Histórico de até 6 meses do app, pedido na conexão. Chega em partes; mídia antiga não é baixada (volume). */
async function tratarHistorico(value: any, escola: NumeroEscola | null, phoneNumberId: string | undefined) {
    for (const bloco of value.history ?? []) {
        if (bloco.errors?.length) {
            await supabaseAdmin.from("whatsapp_conexoes").update({
                ultimo_erro: "Histórico: " + bloco.errors.map((e: any) => e.message || e.title || e.code).join(", "),
                atualizado_em: new Date().toISOString(),
            }).eq("phone_number_id", phoneNumberId);
            continue;
        }
        for (const conversa of bloco.threads ?? []) {
            const cliente = String(conversa.id || conversa.context?.wa_id || "");
            for (const msg of conversa.messages ?? []) {
                const direcao = String(msg.from || "") === cliente ? "entrada" : "saida";
                await gravarMensagemDaEscola(msg, direcao, cliente, escola, phoneNumberId, "historico_app", false, msg.history_context?.status);
            }
        }
        const progresso = Number(bloco.metadata?.progress);
        if (Number.isFinite(progresso)) {
            await supabaseAdmin.from("whatsapp_conexoes").update({ historico_progresso: progresso, atualizado_em: new Date().toISOString() })
                .eq("phone_number_id", phoneNumberId);
        }
    }
}

/** A escola desconectou o número da plataforma (no app ou por inatividade): o CRM para de usar o número. */
async function tratarAtualizacaoConta(entryId: string, value: any) {
    const evento = String(value.event || "");
    if (["PARTNER_REMOVED", "ACCOUNT_OFFBOARDED"].includes(evento)) {
        const motivo = value.disconnection_info?.reason ? ` (${value.disconnection_info.reason})` : "";
        await supabaseAdmin.from("whatsapp_conexoes").update({
            estado: "desconectado", usar_no_crm: false, desconectado_em: new Date().toISOString(),
            ultimo_erro: `A Meta avisou: ${evento}${motivo}`, atualizado_em: new Date().toISOString(),
        }).eq("waba_id", entryId);
        esquecerCacheNumeros();
    } else if (evento === "ACCOUNT_RECONNECTED") {
        await supabaseAdmin.from("whatsapp_conexoes").update({ estado: "conectado", ultimo_erro: null, atualizado_em: new Date().toISOString() })
            .eq("waba_id", entryId).not("token_cifrado", "is", null);
        esquecerCacheNumeros();
    }
}

Deno.serve(async (req) => {
    const url = new URL(req.url);

    if (req.method === "GET") {
        const modo = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge");
        if (modo === "subscribe" && token === VERIFY_TOKEN && challenge) {
            return new Response(challenge, { status: 200 });
        }
        return new Response("Forbidden", { status: 403 });
    }

    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    const raw = await req.text();
    const assinaturaOk = await validarAssinatura(raw, req.headers.get("x-hub-signature-256"));
    if (!assinaturaOk) return new Response("Invalid signature", { status: 401 });

    let payload: any;
    try {
        payload = JSON.parse(raw);
    } catch {
        return new Response("Invalid JSON", { status: 400 });
    }

    for (const entry of payload.entry ?? []) {
        for (const change of entry.changes ?? []) {
            const value = change.value ?? {};
            const phoneNumberId: string | undefined = value.metadata?.phone_number_id;
            // Número de uma escola conectada (null = número da agência, como sempre foi).
            const escola = await numeroEscolaPorId(phoneNumberId);
            // Robôs só respondem pelo número da escola depois de ela liberar o uso no CRM.
            const robosPodem = !escola || escola.usarNoCrm;

            if (change.field === "smb_message_echoes") { await tratarEcos(value, escola, phoneNumberId); continue; }
            if (change.field === "history") { await tratarHistorico(value, escola, phoneNumberId); continue; }
            if (change.field === "smb_app_state_sync") continue; // contatos do app: o CRM já tem os seus
            if (change.field === "account_update") { await tratarAtualizacaoConta(String(entry.id || ""), value); continue; }

            for (const msg of value.messages ?? []) {
                // Reação com emoji a uma mensagem já existente (pedido do
                // usuário, 2026-09-28) — NUNCA cria uma linha nova em
                // mensagens_whatsapp; só atualiza `reacoes.lead` na
                // mensagem alvo (casada por wa_message_id). Achado
                // investigando um relato de "não identificado": antes
                // desta função existir, uma reação caía no caminho padrão
                // de mensagem — virava uma linha estranha ("[Mensagem
                // tipo reaction]") e, se o casamento por telefone falhasse
                // por qualquer motivo transitório (ex: durante um redeploy
                // desta própria function), ficava presa como "não
                // identificado" sem nunca ter sido uma conversa de
                // verdade. Sem casar telefone/lead nenhum aqui — a
                // mensagem original já tem o pessoaIdentificador certo.
                if (msg.type === "reaction") {
                    const resultado = await aplicarReacao(
                        supabaseAdmin,
                        NOME_TABELA_MENSAGENS,
                        msg.reaction?.message_id,
                        "lead",
                        msg.reaction?.emoji,
                    );
                    if (!resultado.ok) console.warn("Reação recebida não pôde ser aplicada:", msg.reaction, resultado.erro);
                    continue;
                }

                // Comando do admin via WhatsApp (pedido do usuário,
                // 2026-10-08, plano "Resumo Diário") — se a mensagem vem do
                // PRÓPRIO número do admin (secret WHATSAPP_NUMERO_ADMIN,
                // nunca um lead), trata como comando ("SIM" aprova e envia
                // as sugestões de IA pendentes) e NUNCA cai no casamento
                // por telefone/lead abaixo — mesmo molde do bloco de
                // `reaction` acima (detecta, age, `continue`).
                // Só TEXTO do admin é comando (tratarComandoAdmin ignora o resto). Toque em botão de modelo (ex.: o aviso
                // de pagamento do Portal, 30/11/2026) segue o caminho normal, para o dono conseguir testar os botões.
                if (msg.type === "text" && numeroBateComAdmin(msg.from, WHATSAPP_NUMERO_ADMIN)) {
                    // 05/12/2026 (dono: "mande mensagens pra mim pelos telefones do Portal"): a mensagem do dono também fica
                    // gravada, senão o whatsapp-send recusa o aviso por "janela fechada" mesmo com a janela da Meta aberta.
                    await gravarMensagemDaEscola(msg, "entrada", String(msg.from), escola, phoneNumberId, "eco_app", false).catch((e) => console.warn("[admin] gravar", e));
                    await tratarComandoAdmin(msg);
                    continue;
                }

                const { ddd, numero } = separarFromMeta(msg.from);
                const candidatos = candidatosNumeroBR(numero);
                const matches = await buscarLeadsPorTelefone(ddd, candidatos);
                let match = matches.length === 1 ? matches[0] : null;
                let resolvidoPorHistorico = false;
                // Pelo número de uma escola, entre duplicados vale o cadastro daquela escola.
                if (!match && escola && !escola.extra) {
                    const daEscola = matches.filter((m: any) => m.filial === escola.filial);
                    if (daEscola.length === 1) match = daEscola[0];
                }
                // Sinal mais forte primeiro (ver resolverPorUltimoEnvioNosso()):
                // "pra quem mandamos mensagem por último neste telefone" —
                // cobre ambiguidade (2+ leads) E o caso de 0 candidatos em
                // leads_inscricoes (número divergente do cadastrado).
                if (!match) {
                    const resolvidoPorEnvio = await resolverPorUltimoEnvioNosso(ddd, candidatos);
                    if (resolvidoPorEnvio) { match = resolvidoPorEnvio; resolvidoPorHistorico = true; }
                }
                if (!match && matches.length > 1) {
                    const resolvido = await resolverAmbiguidadePorHistorico(matches);
                    if (resolvido) { match = resolvido; resolvidoPorHistorico = true; }
                }

                // Baixa e re-hospeda a mídia de verdade (áudio/imagem/
                // documento) — mesmas chaves já lidas por htmlMensagemWpp()
                // no frontend (`imagem_url`/`documento_url`+`nome_arquivo`)
                // pra imagem/documento reaproveitarem o mesmo render já
                // usado pro que NÓS enviamos; `audio_url`/`audio_mime` é
                // novo, pro player de áudio.
                let midiaExtra: Record<string, unknown> = {};
                const tipoMapeado = mapearTipoMeta(msg.type);
                if (tipoMapeado === "audio" && msg.audio?.id) {
                    const midia = await baixarEArmazenarMidiaRecebida(supabaseAdmin, msg.audio.id, escola?.token || undefined);
                    if (midia) midiaExtra = { audio_url: midia.url, audio_mime: midia.mimeType };
                } else if (tipoMapeado === "imagem" && msg.image?.id) {
                    const midia = await baixarEArmazenarMidiaRecebida(supabaseAdmin, msg.image.id, escola?.token || undefined);
                    if (midia) midiaExtra = { imagem_url: midia.url };
                } else if (tipoMapeado === "documento" && msg.document?.id) {
                    const midia = await baixarEArmazenarMidiaRecebida(supabaseAdmin, msg.document.id, escola?.token || undefined);
                    if (midia) midiaExtra = { documento_url: midia.url, nome_arquivo: msg.document.filename || "documento" };
                } else if (tipoMapeado === "video" && msg.video?.id) {
                    // Pedido do usuário (2026-09-29, "implemente tudo que for
                    // possível"): vídeo recebido tocando de verdade — mesmo
                    // mecanismo de áudio/imagem, só o `id` muda de campo.
                    const midia = await baixarEArmazenarMidiaRecebida(supabaseAdmin, msg.video.id, escola?.token || undefined);
                    if (midia) midiaExtra = { video_url: midia.url, video_mime: midia.mimeType };
                } else if (tipoMapeado === "sticker" && msg.sticker?.id) {
                    const midia = await baixarEArmazenarMidiaRecebida(supabaseAdmin, msg.sticker.id, escola?.token || undefined);
                    if (midia) midiaExtra = { sticker_url: midia.url };
                }

                const payloadBase = resolvidoPorHistorico
                    ? { ...msg, resolvido_por_historico: true, candidatos_ambiguos: matches }
                    : (matches.length > 1 ? { ...msg, candidatos_ambiguos: matches } : msg);

                const { error } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).upsert({
                    pessoaIdentificador: match?.pessoaIdentificador ?? null,
                    telefone_whatsapp: msg.from,
                    filial: match?.filial ?? (escola?.extra ? null : escola?.filial) ?? null,
                    direcao: "entrada",
                    tipo: tipoMapeado,
                    corpo_texto: extrairTexto(msg),
                    wa_message_id: msg.id,
                    wa_status: "entregue",
                    phone_number_id_meta: phoneNumberId,
                    payload_bruto: { ...payloadBase, ...midiaExtra },
                    criado_em: new Date(Number(msg.timestamp) * 1000).toISOString(),
                }, { onConflict: "wa_message_id", ignoreDuplicates: true });

                if (error) console.error("Erro ao gravar mensagem recebida:", error);
                // Texto digitado ou toque em botão ("Parar mensagens", 13/11/2026).
                if (!error && match?.pessoaIdentificador && ["text", "button", "interactive"].includes(msg.type)) {
                    await registrarPedidoNaoContatar(match.pessoaIdentificador, extrairTexto(msg), robosPodem);
                    await desfazerNaoContatarPorEngano(match.pessoaIdentificador, extrairTexto(msg));
                }
                // Campanha com resposta automática (04/11/2026): quem foi convidado e
                // respondeu recebe resposta do robô em até 1 minuto no horário
                // comercial. A chamada sai pelo pg_net (assíncrona), sem atrasar o 200
                // que a Meta espera. Fora do horário, o cron a cada minuto responde.
                // Aluno do Portal do Aluno (29/11/2026): vai para a seção Portal e o robô do Portal; o das campanhas fica de fora.
                const doPortal = !error && robosPodem
                    ? await tratarMensagemDoPortal(String(msg.from || ""), msg.id,
                        ["text", "button", "interactive"].includes(msg.type) ? extrairTexto(msg) : "",
                        !!match?.pessoaIdentificador).catch((e) => { console.warn("Portal não acionado:", e); return false; })
                    : false;
                if (!error && !doPortal && match?.pessoaIdentificador && robosPodem) {
                    await acionarRespostaCampanha(match.pessoaIdentificador, msg.id).catch((e) => console.warn("Resposta da campanha não acionada:", e));
                }
            }

            for (const status of value.statuses ?? []) {
                const statusMapeado = mapearStatusMeta(status.status);
                // A Meta não garante a ordem dos avisos de status: um
                // "delivered" atrasado não pode rebaixar "lido", e um "sent"
                // atrasado não pode apagar um "falhou". Só avança.
                const STATUS_ANTERIORES_PERMITIDOS: Record<string, string[]> = {
                    enviado: ["enviando", "enviado"],
                    entregue: ["enviando", "enviado", "entregue"],
                    lido: ["enviando", "enviado", "entregue", "lido"],
                    falhou: ["enviando", "enviado", "entregue", "falhou"],
                };
                const { data: msgAtualizada, error } = await supabaseAdmin
                    .from(NOME_TABELA_MENSAGENS)
                    .update({
                        wa_status: statusMapeado,
                        wa_status_erro: status.errors ?? null,
                        atualizado_em: new Date().toISOString(),
                    })
                    .eq("wa_message_id", status.id)
                    .in("wa_status", STATUS_ANTERIORES_PERMITIDOS[statusMapeado] ?? ["enviando", "enviado"])
                    .select("pessoaIdentificador")
                    .maybeSingle();
                if (error) console.error("Erro ao atualizar status:", error);

                // Bug real relatado pelo usuário (2026-10-06, print real):
                // a Graph API aceita o envio SÍNCRONO (por isso
                // whatsapp-send já carimba ultimo_contato_em/"Contato
                // Recente" na hora, otimista) — mas a entrega real só é
                // confirmada/recusada DEPOIS, de forma assíncrona, bem
                // aqui. Quando a Meta reporta falha de verdade (ex:
                // número sem WhatsApp), o carimbo otimista nunca era
                // desfeito — um lead podia ficar marcado como "contatado
                // recentemente" mesmo a mensagem nunca tendo chegado.
                // Corrigido: toda vez que um status vira 'falhou', recalcula
                // ultimo_contato_em/as tags daquele lead do zero, a partir
                // SÓ de envios que NÃO falharam.
                if (statusMapeado === "falhou" && msgAtualizada?.pessoaIdentificador) {
                    await recomputarContatoRecente(msgAtualizada.pessoaIdentificador).catch((e) => console.error("Erro recomputando contato recente:", e));
                    // 131026 "Message undeliverable": o número não recebe WhatsApp. Marca o
                    // cadastro para os disparos em massa pararem de insistir (06/11/2026).
                    // O telefone não é apagado (pode servir para ligação).
                    if ((status.errors ?? []).some((e: any) => String(e?.code) === "131026")) {
                        await alterarTags(msgAtualizada.pessoaIdentificador, { adicionar: ["WhatsApp não entrega"] })
                            .catch((e) => console.error("Erro marcando WhatsApp não entrega:", e));
                    }
                    // 131050: a pessoa parou as mensagens de marketing da empresa no próprio WhatsApp.
                    if ((status.errors ?? []).some((e: any) => String(e?.code) === "131050")) {
                        await registrarPedidoNaoContatar(msgAtualizada.pessoaIdentificador, "parar")
                            .catch((e) => console.error("Erro marcando Não Contatar (131050):", e));
                    }
                }
            }
        }
    }

    // Meta espera 200 rápido — reenvia o webhook se não receber.
    return new Response("EVENT_RECEIVED", { status: 200 });
});
