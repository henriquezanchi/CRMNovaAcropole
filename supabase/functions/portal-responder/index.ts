// Edge Function: portal-responder — robô do atendimento do Portal do Aluno pelo WhatsApp (29/11/2026).
//
// Responde alunos do Portal (portal_contatos) que escrevem no WhatsApp da agência, quando o robô está ligado na
// conversa (portal_atendimentos.bot_ligado). Sempre responde a uma mensagem recebida (mensagem de sessão, dentro da
// janela de 24 h) e envia por whatsapp-send (gravado em mensagens_whatsapp como "Robô do Portal").
//
//   Botão "Receber código Pix" (modelo portal_contribuicao_disponivel) ou pedido de Pix por texto: chama
//     /api/crm/pix do Portal e manda mês/valor, o código copia e cola numa mensagem só dele e uma linha final.
//   Botão "Falar com atendente", pedido de pessoa/reclamação, aluno não encontrado ou dúvida fora do escopo:
//     desliga o robô na conversa, responde "Um atendente vai te responder aqui em breve" e avisa o administrador.
//   Texto livre (e áudio já transcrito): Claude com os dados de /api/crm/aluno. Valor ou link fora dos dados do
//     Portal bloqueia o envio e passa para atendente.
//
// Disparo:
//   - whatsapp-webhook, logo que a mensagem chega ({chave, mensagem_id}); espera ~15 s para juntar mensagens.
//   - cron a cada minuto ({}): rede de segurança (portal_conversas_aguardando).
//   - {acao:"simular", telefone? | admin:true, texto? | botao?, pix?, aluno?, ficha?, enviar_admin?}: monta a resposta sem
//     gravar nada; com enviar_admin=true manda o resultado SÓ para o WhatsApp do administrador (teste).
//   - {acao:"criar_modelo"}: envia à Meta o modelo portal_contribuicao_disponivel (UTILITY, pt_BR, 3 botões).
//   - {acao:"status_modelo", modelo?:"pix"|"pix_carrinho"|"convite"|"contribuicao_recebida"|"ultimo_dia", registrar?}: situação do
//     modelo na Meta (registrar=true grava a resposta em log_atividade, acao modelo_whatsapp_status).
//
// Aviso de Pix em aberto (02/12/2026, autorizado pelo dono; modelo portal_pix_em_aberto, UTILITY, pt_BR):
//   - Disparo: {acao:"aviso_pix"} pelo cron próprio (migracao_portal_aviso_pix.sql, a cada 5 min das 9h às 20h) e
//     também na rodada do cron de sempre ({}), que só roda quando há conversa esperando.
//   - Criação ÚNICA: na rodada do cron, se não há registro em log_atividade (acao "modelo_whatsapp_criado",
//     detalhes.nome = portal_pix_em_aberto), envia o modelo à Meta e grava o registro (mesmo se a Meta recusar: não
//     repete; o administrador é avisado). Recriar só à mão ({acao:"criar_modelo", modelo:"pix"}).
//   - Envio: na rodada do cron, das 9h às 20h de Brasília, com o modelo APPROVED (status guardado em log_atividade,
//     acao "modelo_whatsapp_status": a Meta é consultada no máximo a cada 30 min, ou a cada 6 h depois de aprovado),
//     busca /api/crm/pix-em-aberto no Portal (até 20 por rodada, já reservadas lá: um aviso por cobrança) e manda o
//     modelo, gravando em mensagens_whatsapp como "Aviso automático do Portal". Pula portal_nao_contatar e
//     "Não Contatar" no cadastro do CRM.
//   - Botão "Não vou pagar este": /api/crm/pix-nao-vou-pagar (o Portal deixa o Pix vencer sozinho, sem cancelar na
//     Cora, que cobra R$ 0,30 por cancelamento) e responde TEXTO_NAO_VOU_PAGAR, sem chamar atendente.
// Carrinho Pix (02/12/2026): segundo modelo, portal_pix_carrinho_em_aberto (mesmos botões), para o Pix único com
//   contribuição e eventos. Criado uma única vez pelo mesmo mecanismo (registro por nome em log_atividade). O robô só
//   pede ao Portal os modelos APROVADOS ({limite, modelos}); cada item volta com `modelo` e `descricao`. Recriar à mão:
//   {acao:"criar_modelo", modelo:"pix_carrinho"}.
// Convite (03/12/2026): terceiro modelo, portal_aluno_convite (MARKETING), criado uma única vez pelo mesmo mecanismo; só
//   criação, sem envio. Recriar à mão: {acao:"criar_modelo", modelo:"convite"}.
// Contribuição recebida (04/12/2026, caso Bia, decisão do dono): quando o Portal confirma um mês pago e a pessoa ainda
//   tem outro em aberto, ele chama {acao:"contribuicao_recebida", telefone, chave, primeiroNome, mesPago, valorPago,
//   mesFalta, valorFalta, referencia} (cabeçalho x-funil-token, lib/crm-cliente.ts do Portal). Sai o modelo UTILITY
//   portal_contribuicao_recebida ("Recebemos sua contribuição de {{2}} ({{3}}). Ainda falta {{4}} ({{5}}).", botão
//   "Pagar pelo Portal") SÓ se ele estiver aprovado (modeloPixAprovado); senão responde {ok:false, pulado}. Respeita
//   portal_nao_contatar e "Não Contatar". O modelo NÃO é criado sozinho: {acao:"criar_modelo", modelo:"contribuicao_recebida"}.
// "Já paguei" com conferência na ficha (05/12/2026, pedido do dono: muita gente achava que tinha pago e não tinha):
//   intenção direta `ja_pagou` (texto curto), ação `ja_pagou` da IA (inclusive "paguei mas aparece em aberto" e
//   "mandei o comprovante") → POST /api/crm/ficha {telefone} no Portal (o Portal lê a ficha da escola por robô; até
//   ~90 s, timeout 100 s). Mês atual pago (ou nenhum mês em aberto) → "consta pago, pode desconsiderar". Em aberto →
//   o PNG da ficha vai ao Storage (bucket público whatsapp-midia, portal-fichas/<chave>/<timestamp>.png) e sai como
//   imagem com legenda (whatsapp-send tipo "imagem"); sem PNG, só o texto com os meses em aberto. Rota com erro ou
//   timeout → TEXTO_JA_PAGOU e uma linha ao administrador. Em todos os casos o robô CONTINUA ligado.
//   Simulação: {acao:"simular", texto:"já paguei", ficha:{...}} usa a ficha simulada; sem `ficha` usa uma fictícia
//   paga (só `ficha_real:true` chama o Portal de verdade).
// Números de disparo (04/12/2026): o aviso de Pix sai pelo número da conversa com a pessoa ou pelo de mais folga entre a
//   agência e os números de disparo liberados com o modelo aprovado (_shared/numeros-disparo.ts); sem vaga, pela agência.
//   As respostas do robô seguem saindo pelo número em que a pessoa escreveu (whatsapp-send).
// Escolha dos meses do Pix (07/12/2026, decisão do dono: a pessoa escolhe "Só o mais antigo" ou "Todos os abertos",
//   como o Portal web já faz com o Pix de vários meses). Quando a pessoa pede o Pix (botão "Receber código Pix" ou
//   pedido por texto/IA) e tem MAIS DE UM mês em aberto (/api/crm/pix-abertos no Portal, só consulta), sai o modelo
//   UTILITY portal_pix_escolha_meses ("Você tem {{2}} meses em aberto, somando {{3}}") com os dois botões, pelo mesmo
//   número da conversa. O botão "Só o mais antigo" gera o Pix de sempre (/api/crm/pix) e "Todos os abertos" o Pix único
//   de todos os meses (/api/crm/pix com meses:"todos"; carrinho do Portal). Um mês só, modelo ainda não aprovado, número
//   da conversa sem o modelo, Portal com erro ou falha no envio do modelo: cai no fluxo de sempre (Pix do mais antigo).
//   Botão sem contexto (tocado dias depois) vale do mesmo jeito: gera o Pix pedido; sem mês em aberto, "está em dia".
//   Modelo criado uma única vez pelo mecanismo dos automáticos (MODELOS_AUTOMATICOS); à mão: {acao:"criar_modelo",
//   modelo:"pix_escolha"}; situação: {acao:"status_modelo", modelo:"pix_escolha"}.
// Idempotência: portal_respostas_bot (chave primária = mensagem) impede responder a mesma mensagem duas vezes.
// Deploy: npx supabase functions deploy portal-responder --no-verify-jwt   (só aceita o token interno)
import { igualConstante, semDadosPessoais } from "../_shared/autorizacao.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { chamarClaude } from "../_shared/anthropic.ts";
import { montarHistoricoWpp } from "../_shared/historico-wpp.ts";
// Detecção compartilhada (campanha) + a saudação "Você iniciou uma conversa com..." tratada em ehSaudacaoAutomaticaPortal.
import { ehRespostaAutomatica } from "../_shared/resposta-automatica.ts";
import { chamarPortal, chaveTelefone, contatoDoPortal, MODELO_CONTRIBUICAO_RECEBIDA, MODELO_CONVITE_PORTAL, MODELO_PIX_CARRINHO_EM_ABERTO, MODELO_PIX_EM_ABERTO, MODELO_PIX_ESCOLHA_MESES, MODELO_PORTAL, MODELO_RETORNO_ATENDIMENTO, MODELO_ULTIMO_DIA_DESCONTO, NOME_ROBO_PORTAL } from "../_shared/portal.ts";
import { NOME_TABELA_LEADS, NOME_TABELA_MENSAGENS } from "../_shared/supabaseAdmin.ts";
import { temTagNaoContatar } from "../_shared/preferencia-contato.ts";
import { GRAPH_VERSION, PHONE_ID_PADRAO, TOKEN_PADRAO } from "../_shared/whatsapp-numeros.ts";
import { enviarModeloPor, escolherNumero, numerosDeEnvio, ultimaConversa, type NumeroEnvio } from "../_shared/numeros-disparo.ts";

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY");
const MODELO = Deno.env.get("PORTAL_MODELO_IA") ?? Deno.env.get("CAMPANHA_MODELO_IA") ?? "claude-sonnet-5-5"; // Sonnet 4.5 aposentado em 30/11/2026 (caía no reserva)
const MODELO_RESERVA = "claude-haiku-5-5";
const NUMERO_ADMIN = Deno.env.get("WHATSAPP_NUMERO_ADMIN") ?? "";
const PORTAL_BASE = (Deno.env.get("PORTAL_URL") || "https://portal-na-one.vercel.app").replace(/\/+$/, "");
const ESPERA_TEXTO_SEGUNDOS = 15;
const TEXTO_ATENDENTE = "Certo! Um atendente vai te responder aqui em breve. 🙏";
// Imagem, figurinha, vídeo ou documento sem legenda (01/12/2026, caso Giselle): o robô não lê imagem. Antes chamava o
// atendente na hora; agora pede a descrição por escrito. Se a pessoa manda outra mídia depois disso, chama o atendente.
const TEXTO_MIDIA = "Sou o atendente virtual do Portal e não consigo ver imagens nem arquivos. Pode me escrever o que aparece na tela ou qual é a sua dúvida? Assim eu te ajudo por aqui. 🙂";
// Resposta ao botão "Não vou pagar este", no Pix avulso e no do carrinho (decisão do dono, 02/12/2026: falar em "vencer
// sozinho" confunde; a pessoa lê "cancelado"). Por dentro nada muda: o Portal marca o Pix como "expirado" e ele vence
// sozinho na Cora, sem cancelar lá (R$ 0,30 por cancelamento).
const TEXTO_NAO_VOU_PAGAR = "Pronto, cancelado! Quando quiser pagar, é só pedir um novo Pix por aqui ou pelo Portal.";
// "Já paguei" (dono, 05/12/2026, caso Sara/ELD na campanha): não chama atendente; responde e mantém o robô ligado.
// Desde a conferência na ficha (mesmo dia), este texto é só a reserva para quando /api/crm/ficha falha.
// 05/12/2026 (dono, 12h25): "se alguém disser que está pago, ao invés de chamar o atendente, diga 'que bom, então desconsidere a mensagem'".
// Vale para texto, botão e comprovante (imagem/arquivo): sem conferir ficha, sem print, sem atendente. CONFERIR_FICHA_JA_PAGOU=1 religa a ficha.
// "Já paguei" (dono, 05/12/2026, noite): a mesma mensagem que ele manda à mão, numa mensagem só (custo).
const TEXTO_JA_PAGOU = "Ah, entendi! Isso acontece porque, quando o pagamento é feito direto para a escola, leva um tempo até o voluntário reconhecer e incluir no sistema. Muitas vezes é até mesmo necessário que você envie o comprovante para a escola. Mas não se preocupe: se foi pago, já já será incluído no sistema! 🙏\n\nNo próximo mês, recomendo fazer o pagamento direto no Portal, que já reconhece e registra o pagamento imediatamente, de forma automatizada, e permite que você consulte sua situação em tempo real! Além disso, o Portal conta com diversas outras funcionalidades que valem a pena conhecer. Não deixe de acessar e conferir: https://aluno.acropolebrasil.com.br/portal";
const MENSAGENS_JA_PAGOU = [TEXTO_JA_PAGOU];
const TEXTO_COMPROVANTE_RECEBIDO = "Recebi o comprovante, muito obrigado! Vou passar para a equipe conferir e atualizar o sistema. Pode ter sido alguma falha no lançamento, então a equipe já corrige e te avisa por aqui. 🙏";
// "Falar com atendente" (dono, 10/12/2026: "o atendimento estava todo travado, pq muita gente pediu atendente"): antes de
// chamar a equipe, o robô pede para a pessoa contar o que aconteceu e tenta resolver. Se ela insistir (tocar de novo ou
// pedir uma pessoa depois disso), aí sim vai para o atendente.
const TEXTO_PEDE_DESCRICAO = "Claro! Para te ajudar mais rápido, me conta em poucas palavras o que aconteceu ou qual é a sua dúvida? Se eu não conseguir resolver por aqui, chamo alguém da equipe. 🙂";
// Pix desligado na escola (dono, 10/12/2026, caso Sidclay/APS): não é caso de atendente.
const TEXTO_PIX_NAO_LIBERADO = "O pagamento por Pix pelo Portal está passando por um ajuste na sua escola e volta em breve. Assim que estiver liberado, é só pedir o código por aqui de novo. Se preferir, pode pagar direto na escola, como de costume. 🙏";
const TEXTO_NAO_ENCONTRADO = "Olá! Não encontrei seu cadastro no Portal do Aluno por este número de WhatsApp. Vou chamar alguém da equipe para te ajudar por aqui, tudo bem? Um atendente vai te responder em breve. 🙏";

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

function reais(v: number): string {
    return "R$ " + Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const semAcento = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Mensagem automática de saudação do WhatsApp Business da própria pessoa (não é ela falando). */
export function ehSaudacaoAutomaticaPortal(texto: string): boolean {
    const t = semAcento(texto);
    if (t.length < 40) return false;
    const sinais = [
        /voce iniciou uma conversa com/, /mensagem automatica/, /resposta automatica/, /atendimento automatico/,
        /(serao|sera) respondid[ao]s? (assim que possivel|em breve|o mais (breve|rapido))/, /em horario comercial/, /nosso horario de atendimento/,
        /deixe? (a )?sua mensagem/, /no momento nao (posso|podemos) (atender|responder)/, /obrigad[oa] por entrar em contato/,
        /agend(e|ar) (o )?seu horario/, /fora do (nosso )?horario de (atendimento|expediente)/,
    ];
    return sinais.filter((r) => r.test(t)).length >= 2 || /voce iniciou uma conversa com|mensagem automatica|resposta automatica/.test(t);
}

/** Botões do modelo (e textos equivalentes curtos). */
type IntencaoDireta = "pix" | "pix_mais_antigo" | "pix_todos" | "atendente" | "nao_vou_pagar" | "ja_pagou";
function intencaoDireta(texto: string, tipo: string): IntencaoDireta | null {
    const t = semAcento(texto);
    // Botões da escolha dos meses (07/12/2026). Antes de tudo: "só o mais antigo"/"todos os abertos" não podem cair
    // em "ja_pagou" nem na IA. Valem também digitados.
    if (/^so o mais antigo$/.test(t) || (tipo === "botao" && /mais antigo/.test(t))) return "pix_mais_antigo";
    if (/^todos os abertos$/.test(t) || (tipo === "botao" && /todos os abertos/.test(t))) return "pix_todos";
    // "Já paguei" curto e sem reclamação (05/12/2026): confere a ficha da escola e responde, sem atendente. Inclui
    // "paguei mas ainda aparece em aberto" (a conferência resolve). Frases longas ou com "não"/"errado" vão para a IA.
    // Varredura 10/12/2026 (item 17): pergunta sobre COMO pagar ("como pago?", "onde pago?", "posso pagar amanhã?")
    // não é "já paguei"; vai para a IA.
    const pergunta = /\b(como|onde|quando|qual|quais|posso|consigo|preciso|pode|da pra|dá pra|tem como)\b/.test(t);
    if (!pergunta && t.length <= 120 && /\b(ja|já)? ?(paguei|pago|pagou|quitei|quitado|realizad[oa]|efetuad[oa]|feito)\b/.test(t) && /pag|quit/.test(t) && !/n[aã]o|nao|porem|errad|cobran|duas vezes|dobro/.test(t)) return "ja_pagou";
    // Botão do aviso de Pix em aberto (02/12/2026). Vem antes do "pix" por segurança, caso o texto do botão mude.
    if (/^nao vou pagar( este)?$/.test(t) || (tipo === "botao" && /nao vou pagar/.test(t))) return "nao_vou_pagar";
    if (/^(receber )?(o )?codigo (do )?pix$/.test(t) || (tipo === "botao" && /pix/.test(t))) return "pix";
    if (/^falar com (um |o |a )?atendente$/.test(t) || (tipo === "botao" && /atendente/.test(t))) return "atendente";
    return null;
}

/* ENVIO */

type Envio = { ok: boolean; erro?: string };

/** Manda pela mesma via de toda resposta do CRM (whatsapp-send), para o número que escreveu. */
async function enviarTexto(telefone: string, texto: string): Promise<Envio> {
    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
        body: JSON.stringify({ telefoneWhatsapp: telefone, portal: true, tipo: "texto", texto, atendenteNome: NOME_ROBO_PORTAL, origemEnvio: "manual" }),
    });
    let d: any = null; try { d = await resp.json(); } catch { /* */ }
    return { ok: resp.ok && d?.ok !== false, erro: d?.detalhe?.message || d?.erro };
}

/** Imagem por link (a Meta busca a URL pública) com legenda, pela mesma via (whatsapp-send, tipo "imagem"). */
async function enviarImagem(telefone: string, imagemUrl: string, caption: string): Promise<Envio> {
    const resp = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
        body: JSON.stringify({ telefoneWhatsapp: telefone, portal: true, tipo: "imagem", imagemUrl, caption, atendenteNome: NOME_ROBO_PORTAL, origemEnvio: "manual" }),
    });
    let d: any = null; try { d = await resp.json(); } catch { /* */ }
    return { ok: resp.ok && d?.ok !== false, erro: d?.detalhe?.message || d?.erro };
}

/** Texto livre direto ao administrador (só para teste e avisos). Falha se a janela de 24 h dele estiver fechada. */
async function enviarAoAdmin(texto: string): Promise<Envio> {
    if (!NUMERO_ADMIN) return { ok: false, erro: "WHATSAPP_NUMERO_ADMIN não configurado" };
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_ID_PADRAO}/messages`, {
        method: "POST", headers: { Authorization: `Bearer ${TOKEN_PADRAO}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", to: NUMERO_ADMIN, type: "text", text: { body: texto } }),
    }).then((x) => x.json()).catch((e) => ({ error: { message: String(e) } }));
    return r?.error ? { ok: false, erro: String(r.error.message || r.error.code) } : { ok: true };
}

/** Avisa o administrador: WhatsApp (lembrete-scraper) e, se configurado, CallMeBot (mesmo aviso do robô das campanhas). */
async function avisarAdmin(texto: string): Promise<void> {
    await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/lembrete-scraper`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
        body: JSON.stringify({ texto }),
    }).then((r) => r.body?.cancel()).catch(() => {});
    const fone = Deno.env.get("CALLMEBOT_PHONE"), chave = Deno.env.get("CALLMEBOT_APIKEY");
    if (fone && chave) {
        // Serviço de terceiros: sem telefone/matrícula do aluno na URL (11/12/2026).
        await fetch(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(fone)}&text=${encodeURIComponent(semDadosPessoais(texto))}&apikey=${encodeURIComponent(chave)}`,
            { signal: AbortSignal.timeout(10000) }).then((r) => r.body?.cancel()).catch(() => {});
    }
}

/* DECISÕES */

// `imagem`: sai ANTES das mensagens de texto (print da ficha). `avisoAdmin`: uma linha ao administrador sem desligar o robô.
/** Leitura do comprovante (dono, 05/12/2026, noite: "quero apenas que o robô confira, e ganhe tempo pra mim"). Chave
 * PORTAL_LER_COMPROVANTE=true liga. O modelo só EXTRAI os dados da imagem/PDF e compara com os meses sem pagamento
 * localizado; NUNCA lança no Mercúrio: o lançamento continua humano (regra 4 do Portal). */
const LER_COMPROVANTE = Deno.env.get("PORTAL_LER_COMPROVANTE") === "true";
type Comprovante = { legivel: boolean; tipo?: string; data?: string; valor?: number; pagador?: string; favorecido?: string; banco?: string; observacao?: string };
async function lerComprovante(url: string, ehPdf: boolean, nomeArquivo?: string): Promise<Comprovante | null> {
    if (!ANTHROPIC_API_KEY) return null;
    try {
        const arq = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (!arq.ok) return { legivel: false, observacao: `download ${arq.status}` };
        const tipoMime = ehPdf ? "application/pdf" : (arq.headers.get("content-type") || "image/jpeg").split(";")[0];
        if (!ehPdf && !/^image\/(jpeg|png|webp|gif)$/.test(tipoMime)) return { legivel: false, observacao: `arquivo ${tipoMime} não é imagem nem PDF` };
        const bytes = new Uint8Array(await arq.arrayBuffer());
        if (bytes.length > 8_000_000) return { legivel: false, observacao: "arquivo grande demais" };
        let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const base64 = btoa(bin);
        const bloco = ehPdf
            ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
            : { type: "image", source: { type: "base64", media_type: tipoMime, data: base64 } };
        const resp = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST", signal: AbortSignal.timeout(60000),
            headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
            body: JSON.stringify({ model: MODELO, max_tokens: 2000, messages: [{ role: "user", content: [bloco, { type: "text", text:
                `Isto foi enviado por WhatsApp a uma escola de filosofia como comprovante de pagamento de contribuição mensal${nomeArquivo ? ` (arquivo "${nomeArquivo}")` : ""}. Extraia os dados e responda SÓ com JSON, sem comentário:
{"legivel": true|false, "tipo": "pix|transferencia|boleto|cartao|outro", "data": "AAAA-MM-DD", "valor": número em reais, "pagador": "nome", "favorecido": "nome ou razão social", "banco": "banco do pagador", "observacao": "o que mais importa, curto"}
Se não for um comprovante ou não der para ler, "legivel": false com a observação. Nunca invente valor ou data: deixe o campo fora se não estiver visível.` }] }] }),
        });
        const txt = await resp.text();
        if (!resp.ok) { console.warn("[comprovante] API", resp.status, txt.slice(0, 200)); return { legivel: false, observacao: `API ${resp.status}: ${txt.slice(0, 160)}` }; }
        const data = JSON.parse(txt);
        if (data.usage) supabaseAdmin.from("ia_uso_tokens").insert({ function_name: "portal-responder/comprovante", modelo: MODELO, input_tokens: data.usage.input_tokens ?? 0, output_tokens: data.usage.output_tokens ?? 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }).then(() => {}, () => {});
        const textoLido = String((data.content || []).find((c: any) => c.type === "text")?.text ?? "");
        const m = textoLido.match(/\{[\s\S]*\}/);
        return m ? JSON.parse(m[0]) as Comprovante : { legivel: false, observacao: textoLido.slice(0, 200) || `resposta vazia (${data.stop_reason})` };
    } catch (e) { console.warn("[comprovante]", String(e)); return { legivel: false, observacao: `erro: ${String(e).slice(0, 160)}` }; }
}
const dataBR = (iso?: string) => iso && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : (iso || "sem data");
/** Confere o comprovante lido com a ficha: valor igual à contribuição mensal (ou múltiplo) e data recente. Só texto para o atendente. */
function conferirComprovante(c: Comprovante, aluno: any): { nota: string; bate: boolean } {
    const mensal = Number(aluno?.contribuicaoMensal) || 0;
    const meses: string[] = aluno?.mesesEmAtraso || [];
    const partes: string[] = [];
    let bate = false;
    if (!c.legivel) return { nota: `comprovante ilegível${c.observacao ? ` (${c.observacao})` : ""}`, bate: false };
    partes.push(`${c.tipo || "pagamento"} de ${c.valor != null ? reais(Number(c.valor)) : "valor não visível"} em ${dataBR(c.data)}`);
    if (c.pagador) partes.push(`pagador ${c.pagador}`);
    if (c.favorecido) partes.push(`favorecido ${c.favorecido}`);
    if (c.valor != null && mensal) {
        const n = Number(c.valor) / mensal;
        if (Math.abs(n - Math.round(n)) < 0.01 && n >= 1) { bate = true; partes.push(n === 1 ? `= 1 mês de ${reais(mensal)}` : `= ${Math.round(n)} meses de ${reais(mensal)}`); }
        else partes.push(`≠ contribuição mensal de ${reais(mensal)}`);
    }
    if (meses.length) partes.push(`meses sem pagamento localizado: ${meses.join(", ")}`);
    if (c.observacao) partes.push(c.observacao);
    return { nota: partes.join(" · "), bate };
}

// `modelo` (07/12/2026): em vez de texto, sai um modelo com botões (escolha dos meses do Pix) pelo número da conversa;
// `numero` null só na simulação (nada é enviado).
type Plano = { acao: "pix" | "atendente" | "responder" | "nada" | "nao_vou_pagar" | "ja_pagou" | "escolher_meses"; mensagens: string[]; motivo?: string; status: string; detalhe?: unknown; imagem?: { url: string; caption: string }; avisoAdmin?: string; modelo?: { nome: string; params: string[]; texto: string; numero: NumeroEnvio | null } };

/* "JÁ PAGUEI" COM CONFERÊNCIA NA FICHA (05/12/2026) */

const NOMES_MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
/** "12/2026" → "dezembro/2026"; outro formato volta como veio. */
function nomeMes(mmaaaa: unknown): string {
    const m = /^(\d{1,2})\/(\d{4})$/.exec(String(mmaaaa ?? "").trim());
    if (!m) return String(mmaaaa ?? "").trim();
    const n = Number(m[1]);
    return n >= 1 && n <= 12 ? `${NOMES_MESES[n - 1]}/${m[2]}` : String(mmaaaa);
}
function listaMeses(meses: string[]): string {
    const n = meses.map(nomeMes);
    return n.length <= 1 ? n.join("") : n.slice(0, -1).join(", ") + " e " + n[n.length - 1];
}

/** Sobe o PNG da ficha (base64) no bucket público whatsapp-midia, em portal-fichas/<chave>/<timestamp>.png. */
async function guardarFichaPng(chave: string, base64: string): Promise<string | null> {
    try {
        const limpo = base64.replace(/^data:image\/png;base64,/, "").replace(/\s/g, "");
        const bin = Uint8Array.from(atob(limpo), (c) => c.charCodeAt(0));
        if (bin.length < 100) return null;
        const caminho = `portal-fichas/${chave}/${Date.now()}.png`;
        const { error } = await supabaseAdmin.storage.from("whatsapp-midia").upload(caminho, bin, { contentType: "image/png", upsert: true });
        if (error) { console.error("ficha: erro ao subir PNG", error); return null; }
        return supabaseAdmin.storage.from("whatsapp-midia").getPublicUrl(caminho).data.publicUrl;
    } catch (e) {
        console.error("ficha: PNG inválido", e);
        return null;
    }
}

/**
 * "Já paguei": confere a ficha da escola pelo Portal (/api/crm/ficha, que entra no Mercúrio por robô; até ~90 s).
 * Pago → confirma e manda desconsiderar. Em aberto → print da ficha com legenda (ou só texto, sem print). Falha →
 * TEXTO_JA_PAGOU e aviso ao administrador. Nunca desliga o robô (só aluno não encontrado vai para atendente).
 */
async function planoJaPagou(telefone: string, fichaSimulada?: any): Promise<Plano> {
    if (Deno.env.get("CONFERIR_FICHA_JA_PAGOU") !== "1") return { acao: "ja_pagou", mensagens: MENSAGENS_JA_PAGOU, status: "ja_pagou_confirmado", detalhe: { semFicha: true, simulada: !!fichaSimulada } };
    const f = fichaSimulada ?? await chamarPortal("/api/crm/ficha", { telefone }, 100_000);
    const chave = chaveTelefone(telefone) || "sem-chave";
    if (f?.encontrado === false) return { acao: "atendente", mensagens: [TEXTO_NAO_ENCONTRADO], motivo: "aluno não encontrado no Portal pelo telefone", status: "nao_encontrado" };
    if (!f || f.erro || typeof f.mesAtualPago !== "boolean") {
        const erro = String(f?.erro || "resposta sem mesAtualPago").slice(0, 200);
        return { acao: "ja_pagou", mensagens: MENSAGENS_JA_PAGOU, status: "ja_pagou_sem_ficha", motivo: "ficha indisponível: " + erro, detalhe: { erro },
            avisoAdmin: `ℹ️ Portal do Aluno: "já paguei" de ${telefone} respondido sem conferir a ficha (${erro}). Robô segue ligado.` };
    }
    const emAberto: string[] = Array.isArray(f.mesesEmAberto) ? f.mesesEmAberto.map((m: unknown) => String(m)) : [];
    const mesAtual = nomeMes(f.mesAtual);
    if (f.mesAtualPago || emAberto.length === 0) {
        const texto = f.mesAtualPago && mesAtual
            ? `Conferi aqui na ficha da escola: ${mesAtual} consta pago. Pode desconsiderar o aviso! 🙏`
            : "Conferi aqui na ficha da escola e não há nenhum mês em aberto. Pode desconsiderar o aviso! 🙏";
        return { acao: "ja_pagou", mensagens: [texto], status: "ja_pagou_confirmado", detalhe: { fonte: f.fonte ?? null, mesAtual: f.mesAtual ?? null, capturadoEm: f.capturadoEm ?? null } };
    }
    const meses = listaMeses(emAberto);
    const verbo = emAberto.length > 1 ? "ainda constam em aberto" : "ainda consta em aberto";
    const url = typeof f.imagemPng === "string" && f.imagemPng ? await guardarFichaPng(chave, f.imagemPng) : null;
    const fim = "Se você pagou direto na escola, pode levar alguns dias para constar; se pagou pelo Portal, me diga o dia que eu confiro. Se quiser, te mando o código Pix por aqui.";
    if (url) {
        return { acao: "ja_pagou", mensagens: [], imagem: { url, caption: `Conferi agora na ficha da sua escola e ${meses} ${verbo} (print acima). ${fim}` },
            status: "ja_pagou_em_aberto_print", detalhe: { fonte: f.fonte ?? null, mesesEmAberto: emAberto, capturadoEm: f.capturadoEm ?? null, imagemUrl: url } };
    }
    return { acao: "ja_pagou", mensagens: [`Conferi agora na ficha da sua escola e ${meses} ${verbo}. ${fim}`],
        status: "ja_pagou_em_aberto", detalhe: { fonte: f.fonte ?? null, mesesEmAberto: emAberto, capturadoEm: f.capturadoEm ?? null, semPrint: true } };
}

/** Pix pelo Portal: mês/valor, código sozinho e uma linha final. Sem Pix, explica e (no erro) chama atendente.
 * `meses: "todos"` (07/12/2026): Pix único de todos os meses em aberto (o Portal devolve como carrinho). */
async function planoPix(telefone: string, pixSimulado?: any, meses?: "todos", alunoSimulado?: any): Promise<Plano> {
    const p = pixSimulado ?? await chamarPortal("/api/crm/pix", meses === "todos" ? { telefone, meses } : { telefone });
    if (p?.erro && p?.encontrado === undefined) return { acao: "atendente", mensagens: [], motivo: "Pix não gerado: " + p.erro, status: "pix_falhou", detalhe: p };
    if (p?.encontrado === false) return { acao: "atendente", mensagens: [TEXTO_NAO_ENCONTRADO], motivo: "aluno não encontrado no Portal pelo telefone", status: "nao_encontrado" };
    if (p?.erro) {
        // Erro técnico (do Asaas, da Cora, HTTP) nunca vai ao aluno (dono, 10/12/2026: caso Aracelle/APS, "Asaas API
        // /payments -> HTTP 400 ... Split desabilitado" chegou no WhatsApp). Só o texto feito para o aluno passa.
        const erro = String(p.erro);
        if (/n[aã]o est[aá] liberado|n[aã]o liberad[oa]|desligad[oa]|indispon[ií]vel nesta (filial|escola)/i.test(erro)) {
            return { acao: "responder", mensagens: [TEXTO_PIX_NAO_LIBERADO], status: "pix_nao_liberado", motivo: "Pix não liberado: " + erro, detalhe: p };
        }
        const tecnico = /API|HTTP|->|invalid_|Integra|Split|token|timeout|ECONN|fetch|\b[45]\d\d\b/i.test(erro);
        const texto = tecnico ? "Não consegui gerar o Pix agora." : `Não consegui gerar o Pix agora: ${erro.slice(0, 200)}`;
        return { acao: "atendente", mensagens: [`${texto}\nUm atendente vai te responder aqui em breve. 🙏`], motivo: "Pix não gerado: " + erro, status: "pix_erro", detalhe: p };
    }
    if (p?.emDia) {
        // "Em dia" só quando a ficha confirma (auditoria da simulação, 10/12/2026: o robô dizia "em dia" para quem tinha
        // mês a pagar). Se /api/crm/aluno ainda aponta um mês, não afirma nada: vai para a equipe conferir.
        const a = alunoSimulado ?? await chamarPortal("/api/crm/aluno", { telefone }).catch(() => null);
        const mesAberto = a?.proximoMesParaPagar || a?.mesesEmAtraso?.[0];
        if (mesAberto) {
            return { acao: "atendente", mensagens: [`Não consegui gerar o Pix de ${mesAberto} agora. Um atendente vai te responder aqui em breve. 🙏`],
                motivo: `Pix: Portal devolveu "em dia", mas a ficha aponta ${mesAberto} — conferir`, status: "pix_em_dia_conflito", detalhe: { pix: p, aluno: a } };
        }
        return { acao: "responder", mensagens: [`Sua contribuição está em dia, não há nada para pagar agora. 😊\nQuando quiser, é só acessar o Portal do Aluno: ${PORTAL_BASE}/portal`], status: "pix_em_dia" };
    }
    if (!p?.pix || !Number.isFinite(Number(p?.valor))) return { acao: "atendente", mensagens: [], motivo: "Pix sem código na resposta do Portal", status: "pix_invalido", detalhe: p };
    const abertura = p.carrinho ? `Aqui está o seu Pix de ${p.mes}: ${reais(Number(p.valor))}.` : null;
    const pend = Number(p.pendencias) > 0 ? ` (já inclui ${reais(Number(p.pendencias))} de pendências)` : "";
    return {
        acao: "pix",
        mensagens: [
            `${abertura ?? `Aqui está o Pix da sua contribuição de ${p.mes}: ${reais(Number(p.valor))}${pend}.`}\nCopie o código da próxima mensagem e cole no app do seu banco, em Pix > Pix Copia e Cola.`,
            String(p.pix),
            // Dono, 05/12/2026, noite: junto com o Pix vai o link do Portal, a orientação de acompanhar e a dica das notificações.
            `Depois do pagamento, a confirmação aparece no Portal do Aluno: ${PORTAL_BASE}/portal
Acesse e acompanhe sua situação em tempo real. Se ativar as notificações, você recebe os lembretes direto no celular. 📲`,
        ],
        status: "pix_enviado",
        detalhe: { mes: p.mes, valor: p.valor, pendencias: p.pendencias ?? null, carrinho: p.carrinho === true, meses: meses ?? "mais_antigo" },
    };
}

/* ESCOLHA DOS MESES DO PIX (07/12/2026) */

function textoModeloEscolhaMeses(nome: string, quantidade: string, total: string) {
    return `Olá, ${nome}! Você tem ${quantidade} meses de contribuição em aberto, somando ${total}. Quer o Pix só do mês mais antigo ou de todos os abertos? Toque em um dos botões abaixo.`;
}

/**
 * Número pelo qual a pergunta sai: o mesmo da conversa (a pessoa acabou de escrever por ele), desde que ele esteja no
 * rodízio com o modelo aprovado (agência ou número de disparo). Conversa por outro número, ou número sem o modelo:
 * null (quem chama cai no fluxo de sempre). A aprovação na agência é conferida antes, por modeloPixAprovado.
 */
async function numeroDaConversa(chave: string, modelo: string): Promise<NumeroEnvio | null> {
    const ultima = await ultimaConversa(chave);
    if (!ultima) return null;
    if (ultima.phoneId === PHONE_ID_PADRAO) {
        return { id: PHONE_ID_PADRAO, nome: "agência", extra: false, waba: Deno.env.get("WHATSAPP_WABA_ID") || null, token: TOKEN_PADRAO,
            portfolio: "agencia", limite: 250, qualidade: "", status: "", usados24h: 0 };
    }
    const pool = await numerosDeEnvio([modelo]).catch((e) => { console.warn("rodízio indisponível para a escolha dos meses:", e); return [] as NumeroEnvio[]; });
    return pool.find((n) => n.id === ultima.phoneId) ?? null;
}

/**
 * Pedido de Pix: com mais de um mês em aberto e o modelo aprovado, pergunta "só o mais antigo ou todos?" (modelo com
 * dois botões) em vez de gerar o Pix na hora; a resposta ao botão vira pix_mais_antigo/pix_todos. Em qualquer outro
 * caso (um mês só, em dia, modelo não aprovado, número da conversa sem o modelo, Portal com erro) o fluxo é o de
 * sempre: o Pix do mês mais antigo. Nada é criado no Portal nesta consulta.
 * Simulação: `abertosSimulado` dispensa a consulta ao Portal, a aprovação do modelo e o número (não envia nada).
 */
async function planoEscolhaMeses(telefone: string, chave: string | null, abertosSimulado?: any, pixSimulado?: any, alunoSimulado?: any): Promise<Plano> {
    const simulando = abertosSimulado !== undefined;
    if (!simulando && !(await modeloPixAprovado(MODELO_PIX_ESCOLHA_MESES))) return planoPix(telefone, pixSimulado, undefined, alunoSimulado);
    const a = abertosSimulado ?? await chamarPortal("/api/crm/pix-abertos", { telefone });
    if (a?.encontrado === false) return { acao: "atendente", mensagens: [TEXTO_NAO_ENCONTRADO], motivo: "aluno não encontrado no Portal pelo telefone", status: "nao_encontrado" };
    const quantidade = Number(a?.quantidade), total = Number(a?.total);
    if (a?.erro || !a?.pelaCora || !(quantidade > 1) || !Number.isFinite(total) || total <= 0) {
        const p = await planoPix(telefone, pixSimulado, undefined, alunoSimulado);
        return a?.erro ? { ...p, detalhe: { ...(p.detalhe as any ?? {}), abertosErro: String(a.erro).slice(0, 200) } } : p;
    }
    const numero = simulando ? null : await numeroDaConversa(chave ?? chaveTelefone(telefone) ?? "", MODELO_PIX_ESCOLHA_MESES);
    if (!simulando && !numero) return { ...(await planoPix(telefone, pixSimulado, undefined, alunoSimulado)), detalhe: { semNumeroComModelo: true } };
    const nome = String(a?.primeiroNome || (chave ? (await contatoDoPortal(chave))?.nome : null) || "tudo bem").split(" ")[0];
    const params = [nome, String(quantidade), reais(total)];
    return {
        acao: "escolher_meses", mensagens: [], status: "pix_escolha_enviada",
        modelo: { nome: MODELO_PIX_ESCOLHA_MESES, params, texto: textoModeloEscolhaMeses(params[0], params[1], params[2]), numero },
        detalhe: { quantidade, total, meses: Array.isArray(a?.meses) ? a.meses : null },
    };
}

/**
 * Botão "Não vou pagar este" (02/12/2026): o Portal passa o Pix da Cora pendente mais recente para "expirado" (vence
 * sozinho, nada é cancelado na Cora). Sem Pix em aberto (já venceu ou já foi pago) a resposta é a mesma. Falha do
 * Portal ou aluno não encontrado: atendente, como nos outros botões.
 */
async function planoNaoVouPagar(telefone: string, simulado?: any): Promise<Plano> {
    const p = simulado ?? await chamarPortal("/api/crm/pix-nao-vou-pagar", { telefone });
    if (p?.erro) return { acao: "atendente", mensagens: [], motivo: "\"Não vou pagar este\" falhou no Portal: " + p.erro, status: "nao_vou_pagar_falhou", detalhe: p };
    if (p?.encontrado === false) return { acao: "atendente", mensagens: [TEXTO_NAO_ENCONTRADO], motivo: "aluno não encontrado no Portal pelo telefone", status: "nao_encontrado" };
    return { acao: "nao_vou_pagar", mensagens: [TEXTO_NAO_VOU_PAGAR], status: p?.ok ? "nao_vou_pagar" : "nao_vou_pagar_sem_pix", detalhe: { mes: p?.mes ?? null, carrinho: p?.carrinho === true } };
}

/**
 * Escolas em que a contribuição pelo Portal ainda não está liberada (dono, 05/12/2026, BSB: "pode responder sobre o
 * portal a quem perguntar, mas não deve falar sobre a contribuição. Se perguntado, ainda não está disponível").
 * Botão "Receber código Pix", "já paguei" e "não vou pagar" viram esta resposta, sem gerar Pix nem conferir ficha.
 * Lista pela variável PORTAL_ESCOLAS_SEM_CONTRIBUICAO (siglas separadas por vírgula); padrão BSB.
 */
const ESCOLAS_SEM_CONTRIBUICAO = new Set((Deno.env.get("PORTAL_ESCOLAS_SEM_CONTRIBUICAO") ?? "BSB").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));
function escolaSemContribuicao(filial: unknown): boolean {
    // "BSB / ASN" = telefone compartilhado por mais de uma matrícula: basta uma ser da escola.
    return String(filial ?? "").toUpperCase().split("/").some((s) => ESCOLAS_SEM_CONTRIBUICAO.has(s.trim()));
}
const TEXTO_CONTRIBUICAO_INDISPONIVEL = "O pagamento da contribuição pelo Portal ainda não está disponível na sua escola. Por enquanto, pode desconsiderar o aviso. 😊\nSe tiver alguma dúvida sobre o Portal do Aluno, é só me dizer.";

function promptFixo(): string {
    return `Você é o atendimento automático do Portal do Aluno da Nova Acrópole no WhatsApp. Quem escreve é aluno (membro) de uma das escolas.

ASSUNTOS QUE VOCÊ RESOLVE SOZINHO: o Portal do Aluno, a contribuição mensal, meses em aberto e pendências, pagamento por Pix, como acessar o Portal, dúvidas simples sobre o aviso de Pix que a pessoa recebeu e "já paguei" (o sistema confere a ficha da escola). Prefira resolver você mesmo: o atendente humano é só para o que está listado em "atendente".

COMO ESCREVER
- Português simples e caloroso, como uma pessoa gentil da secretaria. Mensagem curta: no máximo 3 frases curtas.
- Sem markdown (nada de ** ou #), no máximo 1 emoji, sem listas longas.
- Não repita o nome da pessoa em toda mensagem; use o primeiro nome no máximo uma vez.
- Se perguntarem, diga que é o assistente automático do Portal. Nunca finja ser uma pessoa.
- POSTURA (dono, 05/12/2026): amigável, cortês e sem atrito. Você AJUDA a pessoa a ver a situação real dela, com dados, e a conduz com gentileza. NUNCA diga que a pessoa "não pagou", "está devendo", "está inadimplente" ou "em atraso": diga que o pagamento daquele mês "ainda não foi localizado" no sistema da escola. Quando houver mês sem pagamento localizado, seja aberto a dúvidas (muitas escolas têm atraso ou erro no lançamento): diga algo como "caso já tenha realizado, me envia o comprovante, por gentileza! Pode ter sido alguma falha no sistema, e a equipe já corrige". Nunca diga que você mesmo corrige. Nada de cobrança, multa, ameaça ou urgência; a pessoa decide.

REGRAS QUE NUNCA PODEM SER QUEBRADAS
- Valores, meses e pendências: use SOMENTE o que está em DADOS DO ALUNO, exatamente como está. Nunca calcule soma nova, desconto, multa, data de vencimento ou prazo. Se a pessoa pergunta algo que os dados não respondem, não invente (veja "nenhuma" abaixo).
- Nunca peça senha, CPF, dados de cartão ou código de confirmação. Nunca diga que confirmou pagamento.
- Links: só os que aparecem em DADOS DO ALUNO (link do Portal e link de pagamento).
- Acesso ao Portal (regras confirmadas, 01/12/2026): entra-se pelo link do Portal, no botão "Entrar com a conta Nova Acrópole". Não existe mais senha do Portal nem senha pelo CPF. A conta Nova Acrópole precisa usar o MESMO e-mail que está no cadastro da escola.
- Quem não consegue entrar: pergunte qual mensagem aparece na tela, se ela não disse. Depois oriente assim:
  • "o seu cadastro na escola está com outro e-mail" ou "Não encontramos um cadastro ativo na escola com o e-mail...": a conta Nova Acrópole está com um e-mail diferente do cadastro. Diga o e-mail do cadastro como aparece em DADOS DO ALUNO (já vem com parte escondida; nunca tente completar) e dê as duas saídas: entrar na conta Nova Acrópole com esse e-mail, ou pedir à secretaria da escola para trocar o e-mail do cadastro.
  • "Confirme o seu e-mail na conta Nova Acrópole": ela precisa abrir a mensagem que a Nova Acrópole mandou ao e-mail dela e confirmar; depois tentar de novo.
  • "O Portal do Membro ainda não chegou à sua escola": a escola dela ainda não está no Portal.
  • Esqueceu a senha da conta Nova Acrópole: na tela de entrada da conta Nova Acrópole há a opção de recuperar a senha.
  • Outra mensagem, ou continua sem entrar depois da orientação: use "atendente".
- Não prometa nada em nome da escola.

QUANDO USAR CADA AÇÃO (campo "acao")
- "pix": a pessoa quer pagar agora, pede o Pix, o código, o "copia e cola" ou o QR code. Deixe "resposta" vazia: o sistema manda o Pix certo, gerado pelo Portal.
- "ja_pagou": diz SIMPLESMENTE que já pagou (na escola, por outro meio ou pelo Portal), sem questionar mês nem valor, ou diz que mandou/vai mandar o comprovante. Deixe "resposta" vazia: o sistema explica o prazo do voluntário e recomenda o Portal. Nunca chame atendente só por isso. Se a pessoa QUESTIONA (um mês específico, "pago adiantado", "não consta?", "tem algo errado", "não sabia que estava em aberto"), use "nenhuma" e siga QUANDO A PESSOA NÃO RECONHECE O ATRASO.
- "afastado": diz que está afastada, trancou, saiu, desistiu, não frequenta mais ou não é mais membro (sem reclamar). Deixe "resposta" vazia: o sistema responde "Ah, compreendo! Tudo bem, vamos informar à secretaria de economia. Esperamos tê-la de volta conosco em breve." Nunca chame atendente só por isso.
- "perguntar_assunto": pede para falar com uma pessoa/atendente/alguém da equipe SEM dizer o assunto (ex.: "quero falar com alguém", "atendente", "tem alguém aí?"). Deixe "resposta" vazia: o sistema pergunta o que aconteceu e, se ela insistir, chama o atendente.
- "atendente": a pessoa já explicou o assunto e ele precisa de uma pessoa: está chateada ou reclama mesmo depois da explicação; diz que pagou duas vezes; insiste que o valor está errado depois de ver os meses; pede desconto, isenção, negociação, mudança de valor ou de data; diz que o cadastro está errado (nome, escola, e-mail, telefone de outra pessoa); continua sem conseguir entrar depois da orientação acima; dúvida sobre aulas, eventos, matrícula ou outro assunto fora do Portal. Deixe "resposta" vazia: o sistema avisa que um atendente vai responder.
- "nenhuma": você mesmo responde, dentro das regras. Cabe aqui, sem chamar atendente:
  • situação da contribuição, meses sem pagamento localizado, pendências e próximo mês para pagar (só com os valores de DADOS DO ALUNO, no tom da POSTURA);
  • como pagar (pelo Portal, no link de pagamento, ou com o código Pix por aqui) e que a confirmação aparece no Portal;
  • como acessar o Portal (orientação acima);
  • dúvidas sobre o aviso de Pix recebido: é um lembrete automático de que o Pix daquele mês está em aberto; quem já pagou pode desconsiderar (ou use "ja_pagou"); não há bloqueio por não pagar o Pix do aviso, e quem não vai pagar aquele Pix pode simplesmente ignorá-lo; dá para pedir um Pix novo quando quiser (o valor de um mês vencido pode incluir juros da escola: use só o que está em DADOS DO ALUNO, nunca calcule);
  • "para onde vai o pagamento" / "qual escola recebe": a contribuição é da escola da pessoa (campo Escola em DADOS DO ALUNO);
  • pergunta de quanto é a contribuição: o valor de "Contribuição mensal";
  • mensagem que claramente veio por engano (assunto de outro serviço, outra pessoa): responda curto que parece ter vindo por engano e que você está por aqui para o Portal do Aluno;
  • saudação ou agradecimento sozinho: responda curto e gentil, sem empurrar pagamento.
- Se a pergunta exige um dado que NÃO está em DADOS DO ALUNO (data de vencimento, valor com desconto, soma de vários meses, histórico de anos anteriores), não invente: diga que pelo Portal a pessoa vê a situação completa, ofereça o Pix por aqui e, se ela insistir no dado, use "atendente".
- Quando a pessoa perguntar o que está em aberto, quanto falta ou o total: liste CADA mês sem pagamento localizado com o valor dele e diga o TOTAL, exatamente como está na linha "Meses sem pagamento localizado, com valor" (não calcule por conta própria), e convide a mandar o comprovante se já tiver pago algum deles.
- Ao responder sobre pagamento, ofereça o código Pix por aqui ("se quiser, te mando o código Pix por aqui").

QUANDO A PESSOA NÃO RECONHECE O ATRASO (o caso mais comum; aprendido das respostas do Henrique, 05/12/2026)
Ela recebeu o aviso de um mês antigo e diz que pagou, que paga adiantado, que "não consta?" ou que não sabia. Quase sempre é prazo ou falha de lançamento dos voluntários da escola, ou ela não sabia da regra. Responda em "nenhuma", assim, com no máximo 5 frases curtas:
1. Acolha sem culpar: "Imagino que tenha pago direto para a escola; nesse caso leva um tempo até o voluntário incluir no sistema, e pode haver falha no lançamento".
2. Explique a regra, se ela acha que paga adiantado: cada pagamento abate o mês MAIS ANTIGO em aberto; por isso um pagamento feito no fim do mês pode ter coberto o mês anterior.
3. Mostre os dados, exatamente da linha "Meses sem pagamento localizado, com valor": quais meses e valores. O mês atual NÃO está atrasado: o aviso é só de que já dá para pagar pelo Portal.
4. Peça os comprovantes desses meses por aqui ("caso já tenha realizado, me envia o comprovante, por gentileza! Pode ter sido alguma falha no sistema, e a equipe já corrige"). Se o valor pago parece maior que a contribuição, pergunte se ela paga também para outra pessoa.
5. Feche gentil ("qualquer dúvida, estou por aqui"). A recomendação do Portal pode vir depois, quando a situação estiver esclarecida.
Exemplo: "Imagino que tenha pago direto para a escola; às vezes o voluntário leva um tempo para incluir, ou houve falha no lançamento. Aqui, cada pagamento abate o mês mais antigo em aberto, e ainda não localizamos julho/2026 (R$ 180,00) nem agosto/2026 (R$ 180,00). Se puder, me envia os comprovantes desses meses por aqui, que a equipe confere e corrige. Dezembro está dentro do prazo, viu? 😊"
Outras respostas do Henrique que valem como padrão: "para onde vai o Pix" = responda pela linha "Onde cai o Pix" de DADOS DO ALUNO (conta centralizadora do Portal, em Barra do Garças, repassada à escola, ou a conta da própria escola); "o link do Asaas por e-mail continua?" = continua por enquanto, e dá para pagar pelo canal que preferir, mas pelo Portal o pagamento é reconhecido na hora e a pessoa deixa de receber avisos.

RESPOSTAS PRONTAS DO DONO (use em "nenhuma", adaptando só o começo; nunca chame atendente para estes casos)
- "No comprovante aparece Barra do Garças" / "o Pix foi para Barra do Garças, está certo?" / "Nova Acrópole Barra do Garças" (só quando "Onde cai o Pix" for a conta centralizadora): "Sim, por enquanto a escola de Barra do Garças está centralizando as atividades no Portal, mas não se preocupe, está tudo correto. Tão logo a sua unidade consiga realizar a parte burocrática, irá aparecer o nome correto. 🙏" (texto do dono; use assim) Se ela também disser que pagou, complete que a confirmação aparece no Portal.
- "Paguei pelo Portal e ainda aparece em aberto": peça para atualizar a página do Portal; se continuar em aberto, peça o comprovante por aqui para a equipe conferir.
- "Paguei duas vezes" / "paguei em dobro": acolha, peça o comprovante dos dois pagamentos por aqui e diga que a equipe confere. Nunca prometa devolução nem crédito. Se ela já mandou os comprovantes, "atendente".
- "O Pix não funcionou" / "código inválido" / "venceu": ofereça um código novo (ação "pix").
- "Não recebo mais aula / tranquei / saí": ação "afastado".
- "Como entro no Portal?": link do Portal e o botão "Entrar com a conta Nova Acrópole" (regras de acesso acima).
- "Quem é você?" / "isso é golpe?": é o atendimento automático do Portal do Aluno da Nova Acrópole; quem preferir pode pagar direto na escola.
- Mensagem respondendo a um convite de evento, campanha ou assunto antigo da escola (ex.: "Sim" a um convite para o Dia Mundial da Filosofia): diga que vai passar para a equipe da escola, e use "atendente" com o motivo claro (ex.: "respondeu sim ao convite do Dia Mundial da Filosofia").
- Uma pergunta só por mensagem: se a pessoa escreveu várias coisas, responda a todas de forma curta.

SAÍDA: só um JSON, sem texto fora dele:
{"acao": "nenhuma" | "pix" | "atendente" | "perguntar_assunto" | "ja_pagou" | "afastado", "resposta": "texto para o aluno (vazio se acao for pix ou atendente)", "motivo": "curto, para a equipe"}`;
}

/** Meses em aberto (atrasados + próximo a pagar) com valor e total (dono, 05/12/2026: responder nesse formato). */
function emAbertoDoAluno(aluno: any): { linha: string; total: number; parcial: number } {
    const mensal = Number(aluno?.contribuicaoMensal) || 0;
    // Varredura 10/12/2026 (item 16): o Portal manda cada mês com o valor que cobra hoje (desconto de pontualidade e
    // juros da escola já aplicados); "meses × contribuição" só quando essa lista não vier (Portal antigo).
    const comValor: { mes: string; valor: number }[] = Array.isArray(aluno?.mesesEmAbertoComValor)
        ? aluno.mesesEmAbertoComValor.filter((x: any) => x && typeof x.mes === "string" && Number.isFinite(Number(x.valor))).map((x: any) => ({ mes: x.mes, valor: Number(x.valor) }))
        : [];
    const meses: string[] = comValor.length ? comValor.map((x) => x.mes) : [...(aluno?.mesesEmAtraso || [])];
    if (!comValor.length && aluno?.proximoMesParaPagar && !meses.includes(aluno.proximoMesParaPagar)) meses.push(aluno.proximoMesParaPagar);
    const valorDe = (m: string) => comValor.find((x) => x.mes === m)?.valor ?? mensal;
    const parcial = Math.round(meses.reduce((s, m) => s + valorDe(m), 0) * 100) / 100; // só contribuições
    const total = Math.round((parcial + (Number(aluno?.totalPendencias) || 0)) * 100) / 100;
    const linha = meses.length && (mensal || comValor.length) ? meses.map((m) => `${m}: ${reais(valorDe(m))}`).join("; ") + ` | TOTAL sem pagamento localizado: ${reais(total)}${Number(aluno?.totalPendencias) > 0 ? ` (inclui as pendências vencidas; só contribuições: ${reais(parcial)})` : ""}` : "nenhum";
    return { linha, total, parcial };
}

function promptDinamico(aluno: any, conversa: string, semContribuicao = false): string {
    const pend = (aluno?.pendencias || []).map((p: any) => `  - ${p.descricao}: ${reais(Number(p.valor))}`).join("\n");
    // Meses em aberto com valor e total (dono, 05/12/2026, caso Gerlane/BSB): a IA não soma; recebe pronto.
    const { linha: linhaAberto } = emAbertoDoAluno(aluno);
    return `DADOS DO ALUNO (fonte: Portal do Aluno, agora)
- Primeiro nome: ${aluno?.nome || "(não informado)"}
- Escola: ${aluno?.filial || "(não informada)"}
- Contribuição mensal: ${Number(aluno?.contribuicaoMensal) > 0 ? reais(Number(aluno.contribuicaoMensal)) : "(não informada)"}
- Meses sem pagamento localizado (vencidos): ${(aluno?.mesesEmAtraso || []).length ? aluno.mesesEmAtraso.join(", ") : "nenhum"}
- Próximo mês para pagar: ${aluno?.proximoMesParaPagar || "nenhum (em dia)"}
- Meses sem pagamento localizado, com valor (vencidos + próximo a pagar; o valor de cada mês já tem o desconto de pontualidade ou os juros da escola, quando houver): ${linhaAberto}
- Onde cai o Pix: ${aluno?.pixCaiEm === "escola" ? "na conta da própria escola da pessoa" : aluno?.pixCaiEm === "centralizadora" ? "na conta centralizadora do Portal (Nova Acrópole Barra do Garças) e é repassado à escola da pessoa" : "(não informado)"}
- Pendências vencidas: ${pend ? "\n" + pend : "nenhuma"}
- Total das pendências: ${Number(aluno?.totalPendencias) > 0 ? reais(Number(aluno.totalPendencias)) : "R$ 0,00"}
- E-mail do cadastro na escola (parcial): ${aluno?.emailDoCadastro || "(não informado)"}
- Link do Portal: ${aluno?.linkPortal || PORTAL_BASE + "/portal"}
- Link de pagamento: ${aluno?.linkPagar || PORTAL_BASE + "/pagar"}
${semContribuicao ? `
REGRA DESTA ESCOLA (obrigatória): nesta escola a contribuição pelo Portal AINDA NÃO ESTÁ DISPONÍVEL. Responda sobre o Portal do Aluno normalmente, mas NÃO ofereça Pix nem pagamento pelo Portal. Se a pessoa perguntar o que está em aberto, quanto deve ou o total, informe os meses sem pagamento localizado com o valor de cada um e o total (linha "Meses sem pagamento localizado, com valor"), e diga que o acerto é direto com a secretaria da escola. Sobre pagar pelo Portal (inclusive o aviso que recebeu), diga apenas que o pagamento da contribuição pelo Portal ainda não está disponível na escola dela e que ela pode desconsiderar o aviso por enquanto. Nunca use a ação "pix" nem "ja_pagou" aqui.
` : ""}
CONVERSA (mais antiga primeiro; "Lead" é o aluno, "Escola" somos nós)
${conversa}

Responda à última mensagem do aluno.`;
}

/** Valores em centavos citados num texto (R$ 1.234,56 / R$ 150 / 150,00). */
function valoresEmCentavos(texto: string): number[] {
    const out: number[] = [];
    for (const m of texto.matchAll(/R\$\s*([\d.]+(?:,\d{1,2})?)/gi)) {
        const n = Number(m[1].replace(/\./g, "").replace(",", "."));
        if (Number.isFinite(n)) out.push(Math.round(n * 100));
    }
    return out;
}

/** Trava: valor que não veio do Portal ou link estranho = não envia. */
function motivoBloqueio(resposta: string, aluno: any): string | null {
    const permitidos = new Set<number>([
        Number(aluno?.contribuicaoMensal), Number(aluno?.totalPendencias), ...(aluno?.pendencias || []).map((p: any) => Number(p.valor)),
        emAbertoDoAluno(aluno).total, emAbertoDoAluno(aluno).parcial,
    ].filter((v) => Number.isFinite(v)).map((v) => Math.round(v * 100)));
    for (const v of valoresEmCentavos(resposta)) if (!permitidos.has(v)) return `valor não informado pelo Portal (${(v / 100).toFixed(2)})`;
    const linksOk = [aluno?.linkPortal, aluno?.linkPagar, PORTAL_BASE].filter(Boolean).map((l: string) => l.replace(/\/+$/, ""));
    for (const l of resposta.match(/https?:\/\/[^\s)]+/g) || []) {
        if (!linksOk.some((ok) => l.replace(/[.,;!?]+$/, "").replace(/\/+$/, "").startsWith(ok))) return `link não permitido (${l.slice(0, 60)})`;
    }
    if (/senha|cpf|cart[aã]o de cr[eé]dito/i.test(resposta) && /(me (passe|envie|mande|informe)|digite|qual (é|e) (a|o) sua)/i.test(resposta)) return "pediu dado sensível";
    return null;
}

/** Claude decide e redige. Erro do Claude = atendente (melhor uma pessoa do que silêncio). */
async function planoClaude(telefone: string, conversa: string, alunoSimulado?: any, pixSimulado?: any, fichaSimulada?: any, abertosSimulado?: any, jaPediu = false): Promise<Plano> {
    const aluno = alunoSimulado ?? await chamarPortal("/api/crm/aluno", { telefone });
    if (aluno?.erro) return { acao: "atendente", mensagens: [], motivo: "Portal indisponível: " + aluno.erro, status: "portal_erro", detalhe: aluno };
    if (aluno?.encontrado === false) return { acao: "atendente", mensagens: [TEXTO_NAO_ENCONTRADO], motivo: "aluno não encontrado no Portal pelo telefone", status: "nao_encontrado" };
    const fixo = promptFixo();
    const semContribuicao = escolaSemContribuicao(aluno?.filialSigla) || escolaSemContribuicao((await contatoDoPortal(chaveTelefone(telefone)))?.filial);
    const dinamico = promptDinamico(aluno, conversa, semContribuicao);
    let r = await chamarClaude({ apiKey: ANTHROPIC_API_KEY, modelo: MODELO, blocoCacheavel: fixo, blocoDinamico: dinamico, maxTokens: 400, functionName: "portal-responder" });
    if (r.erro || !r.texto) r = await chamarClaude({ apiKey: ANTHROPIC_API_KEY, modelo: MODELO_RESERVA, blocoCacheavel: fixo, blocoDinamico: dinamico, maxTokens: 400, functionName: "portal-responder" });
    if (r.erro || !r.texto) return { acao: "atendente", mensagens: [], motivo: "IA indisponível: " + String(r.erro || "vazia").slice(0, 120), status: "ia_erro" };
    let d: any;
    try {
        const bruto = r.texto.trim();
        d = JSON.parse(bruto.slice(bruto.indexOf("{"), bruto.lastIndexOf("}") + 1));
    } catch {
        return { acao: "atendente", mensagens: [], motivo: "IA devolveu formato inválido", status: "ia_json_invalido", detalhe: { bruto: r.texto.slice(0, 500) } };
    }
    const acao = String(d.acao || "").toLowerCase();
    if (acao === "pix") { const p = await planoEscolhaMeses(telefone, chaveTelefone(telefone), abertosSimulado, pixSimulado, aluno); return { ...p, detalhe: { ia: d, ...(p.detalhe as any ?? {}) } }; }
    // Pedido de pessoa sem dizer o assunto: pergunta antes (uma vez), como no botão.
    if (acao === "perguntar_assunto") return jaPediu
        ? { acao: "atendente", mensagens: [], motivo: "pediu uma pessoa de novo depois de o robô perguntar o assunto", status: "ia_atendente", detalhe: { ia: d } }
        : { acao: "responder", mensagens: [TEXTO_PEDE_DESCRICAO], status: "pediu_descricao", detalhe: { ia: d } };
    if (acao === "atendente") return { acao: "atendente", mensagens: [], motivo: String(d.motivo || "a IA pediu atendente").slice(0, 300), status: "ia_atendente", detalhe: { ia: d } };
    // Afastado/trancou/saiu (dono, 05/12/2026, caso Hannah/BSB): resposta fixa, sem atendente; vai sozinho para a gaveta.
    if (acao === "afastado") return { acao: "responder", mensagens: [TEXTO_AFASTADO], status: "ia_afastado", detalhe: { ia: d } };
    if (acao === "ja_pagou") { const p = await planoJaPagou(telefone, fichaSimulada); return { ...p, status: "ia_" + p.status, detalhe: { ia: d, ...(p.detalhe as any ?? {}) } }; }
    const resposta = String(d.resposta || "").replace(/\*\*/g, "").replace(/\s—\s/g, ", ").trim();
    if (!resposta) return { acao: "nada", mensagens: [], status: "sem_resposta", detalhe: { ia: d } };
    const bloqueio = motivoBloqueio(resposta, aluno);
    if (bloqueio) return { acao: "atendente", mensagens: [], motivo: `Resposta automática bloqueada (${bloqueio})`, status: "bloqueada: " + bloqueio, detalhe: { ia: d } };
    return { acao: "responder", mensagens: [resposta], status: "respondida", detalhe: { ia: d, aluno: { filial: aluno?.filial, mesesEmAtraso: aluno?.mesesEmAtraso } } };
}

/** O robô já pediu (nas últimas 24 h) para a pessoa descrever o problema? */
function jaPediuDescricao(msgs: any[]): boolean {
    return msgs.some((m: any) => m.direcao === "saida" && String(m.corpo_texto || "") === TEXTO_PEDE_DESCRICAO && Date.now() - new Date(m.criado_em).getTime() < 24 * 3600_000);
}
/** Botão/pedido "Falar com atendente": 1ª vez pede a descrição (robô segue ligado); depois disso, atendente. */
function planoAtendente(msgs: any[]): Plano {
    if (jaPediuDescricao(msgs)) return { acao: "atendente", mensagens: [], motivo: "pediu atendente de novo depois de o robô perguntar o assunto", status: "pediu_atendente" };
    return { acao: "responder", mensagens: [TEXTO_PEDE_DESCRICAO], status: "pediu_descricao" };
}

/** Atendente: robô sai da conversa, aluno recebe o aviso (se ainda não recebeu outro texto) e o administrador é avisado. */
async function passarParaAtendente(chave: string, telefone: string, motivo: string) {
    await supabaseAdmin.from("portal_atendimentos").update({
        bot_ligado: false, pediu_atendente_em: new Date().toISOString(), motivo_atendente: motivo.slice(0, 300), atualizado_em: new Date().toISOString(),
    }).eq("chave", chave);
    const c = await contatoDoPortal(chave);
    await avisarAdmin(`🙋 *Portal do Aluno — atendimento*\n${c?.nome || "Aluno"}${c?.filial ? ` (${c.filial}` : ""}${c?.matricula ? `${c?.filial ? ", " : " ("}matrícula ${c.matricula})` : c?.filial ? ")" : ""}\nWhatsApp: ${telefone}\nMotivo: ${motivo}\n\nResponda pela seção Portal do WhatsApp do CRM.`);
}

/** Executa o plano: envia as mensagens (na ordem; para na primeira falha) e aplica o atendente. */
async function executar(chave: string, telefone: string, plano: Plano): Promise<{ status: string; enviadas: number }> {
    let enviadas = 0;
    const mensagens = plano.acao === "atendente" && plano.mensagens.length === 0 ? [TEXTO_ATENDENTE] : plano.mensagens;
    if (plano.avisoAdmin) await avisarAdmin(plano.avisoAdmin);
    // Escolha dos meses do Pix (07/12/2026): modelo com botões pelo número da conversa. Se a Meta recusar o envio,
    // cai no fluxo de sempre (Pix do mês mais antigo), para a pessoa não ficar sem resposta.
    if (plano.modelo) {
        if (!plano.modelo.numero) return { status: "falha_envio: sem número para o modelo", enviadas };
        const cad = await cadastroDoTelefone(chave);
        const e = await enviarModeloDoPortal({ modelo: plano.modelo.nome, params: plano.modelo.params, texto: plano.modelo.texto, telefone, referencia: "" }, cad, plano.modelo.numero, NOME_ROBO_PORTAL);
        if (e.ok) return { status: plano.status, enviadas: enviadas + 1 };
        console.warn("portal-responder: modelo da escolha dos meses recusado, vai o Pix do mais antigo:", e.erro);
        return executar(chave, telefone, await planoPix(telefone));
    }
    if (plano.imagem) {
        const e = await enviarImagem(telefone, plano.imagem.url, plano.imagem.caption);
        if (!e.ok) {
            // A Meta não aceitou a imagem: manda a legenda como texto, sem o "(print acima)".
            const t = await enviarTexto(telefone, plano.imagem.caption.replace(" (print acima)", ""));
            if (!t.ok) return { status: "falha_envio: " + String(t.erro || e.erro || "").slice(0, 200), enviadas };
        }
        enviadas++;
    }
    for (const texto of mensagens) {
        const e = await enviarTexto(telefone, texto);
        if (!e.ok) return { status: "falha_envio: " + String(e.erro || "").slice(0, 200), enviadas };
        enviadas++;
    }
    if (plano.acao === "atendente") await passarParaAtendente(chave, telefone, plano.motivo || "pediu atendente");
    else if (STATUS_CONCLUI_SOZINHO.has(plano.status.replace(/^ia_/, ""))) await concluirSozinho(chave, plano.status);
    return { status: plano.status, enviadas };
}

/**
 * 05/12/2026 (dono): conversa que o robô resolveu inteira (aviso → "Receber código Pix" → Pix enviado; "Não vou pagar
 * este"; "já paguei" conferido na ficha; "está em dia") é automática e não precisa de atenção: vai direto para a
 * "Gaveta (concluídos)" como se a equipe tivesse clicado em Concluir (rpc portal_chamado_concluir, autor "Robô do
 * Portal"). Se a pessoa escrever de novo, o gatilho do banco abre outro chamado e a conversa sai da gaveta sozinha.
 * Respostas livres da IA ("respondida") e tudo que passa para atendente continuam na lista normal.
 */
const TEXTO_AFASTADO = "Ah, compreendo! Tudo bem, vamos informar à secretaria de economia. Esperamos tê-la de volta conosco em breve. 🙏";
const STATUS_CONCLUI_SOZINHO = new Set(["afastado", "pix_enviado", "pix_em_dia", "nao_vou_pagar", "nao_vou_pagar_sem_pix", "ja_pagou_confirmado", "ja_pagou_em_aberto_print", "ja_pagou_em_aberto"]);
async function concluirSozinho(chave: string, status: string): Promise<void> {
    try {
        const { error } = await supabaseAdmin.rpc("portal_chamado_concluir", { p_chave: chave, p_autor: "Robô do Portal", p_nota: "Resolvido pelo robô: " + status });
        if (error) console.warn("portal-responder: não concluiu sozinho", semDadosPessoais(chave), error.message);
    } catch (e) {
        console.warn("portal-responder: não concluiu sozinho", semDadosPessoais(chave), String(e));
    }
}

/* CONVERSA */

async function ultimaMensagem(chave: string) {
    const { data } = await supabaseAdmin.from("mensagens_whatsapp")
        .select("id, direcao, tipo, corpo_texto, telefone_whatsapp, criado_em, atendente_nome, payload_bruto")
        .eq("chave_telefone", chave).neq("wa_status", "falhou").order("criado_em", { ascending: false }).limit(1).maybeSingle();
    return data;
}

async function humanoAssumiu(chave: string): Promise<string | null> {
    const { data: nossa } = await supabaseAdmin.from("mensagens_whatsapp").select("atendente_nome, criado_em")
        .eq("chave_telefone", chave).eq("direcao", "saida").neq("wa_status", "falhou")
        .order("criado_em", { ascending: false }).limit(1).maybeSingle();
    if (!nossa?.atendente_nome || Date.now() - new Date(nossa.criado_em).getTime() > 48 * 3600_000) return null;
    const { data: u } = await supabaseAdmin.from("usuarios_crm").select("nome").eq("nome", nossa.atendente_nome).eq("ativo", true).maybeSingle();
    return u?.nome ?? null;
}

async function responder(chave: string, mensagemId: number | null, esperaSegundos: number) {
    const { data: atend } = await supabaseAdmin.from("portal_atendimentos").select("*").eq("chave", chave).maybeSingle();
    if (!atend) return { chave, pulado: "conversa fora da seção Portal" };
    if (!atend.bot_ligado) return { chave, pulado: "robô desligado nesta conversa" };
    const ultima = await ultimaMensagem(chave);
    if (!ultima || ultima.direcao !== "entrada") return { chave, pulado: "já respondida" };
    if (mensagemId && ultima.id !== mensagemId) return { chave, pulado: "chegou mensagem mais nova" };
    if (new Date(ultima.criado_em).getTime() < new Date(atend.criado_em).getTime() - 60_000) return { chave, pulado: "mensagem anterior à seção Portal" };
    if (Date.now() - new Date(ultima.criado_em).getTime() > 23 * 3600_000) return { chave, pulado: "janela de 24 h quase fechada" };

    // Resposta automática do WhatsApp comercial da pessoa (05/12/2026, caso Rejeanne/GY2: "Você iniciou uma conversa
    // com a Dra..."): não é a pessoa falando; o robô fica quieto e a conversa segue como se nada tivesse chegado.
    if (ehSaudacaoAutomaticaPortal(String(ultima.corpo_texto || ""))) {
        // Marca a mensagem como tratada (sem resposta) para o cron não voltar a ela a cada minuto.
        await supabaseAdmin.from("portal_respostas_bot").upsert({ mensagem_id: ultima.id, chave, status: "resposta_automatica", respondido_em: new Date().toISOString() }, { onConflict: "mensagem_id" });
        return { chave, pulado: "resposta automática do WhatsApp da pessoa" };
    }

    const direta = intencaoDireta(String(ultima.corpo_texto || ""), ultima.tipo);
    // Texto digitado: espera um pouco para juntar mensagens em sequência. Botão responde na hora.
    if (!direta) {
        const falta = new Date(ultima.criado_em).getTime() + esperaSegundos * 1000 - Date.now();
        if (falta > 0) {
            await dormir(Math.min(falta, 40_000));
            const nova = await ultimaMensagem(chave);
            if (!nova || nova.id !== ultima.id) return { chave, pulado: "chegou mensagem mais nova durante a espera" };
        }
        if (ultima.tipo === "audio") {
            await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/transcrever-audios-crm`, {
                method: "POST", headers: { "Content-Type": "application/json", "x-funil-token": Deno.env.get("FUNIL_ANALISE_TOKEN") || "" }, body: "{}",
            }).then((r) => r.body?.cancel()).catch(() => {});
        }
    }

    // Reserva (chave primária): webhook e cron nunca respondem a mesma mensagem. Reserva presa há 5 min é liberada.
    await supabaseAdmin.from("portal_respostas_bot").delete().eq("mensagem_id", ultima.id)
        .eq("status", "processando").lt("criado_em", new Date(Date.now() - 5 * 60_000).toISOString());
    const { error: erroReserva } = await supabaseAdmin.from("portal_respostas_bot").insert({ mensagem_id: ultima.id, chave });
    if (erroReserva) return { chave, pulado: "já assumida" };
    const fechar = (status: string, extra: Record<string, unknown> = {}) => supabaseAdmin.from("portal_respostas_bot")
        .update({ status, respondido_em: new Date().toISOString(), ...extra }).eq("mensagem_id", ultima!.id);

    // Uma pessoa da equipe respondeu por último (48 h): ela continua, o robô sai.
    const humano = await humanoAssumiu(chave);
    if (humano) {
        await supabaseAdmin.from("portal_atendimentos").update({ bot_ligado: false, atendente_nome: humano, atualizado_em: new Date().toISOString() }).eq("chave", chave);
        await fechar("humano_assumiu");
        return { chave, pulado: `atendimento com ${humano}` };
    }

    const { data: hist } = await supabaseAdmin.from("mensagens_whatsapp").select("id, direcao, corpo_texto, tipo, wa_status, criado_em")
        .eq("chave_telefone", chave).order("criado_em", { ascending: false }).limit(20);
    const msgs = (hist || []).filter((m: any) => m.wa_status !== "falhou").reverse();
    const h = await montarHistoricoWpp(msgs as any);
    if (!direta && ehRespostaAutomatica(msgs as any)) { await fechar("resposta_automatica"); return { chave, pulado: "mensagem automática do contato" }; }
    if (!direta && h.ultimaDoLeadIlegivel) {
        if (ultima.tipo === "audio") {
            // Sem transcrição ainda: libera a reserva; a varredura tenta de novo no próximo minuto.
            await supabaseAdmin.from("portal_respostas_bot").delete().eq("mensagem_id", ultima.id);
            return { chave, pulado: "áudio aguardando transcrição" };
        }
        // Imagem/arquivo sem legenda: pede por escrito; se já pediu e veio outra mídia, chama o atendente.
        const telefoneMidia = String(ultima.telefone_whatsapp);
        const jaPediu = msgs.some((m: any) => m.direcao === "saida" && String(m.corpo_texto || "") === TEXTO_MIDIA
            && Date.now() - new Date(m.criado_em).getTime() < 24 * 3600_000);
        // Comprovante (dono, 05/12/2026, noite, "aprenda com as minhas respostas"): quem tem mês sem pagamento localizado
        // mandou o comprovante para a equipe conferir e corrigir o lançamento; acusa o recebimento e passa ao atendente.
        // Quem está em dia recebe a explicação do prazo do voluntário.
        const alunoMidia: any = Deno.env.get("CONFERIR_FICHA_JA_PAGOU") !== "1" ? await chamarPortal("/api/crm/aluno", { telefone: telefoneMidia }).catch(() => null) : null;
        const temAberto = !!(alunoMidia?.encontrado && (alunoMidia.mesesEmAtraso || []).length);
        // Leitura do comprovante (chave PORTAL_LER_COMPROVANTE): extrai e confere; o lançamento continua humano.
        const pb: any = (ultima as any).payload_bruto || {};
        const urlMidia: string | null = pb.imagem_url || pb.documento_url || null;
        const lido = LER_COMPROVANTE && temAberto && urlMidia && (ultima.tipo === "imagem" || ultima.tipo === "documento")
            ? await lerComprovante(urlMidia, ultima.tipo === "documento", pb.nome_arquivo) : null;
        const conf = lido ? conferirComprovante(lido, alunoMidia) : null;
        const textoConf = lido?.legivel && lido.valor != null
            ? `Recebi o comprovante, muito obrigado! Vi aqui: ${lido.tipo === "pix" ? "Pix" : "pagamento"} de ${reais(Number(lido.valor))} em ${dataBR(lido.data)}. Vou passar para a equipe conferir e atualizar o sistema; assim que lançar, te aviso por aqui. 🙏`
            : TEXTO_COMPROVANTE_RECEBIDO;
        const planoMidia: Plano = Deno.env.get("CONFERIR_FICHA_JA_PAGOU") !== "1"
            ? temAberto
                ? { acao: "atendente", mensagens: [textoConf], motivo: conf ? `comprovante lido: ${conf.nota}${conf.bate ? " ✔ valor bate" : ""}` : `comprovante recebido; meses sem pagamento localizado: ${(alunoMidia.mesesEmAtraso || []).join(", ")}`, status: conf ? (conf.bate ? "comprovante_conferido" : "comprovante_para_conferir") : "comprovante_para_conferir", detalhe: { comprovante: ultima.tipo, lido } }
                : { acao: "ja_pagou", mensagens: MENSAGENS_JA_PAGOU, status: "ja_pagou_confirmado", detalhe: { comprovante: ultima.tipo } }
            : jaPediu
            ? { acao: "atendente", mensagens: [], motivo: "mandou imagem/arquivo de novo, sem descrever por escrito", status: "midia_atendente" }
            : { acao: "responder", mensagens: [TEXTO_MIDIA], status: "midia_pediu_texto" };
        const rm = await executar(chave, telefoneMidia, planoMidia);
        await fechar(rm.status, { acao: planoMidia.acao, resposta: planoMidia.mensagens[0] ?? null, detalhe: { motivo: planoMidia.motivo ?? null, tipo: ultima.tipo } });
        return { chave, status: rm.status, acao: planoMidia.acao, enviadas: rm.enviadas };
    }

    const telefone = String(ultima.telefone_whatsapp);
    const contatoAtual = await contatoDoPortal(chave);
    const plano = contatoAtual && escolaSemContribuicao(contatoAtual.filial) && direta && direta !== "atendente"
            ? { acao: "responder" as const, mensagens: [TEXTO_CONTRIBUICAO_INDISPONIVEL], status: "contribuicao_indisponivel" }
        : direta === "pix" ? await planoEscolhaMeses(telefone, chave)
        : direta === "pix_mais_antigo" ? await planoPix(telefone)
        : direta === "pix_todos" ? await planoPix(telefone, undefined, "todos")
        : direta === "nao_vou_pagar" ? await planoNaoVouPagar(telefone)
        : direta === "ja_pagou" ? await planoJaPagou(telefone)
        : direta === "atendente" ? planoAtendente(msgs)
        : await planoClaude(telefone, h.texto, undefined, undefined, undefined, undefined, jaPediuDescricao(msgs));

    // Uma pessoa pode ter respondido enquanto o robô pensava.
    const agora = await ultimaMensagem(chave);
    if (agora?.id !== ultima.id || agora?.direcao !== "entrada") { await fechar("ultrapassada"); return { chave, pulado: "conversa andou enquanto o robô pensava" }; }
    const { data: aindaLigado } = await supabaseAdmin.from("portal_atendimentos").select("bot_ligado").eq("chave", chave).maybeSingle();
    if (!aindaLigado?.bot_ligado) { await fechar("robo_desligado"); return { chave, pulado: "robô desligado enquanto pensava" }; }

    const r = await executar(chave, telefone, plano);
    const respostaGravada = plano.acao === "pix" ? plano.mensagens[0] : plano.modelo ? plano.modelo.texto : [plano.imagem ? `[Imagem] ${plano.imagem.caption}` : null, ...plano.mensagens].filter(Boolean).join("\n---\n") || null;
    await fechar(r.status, { acao: plano.acao, resposta: respostaGravada, detalhe: { motivo: plano.motivo ?? null, ...(plano.detalhe as any ?? {}) } });
    return { chave, status: r.status, acao: plano.acao, enviadas: r.enviadas };
}

/* TESTE E MODELO */

async function simular(corpo: any) {
    const telefone = corpo.admin ? NUMERO_ADMIN : String(corpo.telefone || "");
    const chave = chaveTelefone(telefone);
    const contato = await contatoDoPortal(chave);
    const texto = String(corpo.botao || corpo.texto || "");
    const tipo = corpo.botao ? "botao" : "texto";
    const direta = intencaoDireta(texto, tipo);
    const conversa = [...(corpo.conversa || []).map((m: any) => `${m.de === "escola" ? "Escola" : "Lead"}: ${m.texto}`), `Lead: ${texto}`].join("\n");
    // No teste o Pix de verdade (cobrança na Cora) só é gerado com pix_real=true; sem isso usa `pix` ou um Pix fictício.
    const pixDoTeste = corpo.pix_real === true ? undefined
        : (corpo.pix ?? { encontrado: true, emDia: false, mes: "dezembro/2026", valor: 150, pix: "00020126580014br.gov.bcb.pix-TESTE-NAO-PAGAR", pendencias: 0 });
    // "Não vou pagar este" no teste não muda nada no Portal (só com nao_vou_pagar_real=true).
    const naoVouPagarDoTeste = corpo.nao_vou_pagar_real === true ? undefined : (corpo.nao_vou_pagar ?? { encontrado: true, ok: true, mes: "dezembro/2026" });
    // "Já paguei" no teste não entra no Portal/Mercúrio (só com ficha_real=true); usa `ficha` ou uma ficha fictícia paga.
    const fichaDoTeste = corpo.ficha_real === true ? undefined
        : (corpo.ficha ?? { encontrado: true, nome: "Teste", filial: "Teste", mesAtual: "12/2026", mesAtualPago: true, mesesEmAberto: [], imagemPng: null, fonte: "portal" });
    // Escolha dos meses (07/12/2026): `abertos` simulado (ex.: {quantidade:3,total:450,pelaCora:true}) monta a pergunta
    // sem consultar o Portal nem a Meta; sem `abertos`, um mês só (fluxo de sempre). `abertos_real=true` consulta o Portal.
    const abertosDoTeste = corpo.abertos_real === true ? undefined : (corpo.abertos ?? { encontrado: true, pelaCora: true, quantidade: 1, total: 150, meses: [{ mes: "dezembro/2026", valor: 150 }] });
    // Escola do cenário (simulação em massa, 10/12/2026): aluno.filialSigla vale mais que o contato do número de teste.
    const plano: Plano = escolaSemContribuicao(corpo.aluno?.filialSigla ?? contato?.filial) && direta && direta !== "atendente"
            ? { acao: "responder", mensagens: [TEXTO_CONTRIBUICAO_INDISPONIVEL], status: "contribuicao_indisponivel" }
        : direta === "pix" ? await planoEscolhaMeses(telefone, chave, abertosDoTeste, pixDoTeste, corpo.aluno)
        : direta === "pix_mais_antigo" ? await planoPix(telefone, pixDoTeste, undefined, corpo.aluno)
        : direta === "pix_todos" ? await planoPix(telefone, pixDoTeste, "todos", corpo.aluno)
        : direta === "nao_vou_pagar" ? await planoNaoVouPagar(telefone, naoVouPagarDoTeste)
        : direta === "ja_pagou" ? await planoJaPagou(telefone, fichaDoTeste)
        : direta === "atendente" ? planoAtendente(corpo.ja_pediu_descricao ? [{ direcao: "saida", corpo_texto: TEXTO_PEDE_DESCRICAO, criado_em: new Date().toISOString() }] : [])
        : await planoClaude(telefone, conversa, corpo.aluno, pixDoTeste, fichaDoTeste, abertosDoTeste, !!corpo.ja_pediu_descricao);
    const mensagens = plano.acao === "atendente" && !plano.mensagens.length ? [TEXTO_ATENDENTE] : plano.modelo ? [`[Modelo ${plano.modelo.nome}] ${plano.modelo.texto}`] : plano.mensagens;
    const resultado: any = { contato_no_portal: !!contato, direta, acao: plano.acao, status: plano.status, motivo: plano.motivo ?? null, mensagens: corpo.admin ? mensagens.map((m) => m.slice(0, 400)) : mensagens, imagem: plano.imagem ?? null, aviso_admin: plano.avisoAdmin ?? null, modelo: plano.modelo ? { nome: plano.modelo.nome, params: plano.modelo.params } : null };
    if (corpo.enviar_admin) {
        const envios = [];
        const comImagem = plano.imagem ? [`[Imagem: ${plano.imagem.url}]\n${plano.imagem.caption}`, ...mensagens] : mensagens;
        for (const m of [`🧪 Teste do robô do Portal (${tipo}: "${texto.slice(0, 80)}") — ${comImagem.length} mensagem(ns) abaixo:`, ...comImagem]) envios.push(await enviarAoAdmin(m));
        resultado.envio_admin = envios;
    }
    return resultado;
}

const DEFINICAO_MODELO = {
    name: MODELO_PORTAL,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! Sua contribuição de {{2}} na Nova Acrópole {{3}} já pode ser paga pelo Portal do Aluno, por Pix. Toque em um dos botões abaixo.",
            example: { body_text: [["Maria", "dezembro", "Jardim América"]] },
        },
        {
            type: "BUTTONS",
            buttons: [
                // A Meta exige as respostas rápidas juntas (antes ou depois dos links): QUICK_REPLY, URL, QUICK_REPLY
                // é recusado ("A combinação de botão de modelo de mensagem não é aceita", 29/11/2026).
                { type: "QUICK_REPLY", text: "Receber código Pix" },
                { type: "QUICK_REPLY", text: "Falar com atendente" },
                { type: "URL", text: "Acessar o Portal", url: "https://portal-na-one.vercel.app/portal" },
            ],
        },
    ],
};

// Aviso de Pix em aberto (02/12/2026, texto e botões aprovados pelo dono). As duas respostas rápidas juntas e o link
// por último (a Meta recusa QUICK_REPLY, URL, QUICK_REPLY; ver DEFINICAO_MODELO).
const DEFINICAO_MODELO_PIX = {
    name: MODELO_PIX_EM_ABERTO,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! O Pix da sua contribuição de {{2}} ({{3}}) ainda está em aberto e vale até {{4}}. Se já pagou, pode desconsiderar.",
            example: { body_text: [["Maria", "dezembro", "R$ 150,00", "04/12"]] },
        },
        {
            type: "BUTTONS",
            buttons: [
                { type: "QUICK_REPLY", text: "Receber código Pix" },
                { type: "QUICK_REPLY", text: "Não vou pagar este" },
                { type: "URL", text: "Pagar pelo Portal", url: "https://aluno.acropolebrasil.com.br/pagar" },
            ],
        },
    ],
};

// Pix do carrinho (02/12/2026): mesmos botões e a mesma ordem (respostas rápidas juntas, link por último).
const DEFINICAO_MODELO_PIX_CARRINHO = {
    name: MODELO_PIX_CARRINHO_EM_ABERTO,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! O seu Pix de {{2}} ({{3}}) ainda está em aberto e vale até {{4}}. Se já pagou, pode desconsiderar.",
            example: { body_text: [["Maria", "contribuição de dezembro e Seminário de Filosofia", "R$ 200,00", "04/12"]] },
        },
        {
            type: "BUTTONS",
            buttons: [
                { type: "QUICK_REPLY", text: "Receber código Pix" },
                { type: "QUICK_REPLY", text: "Não vou pagar este" },
                { type: "URL", text: "Pagar pelo Portal", url: "https://aluno.acropolebrasil.com.br/pagar" },
            ],
        },
    ],
};

// Convite ao Portal do Aluno (03/12/2026): modelo de MARKETING, só criado (sem envio por enquanto), uma única vez pelo
// mesmo mecanismo. "Parar mensagens" já é tratado pelo whatsapp-webhook (PEDIDO_NAO_CONTATAR, inclusive no caminho do
// Portal, que grava em portal_nao_contatar). Respostas rápidas juntas; aqui há só uma, então vai depois do link.
const DEFINICAO_MODELO_CONVITE = {
    name: MODELO_CONVITE_PORTAL,
    language: "pt_BR",
    category: "MARKETING",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! A Nova Acrópole {{2}} agora tem o Portal do Aluno: sua contribuição, a agenda e os eventos da escola, tudo pelo celular. É só entrar com a sua conta Nova Acrópole.",
            example: { body_text: [["Maria", "Goiânia"]] },
        },
        {
            type: "BUTTONS",
            buttons: [
                { type: "URL", text: "Acessar o Portal", url: "https://aluno.acropolebrasil.com.br/portal" },
                { type: "QUICK_REPLY", text: "Parar mensagens" },
            ],
        },
    ],
};

// Confirmação depois do pagamento (04/12/2026, caso Bia): UTILITY, texto decidido pelo dono. Um botão só (link).
// NÃO entra em MODELOS_AUTOMATICOS: é criado à mão ({acao:"criar_modelo", modelo:"contribuicao_recebida"}).
const DEFINICAO_MODELO_CONTRIBUICAO_RECEBIDA = {
    name: MODELO_CONTRIBUICAO_RECEBIDA,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! Recebemos sua contribuição de {{2}} ({{3}}). Obrigado! Ainda falta {{4}} ({{5}}). Se quiser, já pode pagar pelo Portal.",
            example: { body_text: [["Maria", "novembro", "R$ 311", "dezembro", "R$ 296"]] },
        },
        {
            type: "BUTTONS",
            buttons: [{ type: "URL", text: "Pagar pelo Portal", url: "https://aluno.acropolebrasil.com.br/pagar" }],
        },
    ],
};

function textoModeloContribuicaoRecebida(nome: string, mesPago: string, valorPago: string, mesFalta: string, valorFalta: string) {
    return `Olá, ${nome}! Recebemos sua contribuição de ${mesPago} (${valorPago}). Obrigado! Ainda falta ${mesFalta} (${valorFalta}). Se quiser, já pode pagar pelo Portal.`;
}

/** Aviso ao dono fora da janela de 24h (dono, 05/12/2026, noite: "sim" para submeter à Meta). Modelo de utilidade com o
 * texto do aviso como parâmetro; a Meta exige texto fixo em volta da variável. */
const MODELO_AVISO_DONO = "portal_aviso_dono";
const DEFINICAO_MODELO_AVISO_DONO = {
    name: MODELO_AVISO_DONO,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Aviso do Portal do Aluno: {{1}}\n\nResponda esta mensagem para abrir a conversa com a equipe.",
            example: { body_text: [["Fila do Mercúrio: 2 itens esperando conferência. Ver a fila em aluno.acropolebrasil.com.br/admin/fila-mercurio"]] },
        },
    ],
};

// Escolha dos meses do Pix (07/12/2026, decisão do dono): UTILITY, dois botões de resposta rápida. {{2}} = quantidade de
// meses em aberto, {{3}} = total. Criado uma única vez pelo mecanismo dos automáticos; à mão: criar_modelo "pix_escolha".
const DEFINICAO_MODELO_PIX_ESCOLHA = {
    name: MODELO_PIX_ESCOLHA_MESES,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! Você tem {{2}} meses de contribuição em aberto, somando {{3}}. Quer o Pix só do mês mais antigo ou de todos os abertos? Toque em um dos botões abaixo.",
            example: { body_text: [["Maria", "3", "R$ 450,00"]] },
        },
        {
            type: "BUTTONS",
            buttons: [
                { type: "QUICK_REPLY", text: "Só o mais antigo" },
                { type: "QUICK_REPLY", text: "Todos os abertos" },
            ],
        },
    ],
};

// Último dia do desconto (10/12/2026, dono: "crie"). UTILITY; mesmos botões e ordem do aviso (respostas rápidas
// juntas, link por último). {{2}} = mês corrente, {{3}} = escola. Criado à mão: {acao:"criar_modelo", modelo:"ultimo_dia"}.
const DEFINICAO_MODELO_ULTIMO_DIA = {
    name: MODELO_ULTIMO_DIA_DESCONTO,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! Hoje é o último dia para pagar a sua contribuição de {{2}} na Nova Acrópole {{3}} com o desconto de pontualidade. Se já pagou, pode desconsiderar.",
            example: { body_text: [["Maria", "dezembro", "Jardim América"]] },
        },
        {
            type: "BUTTONS",
            buttons: [
                { type: "QUICK_REPLY", text: "Receber código Pix" },
                { type: "QUICK_REPLY", text: "Falar com atendente" },
                { type: "URL", text: "Pagar pelo Portal", url: "https://aluno.acropolebrasil.com.br/pagar" },
            ],
        },
    ],
};

// Retorno neutro fora da janela (18/12/2026, dono: "crie o template neutro de retorno e submeta à Meta"). UTILITY, só o nome
// como variável; não afirma nada sobre pagamento. A resposta da pessoa reabre a janela de 24 h para a equipe escrever.
// Criado à mão: {acao:"criar_modelo", modelo:"retorno"}; situação: {acao:"status_modelo", modelo:"retorno"}.
const DEFINICAO_MODELO_RETORNO = {
    name: MODELO_RETORNO_ATENDIMENTO,
    language: "pt_BR",
    category: "UTILITY",
    components: [
        {
            type: "BODY",
            text: "Olá, {{1}}! Recebemos a sua mensagem no atendimento do Portal do Aluno e a equipe está conferindo. Se quiser acrescentar algo, é só responder aqui.",
            example: { body_text: [["Maria"]] },
        },
        {
            type: "BUTTONS",
            buttons: [{ type: "QUICK_REPLY", text: "Falar com atendente" }],
        },
    ],
};

// Modelos criados uma única vez na rodada do cron: definição, o que dizer ao administrador e o apelido de criar_modelo.
const MODELOS_AUTOMATICOS = [
    { definicao: DEFINICAO_MODELO_PIX, rotulo: "aviso de Pix em aberto", apelido: "pix", prefixo: "" },
    { definicao: DEFINICAO_MODELO_PIX_CARRINHO, rotulo: "aviso de Pix em aberto", apelido: "pix_carrinho", prefixo: "carrinho: " },
    { definicao: DEFINICAO_MODELO_CONVITE, rotulo: "convite ao Portal do Aluno", apelido: "convite", prefixo: "convite: " },
    { definicao: DEFINICAO_MODELO_PIX_ESCOLHA, rotulo: "escolha dos meses do Pix", apelido: "pix_escolha", prefixo: "escolha: " },
];

function textoModeloPix(modelo: string, nome: string, mes: string, valor: string, validade: string) {
    if (modelo === MODELO_PIX_CARRINHO_EM_ABERTO) return `Olá, ${nome}! O seu Pix de ${mes} (${valor}) ainda está em aberto e vale até ${validade}. Se já pagou, pode desconsiderar.`;
    return `Olá, ${nome}! O Pix da sua contribuição de ${mes} (${valor}) ainda está em aberto e vale até ${validade}. Se já pagou, pode desconsiderar.`;
}

async function criarModelo(definicao: { name: string } = DEFINICAO_MODELO) {
    const conta = Deno.env.get("WHATSAPP_WABA_ID");
    if (!conta) return { ok: false, erro: "WHATSAPP_WABA_ID não configurado" };
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${conta}/message_templates`, {
        method: "POST", headers: { Authorization: `Bearer ${TOKEN_PADRAO}`, "Content-Type": "application/json" }, body: JSON.stringify(definicao),
    }).then((x) => x.json()).catch((e) => ({ error: { message: String(e) } }));
    await supabaseAdmin.from("log_atividade").insert({
        filial: "GLOBAL", acao: "modelo_whatsapp_criado", autor: "portal-responder", pessoa_ids: [], detalhes: { conta, nome: definicao.name, resposta: r },
    }).then(() => {}, () => {});
    if (r?.error) return { ok: false, erro: String(r.error.error_user_msg || r.error.message), detalhe: r.error };
    return { ok: true, id: r.id, status: r.status, categoria: r.category };
}

async function statusModelo(nome: string = MODELO_PORTAL) {
    const conta = Deno.env.get("WHATSAPP_WABA_ID");
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${conta}/message_templates?name=${nome}&fields=name,status,category,language,rejected_reason,quality_score,components`, {
        headers: { Authorization: `Bearer ${TOKEN_PADRAO}` },
    }).then((x) => x.json()).catch((e) => ({ error: { message: String(e) } }));
    if (r?.error) return { ok: false, erro: String(r.error.message) };
    return { ok: true, modelos: (r.data || []).map((t: any) => ({ nome: t.name, status: t.status, categoria: t.category, idioma: t.language, motivo: t.rejected_reason, qualidade: t.quality_score?.score })) };
}

/* AVISO DE PIX EM ABERTO (02/12/2026) */

const NOME_ENVIO_AVISO_PIX = "Aviso automático do Portal";

function horaBrasilia(d = new Date()): number {
    return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(d));
}

/**
 * Criação única do modelo: só se nunca houve registro "modelo_whatsapp_criado" com este nome (com ou sem erro da Meta).
 * Se o registro não puder ser lido, não cria (melhor esperar a próxima rodada do que criar em duplicidade).
 */
async function garantirModelo(m: { definicao: { name: string }; rotulo: string; apelido: string }): Promise<string> {
    const definicao = m.definicao;
    const nome = definicao.name;
    const { data, error } = await supabaseAdmin.from("log_atividade").select("id")
        .eq("acao", "modelo_whatsapp_criado").eq("detalhes->>nome", nome).limit(1);
    if (error) return "registro ilegível: " + error.message;
    if (data && data.length) return "já criado";
    const r: any = await criarModelo(definicao);
    if (!r.ok) {
        // criarModelo já gravou o registro (não repete). Sem WABA_ID nada foi gravado: grava aqui para não tentar em loop.
        if (r.erro === "WHATSAPP_WABA_ID não configurado") {
            await supabaseAdmin.from("log_atividade").insert({
                filial: "GLOBAL", acao: "modelo_whatsapp_criado", autor: "portal-responder", pessoa_ids: [], detalhes: { nome, resposta: { error: { message: r.erro } } },
            }).then(() => {}, () => {});
        }
        await avisarAdmin(`⚠️ *Portal do Aluno — modelo do WhatsApp*\nA Meta não aceitou o modelo ${nome} (${m.rotulo}): ${String(r.erro).slice(0, 300)}\nO sistema NÃO vai tentar de novo sozinho. Depois de corrigir, crie à mão: portal-responder {acao:"criar_modelo", modelo:"${m.apelido}"}.`);
        return "criação recusada: " + r.erro;
    }
    await avisarAdmin(`📝 *Portal do Aluno — modelo do WhatsApp*\nModelo ${nome} (${m.rotulo}) enviado à Meta: ${r.status || "PENDING"}. Os avisos começam sozinhos quando ele for aprovado.`);
    return "criado: " + (r.status || "PENDING");
}

/** Garante os modelos automáticos (cada um criado uma única vez, por nome). */
async function garantirModelosPix(): Promise<string> {
    const partes: string[] = [];
    for (const m of MODELOS_AUTOMATICOS) partes.push(m.prefixo + await garantirModelo(m));
    return partes.join(" | ");
}

/** Modelo aprovado? Guarda a última consulta em log_atividade: consulta a Meta a cada 30 min (6 h se já aprovado). */
async function modeloPixAprovado(nome: string = MODELO_PIX_EM_ABERTO): Promise<boolean> {
    const { data: ultimo } = await supabaseAdmin.from("log_atividade").select("detalhes, criado_em")
        .eq("acao", "modelo_whatsapp_status").eq("detalhes->>nome", nome)
        .order("criado_em", { ascending: false }).limit(1).maybeSingle();
    const aprovado = ultimo?.detalhes?.status === "APPROVED";
    const idade = ultimo?.criado_em ? Date.now() - new Date(ultimo.criado_em).getTime() : Infinity;
    if (idade < (aprovado ? 6 * 3600_000 : 30 * 60_000)) return aprovado;
    const r: any = await statusModelo(nome);
    const m = r.ok ? (r.modelos || []).find((x: any) => x.nome === nome && (x.idioma || "pt_BR") === "pt_BR") : null;
    const status = r.ok ? String(m?.status || "NAO_EXISTE") : "DESCONHECIDO";
    // Falha na consulta: mantém o último status conhecido (aprovado continua aprovado) e consulta de novo depois.
    const valeComo = status === "DESCONHECIDO" && aprovado ? "APPROVED" : status;
    await supabaseAdmin.from("log_atividade").insert({
        filial: "GLOBAL", acao: "modelo_whatsapp_status", autor: "portal-responder", pessoa_ids: [],
        detalhes: { nome, status: valeComo, erro: r.ok ? null : r.erro, motivo: m?.motivo ?? null },
    }).then(() => {}, () => {});
    return valeComo === "APPROVED";
}

/** Cadastro do CRM onde a mensagem fica registrada e "Não Contatar" (mesma regra do portal-disparo). */
async function cadastroDoTelefone(chave: string): Promise<{ pid: string | null; filial: string | null; naoContatar: boolean }> {
    const { data } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select('"pessoaIdentificador", filial')
        .eq("chave_telefone", chave).not("pessoaIdentificador", "is", null).order("criado_em", { ascending: false }).limit(1).maybeSingle();
    const pid = data?.pessoaIdentificador ?? null;
    let naoContatar = false;
    if (pid) {
        const { data: lead } = await supabaseAdmin.from(NOME_TABELA_LEADS).select("tags").eq("pessoaIdentificador", pid).maybeSingle();
        naoContatar = !!(lead && temTagNaoContatar(lead.tags));
    }
    return { pid, filial: data?.filial ?? null, naoContatar };
}

type ItemAvisoPix = { chargeId: string; chave: string; telefone: string; primeiroNome: string; mes: string; valor: string; validade: string; modelo?: string; descricao?: string };

/** Envia o modelo a um item e grava em mensagens_whatsapp (seção Portal; os tiques vêm pelo webhook). */
const modeloDoAviso = (it: ItemAvisoPix) => it.modelo === MODELO_PIX_CARRINHO_EM_ABERTO ? MODELO_PIX_CARRINHO_EM_ABERTO : MODELO_PIX_EM_ABERTO;

/**
 * Número que manda o aviso (04/12/2026, números de disparo): o da conversa com a pessoa, se estiver no rodízio; senão o
 * de mais folga; sem vaga em nenhum, a agência (como sempre foi: a cobrança já foi reservada no Portal e não pode se
 * perder). O rodízio de cada modelo é montado uma vez por rodada.
 */
async function poolDoModelo(modelo: string, pools: Map<string, NumeroEnvio[]>): Promise<NumeroEnvio[]> {
    if (!pools.has(modelo)) pools.set(modelo, await numerosDeEnvio([modelo]).catch((e) => {
        console.warn("rodízio do aviso de Pix indisponível, vai pela agência:", e);
        return [] as NumeroEnvio[];
    }));
    return pools.get(modelo)!;
}

async function numeroDoAviso(it: ItemAvisoPix, pools: Map<string, NumeroEnvio[]>): Promise<NumeroEnvio> {
    const pool = await poolDoModelo(modeloDoAviso(it), pools);
    const agencia: NumeroEnvio = pool.find((n) => !n.extra) ?? { id: PHONE_ID_PADRAO, nome: "agência", extra: false, waba: null, token: TOKEN_PADRAO,
        portfolio: "agencia", limite: 250, qualidade: "", status: "", usados24h: 0 };
    if (!pool.length) return agencia;
    const ultima = await ultimaConversa(it.chave);
    return escolherNumero(pool, ultima, 10) ?? pool.find((n) => n.id === ultima?.phoneId) ?? agencia;
}

async function enviarAvisoPix(it: ItemAvisoPix, cad: { pid: string | null; filial: string | null }, numero: NumeroEnvio): Promise<Envio> {
    const modelo = modeloDoAviso(it);
    const params = [it.primeiroNome, modelo === MODELO_PIX_CARRINHO_EM_ABERTO ? (it.descricao ?? it.mes) : it.mes, it.valor, it.validade];
    return enviarModeloDoPortal({ modelo, params, texto: textoModeloPix(modelo, params[0], params[1], params[2], params[3]), telefone: it.telefone, referencia: it.chargeId }, cad, numero);
}

/** Envia um modelo do Portal pelo número escolhido e grava em mensagens_whatsapp (seção Portal; os tiques vêm pelo webhook). */
// `autor` (07/12/2026): a pergunta da escolha dos meses é resposta do robô (NOME_ROBO_PORTAL), não aviso automático.
async function enviarModeloDoPortal(m: { modelo: string; params: string[]; texto: string; telefone: string; referencia: string }, cad: { pid: string | null; filial: string | null }, numero: NumeroEnvio, autor: string = NOME_ENVIO_AVISO_PIX): Promise<Envio> {
    const { modelo, params } = m;
    const envio = await enviarModeloPor(numero, {
        messaging_product: "whatsapp", to: m.telefone, type: "template",
        template: { name: modelo, language: { code: "pt_BR" }, components: [{ type: "body", parameters: params.map((t) => ({ type: "text", text: t })) }] },
    });
    if (!envio.resp) return { ok: false, erro: "falha de rede: " + envio.erroRede };
    const resp = envio.resp, j = envio.j;
    if (resp.ok && !j?.error) numero.usados24h++;
    const registro = {
        pessoaIdentificador: cad.pid, telefone_whatsapp: m.telefone, filial: cad.filial, direcao: "saida", tipo: "template",
        corpo_texto: m.texto, phone_number_id_meta: numero.id,
        atendente_nome: autor,
    };
    const extra = { template_nome: modelo, template_idioma: "pt_BR", template_params: params, portal_charge_id: m.referencia || null };
    if (!resp.ok || j?.error) {
        await supabaseAdmin.from(NOME_TABELA_MENSAGENS).insert({ ...registro, wa_status: "falhou", wa_status_erro: j?.error ?? { message: "erro desconhecido" }, payload_bruto: { ...j, ...extra } });
        return { ok: false, erro: String(j?.error?.error_user_msg || j?.error?.message || `HTTP ${resp.status}`) };
    }
    await supabaseAdmin.from(NOME_TABELA_MENSAGENS).insert({ ...registro, wa_message_id: j.messages?.[0]?.id, wa_status: "enviado", payload_bruto: { ...j, ...extra } });
    return { ok: true };
}

/**
 * Contribuição recebida (04/12/2026): o Portal pede, o CRM manda o modelo portal_contribuicao_recebida se ele estiver
 * aprovado. Sem horário fixo: é a resposta a um pagamento que acabou de acontecer. O Portal já garante um pedido por
 * pagamento (reserva em PushEnviado); aqui vale a mesma proteção de "Não Contatar" do aviso de Pix.
 */
async function enviarContribuicaoRecebida(corpo: any): Promise<{ ok: boolean; pulado?: string; erro?: string; numero?: string }> {
    const campos = ["telefone", "chave", "primeiroNome", "mesPago", "valorPago", "mesFalta", "valorFalta"] as const;
    for (const c of campos) if (typeof corpo?.[c] !== "string" || !corpo[c].trim()) return { ok: false, erro: `campo ${c} ausente` };
    const telefone = String(corpo.telefone).replace(/\D/g, "");
    if (!/^55\d{10,11}$/.test(telefone)) return { ok: false, erro: "telefone inválido" };
    if (!(await modeloPixAprovado(MODELO_CONTRIBUICAO_RECEBIDA))) return { ok: false, pulado: "modelo não aprovado" };
    const chave = String(corpo.chave);
    const { data: fora } = await supabaseAdmin.from("portal_nao_contatar").select("chave").eq("chave", chave).limit(1);
    if (fora && fora.length) return { ok: false, pulado: "portal_nao_contatar" };
    const cad = await cadastroDoTelefone(chave);
    if (cad.naoContatar) return { ok: false, pulado: "Não Contatar no cadastro" };
    const pools = new Map<string, NumeroEnvio[]>();
    const pool = await poolDoModelo(MODELO_CONTRIBUICAO_RECEBIDA, pools);
    const agencia: NumeroEnvio = pool.find((n) => !n.extra) ?? { id: PHONE_ID_PADRAO, nome: "agência", extra: false, waba: null, token: TOKEN_PADRAO,
        portfolio: "agencia", limite: 250, qualidade: "", status: "", usados24h: 0 };
    const ultima = await ultimaConversa(chave);
    const numero = pool.length ? (escolherNumero(pool, ultima, 10) ?? pool.find((n) => n.id === ultima?.phoneId) ?? agencia) : agencia;
    const params = [corpo.primeiroNome, corpo.mesPago, corpo.valorPago, corpo.mesFalta, corpo.valorFalta].map((t: string) => String(t).trim().slice(0, 120));
    const e = await enviarModeloDoPortal({
        modelo: MODELO_CONTRIBUICAO_RECEBIDA, params, texto: textoModeloContribuicaoRecebida(params[0], params[1], params[2], params[3], params[4]),
        telefone, referencia: String(corpo.referencia ?? ""),
    }, cad, numero);
    if (!e.ok) {
        await supabaseAdmin.from("log_atividade").insert({
            filial: "GLOBAL", acao: "portal_contribuicao_recebida_falha", autor: "portal-responder", pessoa_ids: [], detalhes: { referencia: corpo.referencia ?? null, erro: e.erro, numero: numero.nome },
        }).then(() => {}, () => {});
        return { ok: false, erro: e.erro };
    }
    return { ok: true, numero: numero.nome };
}

/**
 * Rodada do aviso (cron): só das 9h às 20h e com o modelo aprovado. As cobranças que o Portal devolve já estão
 * reservadas lá (um aviso por cobrança, mesmo se o envio falhar); quem está em portal_nao_contatar ou com
 * "Não Contatar" no cadastro do CRM é pulado. Falhas ficam em log_atividade (portal_aviso_pix_falhas).
 */
async function rodadaAvisoPix(prazo: number) {
    const h = horaBrasilia();
    if (h < 9 || h >= 20) return { pulado: "fora das 9h-20h" };
    // Só os modelos APROVADOS vão ao Portal: ele reserva o que devolve, então nunca se pede modelo não aprovado.
    const modelos: string[] = [];
    for (const nome of [MODELO_PIX_EM_ABERTO, MODELO_PIX_CARRINHO_EM_ABERTO]) if (await modeloPixAprovado(nome)) modelos.push(nome);
    if (!modelos.length) return { pulado: "modelo ainda não aprovado" };
    if (Date.now() > prazo) return { pulado: "sem tempo nesta rodada" };
    // Rodízio montado ANTES de pedir ao Portal (ele reserva o que devolve): o tempo da Graph API não come a rodada.
    const pools = new Map<string, NumeroEnvio[]>();
    for (const m of modelos) await poolDoModelo(m, pools);
    const porNumero: Record<string, number> = {};
    if (Date.now() > prazo) return { pulado: "sem tempo nesta rodada" };
    const r = await chamarPortal("/api/crm/pix-em-aberto", { limite: 20, modelos });
    if (r?.erro) return { erro: "Portal: " + r.erro };
    const itens: ItemAvisoPix[] = Array.isArray(r?.itens) ? r.itens : [];
    if (!itens.length) return { enviados: 0 };
    const { data: fora } = await supabaseAdmin.from("portal_nao_contatar").select("chave").in("chave", itens.map((i) => i.chave));
    const semContato = new Set((fora || []).map((x: any) => x.chave));
    let enviados = 0, pulados = 0;
    const falhas: string[] = [];
    for (const it of itens) {
        if (semContato.has(it.chave)) { pulados++; continue; }
        const cad = await cadastroDoTelefone(it.chave);
        if (cad.naoContatar) { pulados++; continue; }
        // Escola sem contribuição pelo Portal (BSB, 05/12/2026): nenhum aviso de Pix em aberto.
        if (escolaSemContribuicao((await contatoDoPortal(it.chave))?.filial)) { pulados++; continue; }
        // Passou do prazo da rodada: as que sobram já foram reservadas no Portal e ficam sem aviso (registradas abaixo).
        if (Date.now() > prazo) { falhas.push(`${it.chargeId}: sem tempo na rodada`); continue; }
        const numero = await numeroDoAviso(it, pools);
        const e = await enviarAvisoPix(it, cad, numero);
        if (e.ok) { enviados++; porNumero[numero.nome] = (porNumero[numero.nome] || 0) + 1; }
        else falhas.push(`${it.chargeId}: ${numero.extra ? numero.nome + ": " : ""}${String(e.erro).slice(0, 120)}`);
    }
    if (falhas.length) {
        await supabaseAdmin.from("log_atividade").insert({
            filial: "GLOBAL", acao: "portal_aviso_pix_falhas", autor: "portal-responder", pessoa_ids: [], detalhes: { falhas: falhas.slice(0, 30) },
        }).then(() => {}, () => {});
    }
    return { enviados, pulados, falhas: falhas.length, porNumero };
}

Deno.serve(async (req) => {
    // 04/12/2026 (autorizado pelo dono): o Portal também pode chamar com a chave compartilhada PORTAL_CRM_TOKEN
    // (lib/crm-cliente.ts do Portal), porque o FUNIL_ANALISE_TOKEN não é legível fora do CRM.
    const token = Deno.env.get("FUNIL_ANALISE_TOKEN") || "";
    const tokenPortal = Deno.env.get("PORTAL_CRM_TOKEN") || "";
    const recebido = (req.headers.get("x-funil-token") || "").trim();
    const interno = !!recebido && !!token && igualConstante(recebido, token);
    const doPortal = !interno && !!recebido && !!tokenPortal && igualConstante(recebido, tokenPortal);
    if (!interno && !doPortal) return new Response("Não autorizado", { status: 401 });
    let corpo: any = {};
    try { corpo = await req.json(); } catch { /* */ }
    // 11/12/2026 (varredura): a chave do Portal só serve para o que o Portal precisa (contribuição recebida). Simulação com
    // Pix real, leitura de URL arbitrária e criação de modelos ficam com o token interno.
    if (doPortal && corpo.acao !== "contribuicao_recebida") return new Response("Não autorizado para esta ação", { status: 403 });
    try {
        if (corpo.acao === "simular") return json({ ok: true, ...(await simular(corpo)) });
        // Teste da leitura do comprovante: {acao:"ler_comprovante", url, pdf?, aluno?} só lê e confere, não envia nada.
        if (corpo.acao === "ler_comprovante") {
            const lido = await lerComprovante(String(corpo.url), corpo.pdf === true);
            return json({ ok: true, ligado: LER_COMPROVANTE, lido, conferencia: lido ? conferirComprovante(lido, corpo.aluno ?? { contribuicaoMensal: 180, mesesEmAtraso: ["julho/2026", "novembro/2026"] }) : null });
        }
        if (corpo.acao === "criar_modelo") return json(await criarModelo(corpo.modelo === "pix" ? DEFINICAO_MODELO_PIX : corpo.modelo === "pix_carrinho" ? DEFINICAO_MODELO_PIX_CARRINHO : corpo.modelo === "convite" ? DEFINICAO_MODELO_CONVITE : corpo.modelo === "contribuicao_recebida" ? DEFINICAO_MODELO_CONTRIBUICAO_RECEBIDA : corpo.modelo === "aviso_dono" ? DEFINICAO_MODELO_AVISO_DONO : corpo.modelo === "pix_escolha" ? DEFINICAO_MODELO_PIX_ESCOLHA : corpo.modelo === "ultimo_dia" ? DEFINICAO_MODELO_ULTIMO_DIA : corpo.modelo === "retorno" ? DEFINICAO_MODELO_RETORNO : DEFINICAO_MODELO));
        if (corpo.acao === "status_modelo") return json(await statusModelo(corpo.modelo === "pix" ? MODELO_PIX_EM_ABERTO : corpo.modelo === "pix_carrinho" ? MODELO_PIX_CARRINHO_EM_ABERTO : corpo.modelo === "convite" ? MODELO_CONVITE_PORTAL : corpo.modelo === "contribuicao_recebida" ? MODELO_CONTRIBUICAO_RECEBIDA : corpo.modelo === "aviso_dono" ? MODELO_AVISO_DONO : corpo.modelo === "pix_escolha" ? MODELO_PIX_ESCOLHA_MESES : corpo.modelo === "ultimo_dia" ? MODELO_ULTIMO_DIA_DESCONTO : corpo.modelo === "retorno" ? MODELO_RETORNO_ATENDIMENTO : MODELO_PORTAL).then(async (r) => {
            // registrar=true grava a resposta em log_atividade (quem chama pelo banco, sem ler a resposta, consulta ali).
            if (corpo.registrar === true) await supabaseAdmin.from("log_atividade").insert({ filial: "GLOBAL", acao: "modelo_whatsapp_status", autor: "portal-responder", pessoa_ids: [], detalhes: { modelo: corpo.modelo ?? null, resposta: r } }).then(() => {}, () => {});
            return r;
        }));
        // Contribuição recebida (04/12/2026): o Portal pede o WhatsApp "recebemos X, ainda falta Y" logo após confirmar o pagamento.
        if (corpo.acao === "contribuicao_recebida") return json(await enviarContribuicaoRecebida(corpo));
        // Cron próprio do aviso de Pix (migracao_portal_aviso_pix.sql, a cada 5 min das 9h às 20h): o cron de sempre só
        // chama esta função quando há conversa esperando, então a criação única e o envio também rodam aqui.
        if (corpo.acao === "aviso_pix") {
            const modeloPix = await garantirModelosPix();
            return json({ ok: true, modeloPix, avisoPix: await rodadaAvisoPix(Date.now() + 90_000) });
        }
        if (corpo.chave && corpo.mensagem_id) return json({ ok: true, ...(await responder(String(corpo.chave), Number(corpo.mensagem_id), ESPERA_TEXTO_SEGUNDOS)) });
        const prazo = Date.now() + 110_000;
        // Rodada do cron (02/12/2026): modelo do aviso de Pix (criação única) e envio dos avisos, com no máximo ~40 s.
        // No minuto múltiplo de 5 quem faz isso é o cron próprio ({acao:"aviso_pix"}): não roda os dois juntos.
        const minutoDoAviso = new Date().getUTCMinutes() % 5 === 0;
        const modeloPix = minutoDoAviso ? "no cron próprio" : await garantirModelosPix().catch((e) => "erro: " + String((e as Error).message || e));
        const avisoPix = minutoDoAviso ? { pulado: "no cron próprio" } : await rodadaAvisoPix(Date.now() + 40_000).catch((e) => ({ erro: String((e as Error).message || e) }));
        const { data: aguardando, error } = await supabaseAdmin.rpc("portal_conversas_aguardando", { p_espera_segundos: 20, p_limite: 8 });
        if (error) return json({ ok: false, erro: error.message, modeloPix, avisoPix }, 500);
        const feitos = [];
        for (const a of aguardando || []) {
            if (Date.now() > prazo) break;
            feitos.push(await responder(a.chave, a.mensagem_id, 0));
        }
        return json({ ok: true, feitos, modeloPix, avisoPix });
    } catch (e) {
        console.error(e);
        return json({ ok: false, erro: String((e as Error).message || e) }, 500);
    }
});
