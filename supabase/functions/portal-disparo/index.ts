// Edge Function: portal-disparo — aviso de pagamento do Portal do Aluno pelo WhatsApp (30/11/2026).
//
// Envia o modelo portal_contribuicao_disponivel ("Olá, {{1}}! Sua contribuição de {{2}} na Nova Acrópole {{3}} já
// pode ser paga pelo Portal do Aluno, por Pix. Toque em um dos botões abaixo.") aos alunos ativos das escolas da
// cobrança pela Cora. {{2}} é o mês que o botão "Receber código Pix" cobra (o mais antigo em aberto, calculado pelo
// Portal). As respostas pelos botões são tratadas pelo portal-responder.
//
// Ações (corpo JSON, campo "acao"):
//   estado                 modelo na Meta (APPROVED/PENDING), limite/qualidade do número e vagas nas últimas 24 h.
//   preparar {filiais[], mesesMax?, somenteMembros?}  busca /api/crm/destinatarios no Portal, cria o disparo + itens
//                          (status preparado) e devolve contagens e as 5 primeiras linhas (só primeiro nome, mês e
//                          escola). somenteMembros=true (04/12/2026, decisão do dono: a campanha de pagamento vai só a
//                          membros) pede ao Portal &somenteMembros=1; os alunos do 1º nível vêm em excluidos.naoMembros
//                          (gravado no excluidos do disparo; a chave só existe quando o filtro foi usado).
//   iniciar {disparoId}    preparado/pausado -> enviando e chama o trabalhador na hora.
//   pausar / cancelar {disparoId}
//   trabalhar {simular?, disparoId?}  o trabalhador (cron a cada minuto). Com simular=true monta tudo e não envia
//                          nem muda nada (devolve os 3 primeiros envios com telefone mascarado).
//   teste_admin {enviar?}  um disparo só com o WhatsApp do administrador (WHATSAPP_NUMERO_ADMIN), com o nome/mês/
//                          escola dele no Portal. Envia de verdade só com enviar=true e o modelo APROVADO.
//
// Regras do trabalhador (ajuste do dono, 30/11/2026: "a quantidade não pode cair, são todos alunos"): envia entre 8h e
// 20h de Brasília no ritmo do disparo (padrão 60/min). Só três coisas param: (1) o limite de pessoas diferentes em 24 h
// do número (limite da Meta − reserva, contando campanhas e tudo mais): o que passar fica para depois, tenta de novo a
// cada 1 h; (2) qualidade VERMELHA: para até alguém retomar e avisa o administrador; (3) o botão Pausar/Cancelar.
// Qualidade amarela e taxa de erro NÃO param. Erro da conta na Meta (pagamento, velocidade, número fora do ar) devolve o
// item à fila e tenta de novo em 5-30 min, sem perder ninguém. Nunca manda o aviso do mesmo mês duas vezes para o mesmo
// telefone; pula quem pediu para não receber (lista portal_nao_contatar, gravada pelo webhook quando o aluno responde
// "sair", "parar", "não quero receber"...) e quem tem "Não Contatar" no cadastro do CRM. Cada envio é gravado em
// mensagens_whatsapp (aparece na seção Portal e os tiques vêm pelo webhook).
//
// Números de disparo (04/12/2026, pedido do usuário): os avisos são divididos entre o número da agência e os números de
// disparo liberados (whatsapp_conexoes.extra_campanhas, conectados, "Usar nos disparos" ligado e com o modelo APROVADO
// na conta deles), cada um com o limite do seu portfólio. Quem conversou nos últimos 7 dias por um número recebe por ele
// (_shared/numeros-disparo.ts). Qualidade vermelha ou erro da conta da AGÊNCIA continua parando o disparo como antes; um
// número de disparo com problema só sai do rodízio.
//
// Modelo do disparo (04/12/2026, decisão do dono: Goiânia Jardim América recebe o CONVITE na campanha de 05 a 10/12):
// preparar/estado/teste_admin aceitam modelo: "aviso" (padrão, portal_contribuicao_disponivel) ou "convite"
// (portal_aluno_convite, MARKETING: "Olá, {{1}}! A Nova Acrópole {{2}} agora tem o Portal do Aluno..." com os botões
// "Acessar o Portal" (URL fixa) e "Parar mensagens"). O modelo fica gravado em portal_disparos.modelo (coluna que já
// existia) e o trabalhador, o iniciar e o rodízio de números usam o modelo do disparo. No convite a lista vem de
// /api/crm/destinatarios?tipo=convite (só membros, sem filtros de contribuição, sem quem já entrou no Portal) e o
// "mes" do item é "convite": o índice único (chave, mes) impede mandar o convite duas vezes para o mesmo telefone.
//
// Lembrete do último dia do desconto (10/12/2026, dono: "crie"): modelo "ultimo_dia" (portal_ultimo_dia_desconto, UTILITY,
// mesmos botões do aviso). Usa a lista do aviso; só o mês corrente entra (mês atrasado não tem desconto); o "mes" do item
// leva o prefixo "ultimo_dia:", então quem já recebeu o aviso do mês pode receber este lembrete, uma vez só. Escolas sem
// desconto hoje e quem não tem desconto (HD, rubrica 318) são retirados ANTES do iniciar (conferência no Portal).
// Acesso: token interno (x-funil-token: cron/SQL) ou administrador do CRM com a senha (usuario + senhaHash, como
// whatsapp-modelos). Deploy: npx supabase functions deploy portal-disparo --no-verify-jwt --yes
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { supabaseAdmin, NOME_TABELA_LEADS, NOME_TABELA_MENSAGENS } from "../_shared/supabaseAdmin.ts";
import { chamarPortal, chaveTelefone, MODELO_CONVITE_PORTAL, MODELO_PORTAL, MODELO_ULTIMO_DIA_DESCONTO } from "../_shared/portal.ts";
import { GRAPH_VERSION, PHONE_ID_PADRAO, TOKEN_PADRAO } from "../_shared/whatsapp-numeros.ts";
import { temTagNaoContatar } from "../_shared/preferencia-contato.ts";
import { montarNumeroE164 } from "../_shared/telefone.ts";
import { enviarModeloPor, escolherNumero, numerosDeEnvio, resumoNumeros, ultimaConversa, vagasTotais, type NumeroEnvio } from "../_shared/numeros-disparo.ts";

const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const NOME_ENVIO = "Disparo do Portal";
const CUSTO_POR_MENSAGEM = 0.035; // estimativa (R$) da mensagem de utilidade
const CUSTO_CONVITE = 0.35; // estimativa (R$) da mensagem de MARKETING (hipótese: conferir na fatura da Meta)
const MES_CONVITE = "convite"; // "mes" dos itens do convite (o mesmo valor que o Portal devolve)
const HORA_INICIO = 8;
const HORA_FIM = 20;
// Erros da Meta que valem para a conta inteira (não para um telefone): param o disparo e o item volta à fila.
const ERROS_DA_CONTA = new Set([131042, 130429, 131048, 131031, 368, 190, 132001, 132015, 132016, 133010]);


function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mascarar = (t: string) => t.length > 6 ? t.slice(0, 4) + "*****" + t.slice(-2) : "***";
const reais = (v: number) => "R$ " + v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function textoDoModelo(nome: string, mes: string, escola: string) {
    return `Olá, ${nome}! Sua contribuição de ${mes} na Nova Acrópole ${escola} já pode ser paga pelo Portal do Aluno, por Pix. Toque em um dos botões abaixo.`;
}
/** Corpo do portal_aluno_convite (igual a DEFINICAO_MODELO_CONVITE do portal-responder). */
function textoDoConvite(nome: string, escola: string) {
    return `Olá, ${nome}! A Nova Acrópole ${escola} agora tem o Portal do Aluno: sua contribuição, a agenda e os eventos da escola, tudo pelo celular. É só entrar com a sua conta Nova Acrópole.`;
}

/** Corpo do portal_ultimo_dia_desconto (igual a DEFINICAO_MODELO_ULTIMO_DIA do portal-responder). */
function textoDoUltimoDia(nome: string, mes: string, escola: string) {
    return `Olá, ${nome}! Hoje é o último dia para pagar a sua contribuição de ${mes} na Nova Acrópole ${escola} com o desconto de pontualidade. Se já pagou, pode desconsiderar.`;
}

/** "aviso" (padrão), "convite" ou "ultimo_dia", vindo da tela ("modelo") ou do disparo gravado (nome do modelo na Meta). */
type TipoModelo = "aviso" | "convite" | "ultimo_dia";
const tipoDoPedido = (v: unknown): TipoModelo => v === "convite" || v === MODELO_CONVITE_PORTAL ? "convite"
    : v === "ultimo_dia" || v === MODELO_ULTIMO_DIA_DESCONTO ? "ultimo_dia" : "aviso";
const nomeDoModelo = (t: TipoModelo) => t === "convite" ? MODELO_CONVITE_PORTAL : t === "ultimo_dia" ? MODELO_ULTIMO_DIA_DESCONTO : MODELO_PORTAL;
// Último dia do desconto (10/12/2026, dono: "crie"): o "mes" do item leva o prefixo, para o índice único (chave, mes) e a
// trava de repetição valerem só entre lembretes do último dia (quem recebeu o aviso do mês pode receber o lembrete, uma vez).
const PREFIXO_ULTIMO_DIA = "ultimo_dia:";
const mesVisivel = (mes: string) => mes.startsWith(PREFIXO_ULTIMO_DIA) ? mes.slice(PREFIXO_ULTIMO_DIA.length) : mes;
const textoDoItem = (t: TipoModelo, nome: string, mes: string, escola: string) => t === "convite" ? textoDoConvite(nome, escola)
    : t === "ultimo_dia" ? textoDoUltimoDia(nome, mesVisivel(mes), escola) : textoDoModelo(nome, mes, escola);
const parametrosDoItem = (t: TipoModelo, nome: string, mes: string, escola: string) => t === "convite" ? [nome, escola] : [nome, mesVisivel(mes), escola];
/** Mês corrente no fuso de Brasília, no formato do Portal ("dezembro/2026"). */
function mesCorrente(): string {
    const nomes = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
    const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    return `${nomes[Number(hoje.slice(5, 7)) - 1]}/${hoje.slice(0, 4)}`;
}

function horaBrasilia(d = new Date()): number {
    return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(d));
}
/** Próximo instante às HORA_INICIO de Brasília (UTC−3). */
function proximaAbertura(): string {
    const agora = new Date();
    const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(agora);
    let alvo = new Date(`${hoje}T${String(HORA_INICIO).padStart(2, "0")}:00:00-03:00`);
    if (alvo <= agora) alvo = new Date(alvo.getTime() + 24 * 3600 * 1000);
    return alvo.toISOString();
}

async function adminValido(usuario: unknown, senhaHash: unknown): Promise<string | null> {
    if (typeof usuario !== "string" || typeof senhaHash !== "string" || !usuario || !/^[0-9a-f]{64}$/.test(senhaHash)) return null;
    const { data } = await supabaseAdmin.from("usuarios_crm").select("nome")
        .eq("nome", usuario).eq("senha_hash", senhaHash).eq("eh_admin", true).eq("ativo", true).maybeSingle();
    return data?.nome ?? null;
}

/* META: MODELO, LIMITE E QUALIDADE */

async function statusDoModelo(nome: string = MODELO_PORTAL): Promise<{ status: string; erro?: string }> {
    const conta = Deno.env.get("WHATSAPP_WABA_ID");
    if (!conta) return { status: "DESCONHECIDO", erro: "WHATSAPP_WABA_ID não configurado" };
    const r = await fetch(`${GRAPH}/${conta}/message_templates?name=${nome}&fields=name,status,language`, {
        headers: { Authorization: `Bearer ${TOKEN_PADRAO}` },
    }).then((x) => x.json()).catch((e) => ({ error: { message: String(e) } }));
    if (r?.error) return { status: "DESCONHECIDO", erro: String(r.error.message) };
    // Só o nome exato: a busca da Meta por nome é parcial, e outro modelo aprovado não pode liberar este.
    const m = (r.data || []).find((t: any) => t.name === nome && (t.language || "pt_BR") === "pt_BR") || (r.data || []).find((t: any) => t.name === nome);
    return { status: m?.status || "NAO_EXISTE" };
}

function limiteDoTier(tier: string | null): number {
    const t = String(tier || "").toUpperCase();
    if (/^\d+$/.test(t)) return Number(t);
    if (t.includes("UNLIMITED") || t.includes("100K")) return 100000;
    if (t.includes("10K")) return 10000;
    if (t.includes("2K")) return 2000;
    if (t.includes("1K")) return 1000;
    return 250;
}

type Saude = { qualidade: string; status: string; tier: string | null; limite: number; usados24h: number; reserva: number; vagas: number; fonte: string };

/** Limite e qualidade do número da agência: Graph API na hora; se falhar, a última leitura de whatsapp_saude_conta. */
async function saudeDoNumero(reserva: number): Promise<Saude> {
    let qualidade = "", status = "", tier: string | null = null, fonte = "graph";
    const r = await fetch(`${GRAPH}/${PHONE_ID_PADRAO}?fields=quality_rating,status,messaging_limit_tier`, {
        headers: { Authorization: `Bearer ${TOKEN_PADRAO}` },
    }).then((x) => x.json()).catch(() => null);
    if (r && !r.error) { qualidade = String(r.quality_rating || ""); status = String(r.status || ""); tier = r.messaging_limit_tier ?? null; }
    const novo = await fetch(`${GRAPH}/${PHONE_ID_PADRAO}?fields=whatsapp_business_manager_messaging_limit`, {
        headers: { Authorization: `Bearer ${TOKEN_PADRAO}` },
    }).then((x) => x.json()).catch(() => null);
    const v = novo && !novo.error ? novo.whatsapp_business_manager_messaging_limit : null;
    if (v != null) tier = typeof v === "string" ? v : String(v?.tier ?? v?.value ?? tier);
    if (!qualidade || !tier) {
        const { data } = await supabaseAdmin.from("whatsapp_saude_conta").select("quality_rating, status, messaging_limit_tier")
            .eq("phone_number_id", PHONE_ID_PADRAO).order("verificado_em", { ascending: false }).limit(1).maybeSingle();
        qualidade ||= String(data?.quality_rating || "");
        status ||= String(data?.status || "");
        tier ||= data?.messaging_limit_tier ?? null;
        fonte = "whatsapp_saude_conta";
    }
    const limite = limiteDoTier(tier);
    const { data: usados } = await supabaseAdmin.rpc("portal_disparo_iniciadas_24h", { p_phone: PHONE_ID_PADRAO });
    const usados24h = Number(usados || 0);
    return { qualidade: qualidade.toUpperCase(), status: status.toUpperCase(), tier, limite, usados24h, reserva, vagas: Math.max(0, limite - reserva - usados24h), fonte };
}

const qualidadeVermelha = (s: Saude) => ["RED", "LOW"].includes(s.qualidade);
const numeroForaDoAr = (s: Saude) => !!s.status && s.status !== "CONNECTED";

/** Aviso ao administrador (mesmo caminho do portal-responder: lembrete-scraper e CallMeBot, se configurado). */
async function avisarAdmin(texto: string): Promise<void> {
    await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/lembrete-scraper`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}` },
        body: JSON.stringify({ texto }),
    }).then((r) => r.body?.cancel()).catch(() => {});
    const fone = Deno.env.get("CALLMEBOT_PHONE"), chave = Deno.env.get("CALLMEBOT_APIKEY");
    if (fone && chave) {
        await fetch(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(fone)}&text=${encodeURIComponent(texto)}&apikey=${encodeURIComponent(chave)}`,
            { signal: AbortSignal.timeout(10000) }).then((r) => r.body?.cancel()).catch(() => {});
    }
}

/** Chaves que pediram para não receber mais mensagens do Portal (portal_nao_contatar). */
async function chavesSemContato(chaves: string[]): Promise<Set<string>> {
    const fora = new Set<string>();
    for (let i = 0; i < chaves.length; i += 300) {
        const { data } = await supabaseAdmin.from("portal_nao_contatar").select("chave").in("chave", chaves.slice(i, i + 300));
        for (const x of data || []) fora.add(x.chave);
    }
    return fora;
}

/* DISPARO */

async function contarItens(disparoId: number) {
    const { data } = await supabaseAdmin.rpc("portal_disparo_progresso", { p_id: disparoId });
    return data || {};
}

/** Atualiza os números do disparo (e os campos dados). Com `soSeEnviando`, não mexe em disparo pausado/cancelado no meio. */
async function atualizarDisparo(id: number, campos: Record<string, unknown>, soSeEnviando = false) {
    const p = await contarItens(id);
    let q = supabaseAdmin.from("portal_disparos").update({
        enviados: Number(p.enviados || 0), falhas: Number(p.falhas || 0), pulados: Number(p.pulados || 0),
        atualizado_em: new Date().toISOString(), ...campos,
    }).eq("id", id);
    if (soSeEnviando) q = q.eq("status", "enviando");
    await q;
    return p;
}

async function preparar(corpo: any, autor: string) {
    const filiais = (Array.isArray(corpo.filiais) ? corpo.filiais : []).map((f: unknown) => String(f).trim().toUpperCase()).filter((f: string) => /^[A-Z0-9]{2,5}$/.test(f));
    if (!filiais.length) return { ok: false, erro: "Escolha ao menos uma escola." };
    const tipo = tipoDoPedido(corpo.modelo);
    // Alto da Glória só responde (dono, 04/12/2026): a exceção vale só para o aviso de pagamento, não para o convite.
    if (tipo === "convite" && filiais.includes("ALT")) return { ok: false, erro: "Alto da Glória só responde: o convite não vai para essa escola (a exceção do dono vale só para o aviso de pagamento). Desmarque Alto da Glória." };
    const mesesMax = Number(corpo.mesesMax) > 0 ? `&mesesMax=${Number(corpo.mesesMax)}` : "";
    const somenteMembros = corpo.somenteMembros === true ? "&somenteMembros=1" : "";
    // Convite: o Portal já devolve só membros e não aplica filtros de contribuição (mesesMax/somenteMembros não valem).
    const filtros = tipo === "convite" ? "&tipo=convite" : `${mesesMax}${somenteMembros}`;
    const r = await chamarPortal(`/api/crm/destinatarios?filiais=${encodeURIComponent(filiais.join(","))}${filtros}`);
    if (r?.erro) return { ok: false, erro: String(r.erro) };
    const lista: any[] = Array.isArray(r.destinatarios) ? r.destinatarios : [];
    // Portal sem o modo convite (versão antiga no ar) devolveria a lista do aviso, com o mês: não deixa misturar.
    if (tipo === "convite" && lista.some((d) => d.mes !== MES_CONVITE)) return { ok: false, erro: "O Portal no ar ainda não tem a lista do convite (falta publicar a versão nova do Portal)." };
    const jaRecebeuTexto = tipo === "convite" ? "já recebeu o convite" : tipo === "ultimo_dia" ? "já recebeu o lembrete do último dia" : "já recebeu o aviso deste mês";
    // Último dia: o "mes" gravado leva o prefixo; só o mês corrente tem desconto (mês atrasado fica de fora).
    if (tipo === "ultimo_dia") for (const d of lista) d.mesOriginal = d.mes, d.mes = PREFIXO_ULTIMO_DIA + d.mes;
    const atual = mesCorrente();

    // Quem já recebeu o aviso do mesmo mês em outro disparo entra como pulado.
    const jaRecebeu = new Set<string>();
    const chaves = lista.map((d) => d.chave);
    for (let i = 0; i < chaves.length; i += 300) {
        const { data } = await supabaseAdmin.from("portal_disparo_itens").select("chave, mes")
            .in("chave", chaves.slice(i, i + 300)).eq("status", "enviado").eq("conta_repeticao", true);
        for (const x of data || []) jaRecebeu.add(`${x.chave}|${x.mes}`);
    }

    const pediuParaSair = await chavesSemContato(chaves);

    const { data: disparo, error } = await supabaseAdmin.from("portal_disparos").insert({
        criado_por: autor, filiais, modelo: nomeDoModelo(tipo), total: lista.length, excluidos: r.excluidos ?? null, por_filial: r.porFilial ?? null,
        ritmo_por_minuto: Math.min(120, Math.max(1, Number(corpo.ritmo) || 60)),
    }).select("id").single();
    if (error) return { ok: false, erro: error.message };
    const itens = lista.map((d) => {
        const repetido = jaRecebeu.has(`${d.chave}|${d.mes}`);
        const saiu = pediuParaSair.has(d.chave);
        const atrasado = tipo === "ultimo_dia" && d.mesOriginal !== atual;
        return {
            disparo_id: disparo.id, chave: d.chave, telefone: d.telefone, nome: d.primeiroNome, mes: d.mes, filial: d.filial,
            filial_nome: d.filialNome, matricula: d.matricula, status: repetido || saiu || atrasado ? "pulado" : "fila",
            erro: saiu ? "pediu para não receber mensagens" : repetido ? jaRecebeuTexto : atrasado ? "mês atrasado: sem desconto" : null,
        };
    });
    for (let i = 0; i < itens.length; i += 500) {
        const { error: e2 } = await supabaseAdmin.from("portal_disparo_itens").insert(itens.slice(i, i + 500));
        if (e2) { await supabaseAdmin.from("portal_disparos").delete().eq("id", disparo.id); return { ok: false, erro: e2.message }; }
    }
    const progresso = await atualizarDisparo(disparo.id, {});
    const naFila = Number(progresso.fila || 0);
    const porMes: Record<string, number> = {};
    for (const d of itens) if (d.status === "fila") porMes[d.mes] = (porMes[d.mes] || 0) + 1;
    return {
        ok: true, disparoId: disparo.id, total: itens.length, naFila,
        pediramParaSair: itens.filter((d) => d.erro === "pediu para não receber mensagens").length,
        jaRecebeu: itens.filter((d) => d.erro === jaRecebeuTexto).length,
        excluidos: r.excluidos, porFilial: r.porFilial, foraDoEscopo: r.foraDoEscopo, porMes: tipo === "convite" ? {} : porMes,
        modelo: tipo, nomeModelo: nomeDoModelo(tipo), custoPorMensagem: tipo === "convite" ? CUSTO_CONVITE : CUSTO_POR_MENSAGEM,
        custoEstimado: reais(naFila * (tipo === "convite" ? CUSTO_CONVITE : CUSTO_POR_MENSAGEM)),
        amostra: itens.filter((d) => d.status === "fila").slice(0, 5).map((d) => ({ nome: d.nome, mes: d.mes, escola: d.filial_nome, texto: textoDoItem(tipo, d.nome, d.mes, d.filial_nome) })),
    };
}

async function mudarStatus(id: number, de: string[], para: string, extra: Record<string, unknown> = {}) {
    const { data } = await supabaseAdmin.from("portal_disparos").update({ status: para, atualizado_em: new Date().toISOString(), ...extra })
        .eq("id", id).in("status", de).select("id, status").maybeSingle();
    return data;
}

async function iniciar(id: number) {
    // Nada começa com o modelo em análise: senão o disparo sairia sozinho no minuto em que a Meta aprovasse.
    const { data: disp } = await supabaseAdmin.from("portal_disparos").select("modelo").eq("id", id).maybeSingle();
    const nomeModelo = nomeDoModelo(tipoDoPedido(disp?.modelo));
    const modelo = await statusDoModelo(nomeModelo);
    if (modelo.status !== "APPROVED") return { ok: false, erro: `O modelo ${nomeModelo} ainda está ${modelo.status} na Meta. Só dá para iniciar depois de aprovado.` };
    const ok = await mudarStatus(id, ["preparado", "pausado"], "enviando", { motivo: null, retomar_em: null, iniciado_em: new Date().toISOString() });
    if (!ok) return { ok: false, erro: "Este disparo não pode ser iniciado (já terminou, foi cancelado ou já está enviando)." };
    // Chama o trabalhador agora (pelo banco, sem esperar); o cron segue a cada minuto.
    await supabaseAdmin.rpc("executar_portal_disparo", { p_corpo: { acao: "trabalhar", disparoId: id } }).then(() => {}, () => {});
    return { ok: true };
}

async function cancelar(id: number, autor: string) {
    const ok = await mudarStatus(id, ["preparado", "enviando", "pausado"], "cancelado", { motivo: `Cancelado por ${autor}.`, retomar_em: null, concluido_em: new Date().toISOString() });
    if (!ok) return { ok: false, erro: "Este disparo já terminou." };
    await supabaseAdmin.from("portal_disparo_itens").update({ status: "pulado", erro: "disparo cancelado" }).eq("disparo_id", id).eq("status", "fila");
    await atualizarDisparo(id, {});
    return { ok: true };
}

/* CAMPANHA PROGRAMADA (dono, 04/12/2026: "Programe") */
// Campanha de pagamento de 05 a 10/12/2026, sem o dono apertar "Iniciar" (exceção registrada em docs/DECISOES.md do
// Portal). Grupos em ordem; um grupo só começa quando o anterior terminou (concluído ou cancelado). Começa:
//   - na data dele (com qualquer vaga; o que não couber sai sozinho no dia seguinte pelo limite de 24 h); ou
//   - ANTES da data, se couber inteiro nas vagas de agora (antecipação: com os números novos aprovados, as vagas crescem); ou
//   - a partir de `parcialDesde`, com vaga parcial (só Brasília, Universitário e Jardim América podem ser divididos).
// Cada grupo é um disparo com criado_por = "campanha-dez:<n>". Para PARAR tudo: apagar o cron "portal-campanha-dez"
// (ou cancelar o disparo em andamento no CRM; o planejador não recria um grupo cancelado).
type GrupoCampanha = { n: number; filiais: string[]; modelo: TipoModelo; data: string; parcialDesde?: string };
const CAMPANHA_DEZ: GrupoCampanha[] = [
    { n: 1, filiais: ["BGA", "PER", "GAR", "CAT", "GY2", "STO", "ELD", "ALT"], modelo: "aviso", data: "2026-12-05" },
    { n: 2, filiais: ["RVD", "APS", "ASN"], modelo: "aviso", data: "2026-12-06" },
    { n: 3, filiais: ["ACL"], modelo: "aviso", data: "2026-12-07" },
    { n: 4, filiais: ["BSB"], modelo: "aviso", data: "2026-12-08", parcialDesde: "2026-12-07" },
    // 05/12/2026 (dono): grupos 1 a 4 saíram todos em 05/12 pela antecipação; GYN e JAM ficam para 09/12, SEM antecipação.
    { n: 5, filiais: ["GYN"], modelo: "aviso", data: "2026-12-09" },
    { n: 6, filiais: ["JAM"], modelo: "convite", data: "2026-12-09" },
];
const INICIO_CAMPANHA = "2026-12-05";
// Antecipação DESLIGADA (dono, 05/12/2026: a regra puxou os quatro primeiros grupos para o mesmo dia). Grupo só começa na data.
const ANTECIPAR = false;
const FIM_CAMPANHA = "2026-12-10";
const VAGA_MINIMA_PARCIAL = 30;
const marcaGrupo = (n: number) => `campanha-dez:${n}`;
const hojeBR = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const minutoBR = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", minute: "2-digit" }).format(new Date()));

async function apagarPreparado(id: number) {
    await supabaseAdmin.from("portal_disparo_itens").delete().eq("disparo_id", id);
    await supabaseAdmin.from("portal_disparos").delete().eq("id", id).eq("status", "preparado");
}

async function planejar(corpo: any) {
    const hoje = hojeBR();
    const hora = horaBrasilia();
    if (hoje < INICIO_CAMPANHA || hoje > FIM_CAMPANHA) return { ok: true, nada: `fora da campanha (${INICIO_CAMPANHA} a ${FIM_CAMPANHA})` };
    if (hora < HORA_INICIO || hora >= HORA_FIM - 1) return { ok: true, nada: "fora do horário" };
    for (const g of CAMPANHA_DEZ) {
        const { data: ds } = await supabaseAdmin.from("portal_disparos").select("id, status").eq("criado_por", marcaGrupo(g.n)).order("id", { ascending: false });
        const atual = (ds || [])[0];
        if (atual && ["concluido", "cancelado"].includes(atual.status)) continue;
        if (atual && ["enviando", "pausado"].includes(atual.status)) return { ok: true, aguardando: g.n, disparoId: atual.id, status: atual.status };
        if (atual && atual.status === "preparado") await apagarPreparado(Number(atual.id)); // sobra de tentativa anterior
        // g é o próximo grupo: decide se começa agora.
        const naData = hoje >= g.data;
        const podeParcial = !!g.parcialDesde && hoje >= g.parcialDesde;
        const nomeModelo = nomeDoModelo(g.modelo);
        const est: any = await estado({ modelo: g.modelo });
        const vagas = Number(est.saude?.vagas || 0);
        if (!naData && !ANTECIPAR) return { ok: true, esperando: g.n, vagas, motivo: `sem antecipação: começa em ${g.data}` };
        if (!naData) {
            if (vagas <= 0) return { ok: true, esperando: g.n, vagas };
            if (podeParcial && vagas < VAGA_MINIMA_PARCIAL) return { ok: true, esperando: g.n, vagas };
            if (!podeParcial && minutoBR() >= 10 && !corpo.forcarTentativa) return { ok: true, esperando: g.n, vagas, motivo: "antecipação tentada uma vez por hora" };
        }
        const prep: any = await preparar({ filiais: g.filiais, modelo: g.modelo, somenteMembros: true }, marcaGrupo(g.n));
        if (!prep.ok) {
            await avisarAdmin(`Campanha do Portal: o grupo ${g.n} (${g.filiais.join(", ")}) não pôde ser preparado: ${prep.erro}`);
            return { ok: false, grupo: g.n, erro: prep.erro };
        }
        const naFila = Number(prep.naFila || 0);
        if (!naData && !podeParcial && naFila > vagas) {
            await apagarPreparado(Number(prep.disparoId));
            return { ok: true, esperando: g.n, naFila, vagas, motivo: "não cabe inteiro antes da data" };
        }
        const ini: any = await iniciar(Number(prep.disparoId));
        if (!ini.ok) {
            await apagarPreparado(Number(prep.disparoId));
            return { ok: false, grupo: g.n, erro: ini.erro, modelo: nomeModelo };
        }
        await avisarAdmin(`Campanha do Portal: começou o grupo ${g.n} (${g.filiais.join(", ")}): ${naFila} pessoas, modelo ${nomeModelo}, ${vagas} vagas agora (disparo #${prep.disparoId}).`);
        return { ok: true, iniciado: g.n, disparoId: prep.disparoId, naFila, vagas };
    }
    return { ok: true, nada: "campanha concluída" };
}

/* ENVIO */

type Item = { id: number; chave: string; telefone: string; nome: string; mes: string; filial: string | null; filial_nome: string; conta_repeticao: boolean };

/** Cadastro do CRM onde a mensagem fica registrada (última mensagem com cadastro deste telefone), como o whatsapp-send. */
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

function corpoGraph(item: Item, tipo: TipoModelo) {
    return {
        messaging_product: "whatsapp",
        to: item.telefone,
        type: "template",
        template: {
            name: nomeDoModelo(tipo),
            language: { code: "pt_BR" },
            // Convite: os botões são fixos (URL sem variável e "Parar mensagens"); só o corpo leva parâmetros.
            components: [{ type: "body", parameters: parametrosDoItem(tipo, item.nome, item.mes, item.filial_nome).map((t) => ({ type: "text", text: t })) }],
        },
    };
}

type Resultado = { ok: true; wamid: string } | { ok: false; codigo: number | null; mensagem: string; daConta: boolean };

async function enviarItem(item: Item, numero: NumeroEnvio, tipo: TipoModelo): Promise<Resultado> {
    const cad = await cadastroDoTelefone(item.chave);
    const corpo = corpoGraph(item, tipo);
    const params = parametrosDoItem(tipo, item.nome, item.mes, item.filial_nome);
    const envio = await enviarModeloPor(numero, corpo, 30_000);
    if (!envio.resp) return { ok: false, codigo: null, mensagem: "falha de rede: " + envio.erroRede, daConta: true };
    const resp = envio.resp, j = envio.j;
    const registro = {
        pessoaIdentificador: cad.pid, telefone_whatsapp: item.telefone, filial: cad.filial, direcao: "saida", tipo: "template",
        corpo_texto: textoDoItem(tipo, item.nome, item.mes, item.filial_nome), phone_number_id_meta: numero.id,
        atendente_nome: NOME_ENVIO,
    };
    const extra = { template_nome: nomeDoModelo(tipo), template_idioma: "pt_BR", template_params: params, portal_disparo_item: item.id };
    if (!resp.ok || j?.error) {
        const codigo = Number(j?.error?.code) || null;
        await supabaseAdmin.from(NOME_TABELA_MENSAGENS).insert({ ...registro, wa_status: "falhou", wa_status_erro: j?.error ?? { message: "erro desconhecido" }, payload_bruto: { ...j, ...extra } });
        return { ok: false, codigo, mensagem: String(j?.error?.error_user_msg || j?.error?.message || `HTTP ${resp.status}`), daConta: codigo !== null && ERROS_DA_CONTA.has(codigo) };
    }
    const wamid = j.messages?.[0]?.id;
    await supabaseAdmin.from(NOME_TABELA_MENSAGENS).insert({ ...registro, wa_message_id: wamid, wa_status: "enviado", payload_bruto: { ...j, ...extra } });
    return { ok: true, wamid };
}

async function pausarAuto(id: number, motivo: string, retomarEm: string | null) {
    await atualizarDisparo(id, { status: "pausado", motivo, retomar_em: retomarEm, trabalhando_ate: null }, true);
    return { disparoId: id, pausado: motivo, retomarEm };
}

async function trabalhar(corpo: any) {
    const simular = corpo.simular === true;
    const agora = new Date().toISOString();
    // Pausas automáticas vencidas voltam a enviar.
    if (!simular) {
        await supabaseAdmin.from("portal_disparos").update({ status: "enviando", motivo: null, retomar_em: null, atualizado_em: agora })
            .eq("status", "pausado").not("retomar_em", "is", null).lte("retomar_em", agora);
    }
    let q = supabaseAdmin.from("portal_disparos").select("*").order("id");
    q = corpo.disparoId ? q.eq("id", Number(corpo.disparoId)) : q.eq("status", "enviando");
    if (!simular && corpo.disparoId) q = q.eq("status", "enviando");
    const { data: disparos } = await q;
    const resultados = [];
    for (const d of disparos || []) resultados.push(await trabalharDisparo(d, simular));
    return { ok: true, simular, resultados };
}

async function trabalharDisparo(d: any, simular: boolean) {
    const id = Number(d.id);
    if (!simular) {
        const { data: trava } = await supabaseAdmin.from("portal_disparos").update({ trabalhando_ate: new Date(Date.now() + 100_000).toISOString() })
            .eq("id", id).eq("status", "enviando").or(`trabalhando_ate.is.null,trabalhando_ate.lt.${new Date().toISOString()}`).select("id").maybeSingle();
        if (!trava) return { disparoId: id, ocupado: true };
    }
    const avisos: string[] = [];
    const tipo = tipoDoPedido(d.modelo);
    const nomeModelo = nomeDoModelo(tipo);
    try {
        const hora = horaBrasilia();
        if (!d.teste && (hora < HORA_INICIO || hora >= HORA_FIM)) {
            if (simular) avisos.push(`fora do horário (${HORA_INICIO}h-${HORA_FIM}h): o envio real esperaria até ${proximaAbertura()}`);
            else return await pausarAuto(id, `Fora do horário de envio (${HORA_INICIO}h às ${HORA_FIM}h). Volta sozinho às ${HORA_INICIO}h.`, proximaAbertura());
        }
        const modelo = await statusDoModelo(nomeModelo);
        if (modelo.status !== "APPROVED") {
            if (simular) avisos.push(`modelo ${nomeModelo} ${modelo.status}: o envio real pausaria e tentaria de novo em 30 min`);
            else return await pausarAuto(id, `O modelo ${nomeModelo} está ${modelo.status} na Meta. Tentando de novo em 30 min.`, new Date(Date.now() + 30 * 60_000).toISOString());
        }
        const saude = await saudeDoNumero(Number(d.reserva_limite ?? 10));
        if (qualidadeVermelha(saude)) {
            if (simular) avisos.push(`qualidade ${saude.qualidade}: o envio real pararia e avisaria o administrador`);
            else {
                await avisarAdmin(`ATENÇÃO: disparo do aviso do Portal #${id} PARADO. A qualidade do WhatsApp da agência ficou VERMELHA na Meta. Confira a conta antes de retomar (CRM > WhatsApp > Portal > Aviso de pagamento).`);
                return await pausarAuto(id, "Parado: qualidade do número VERMELHA na Meta. Confira a conta e clique em Retomar.", null);
            }
        }
        // Rodízio (04/12/2026): agência + números de disparo com o modelo aprovado. Agência fora do ar sai do rodízio.
        const pool = (await numerosDeEnvio([nomeModelo], { limite: saude.limite, qualidade: saude.qualidade, status: saude.status }))
            .filter((n) => n.extra || !numeroForaDoAr(saude));
        if (!pool.length) {
            if (simular) avisos.push(`número ${saude.status}: o envio real esperaria 30 min`);
            else return await pausarAuto(id, `O número está ${saude.status} na Meta e não há número de disparo liberado. Tentando de novo em 30 min.`, new Date(Date.now() + 30 * 60_000).toISOString());
        }
        const vagas = vagasTotais(pool, saude.reserva);
        if (vagas <= 0 && !d.teste) {
            const motivo = `Limite diário da Meta atingido em todos os números (${pool.map((n) => `${n.nome}: ${n.usados24h} de ${n.limite}`).join("; ")}; reserva ${saude.reserva}). Quem ficou na fila recebe depois, sozinho: tenta de novo a cada 1 h (em geral, no dia seguinte).`;
            if (simular) avisos.push(motivo);
            else return await pausarAuto(id, motivo, new Date(Date.now() + 3600_000).toISOString());
        }

        const ritmo = Math.min(120, Math.max(1, Number(d.ritmo_por_minuto) || 60));
        const lote = d.teste ? 1 : Math.min(ritmo, Math.max(simular ? ritmo : 0, vagas));
        // Busca um pouco mais que o lote: quem espera vaga no número da própria conversa não trava os outros.
        const { data: fila } = await supabaseAdmin.from("portal_disparo_itens")
            .select("id, chave, telefone, nome, mes, filial, filial_nome, conta_repeticao").eq("disparo_id", id).eq("status", "fila").order("id")
            .limit(d.teste ? 1 : Math.min(lote * 3, 360));
        const itens = (fila || []) as Item[];

        if (simular) {
            itens.splice(lote);
            let pulariam = 0;
            const exemplos = [];
            const sairam = await chavesSemContato(itens.map((x) => x.chave));
            for (const it of itens) {
                if (sairam.has(it.chave)) { pulariam++; continue; }
                const cad = await cadastroDoTelefone(it.chave);
                const { count } = await supabaseAdmin.from("portal_disparo_itens").select("id", { count: "exact", head: true })
                    .eq("chave", it.chave).eq("mes", it.mes).in("status", ["enviando", "enviado"]).eq("conta_repeticao", true);
                if (cad.naoContatar || (count || 0) > 0) { pulariam++; continue; }
                if (exemplos.length < 3) {
                    const numero = escolherNumero(pool, await ultimaConversa(it.chave), saude.reserva);
                    exemplos.push({ ...corpoGraph(it, tipo), to: mascarar(it.telefone), por: numero ? numero.nome : "esperaria vaga no número da conversa" });
                }
            }
            return { disparoId: id, simulado: true, avisos, saude, numeros: resumoNumeros(pool, saude.reserva), vagas, modelo: modelo.status,
                lote: itens.length, pulariam, enviaria: itens.length - pulariam, exemplos };
        }

        const intervalo = Math.floor(60_000 / ritmo);
        const prazo = Date.now() + 55_000;
        let enviados = 0, falhou = 0, pulados = 0, esperando = 0;
        for (const [n, it] of itens.entries()) {
            if (Date.now() > prazo || enviados + falhou >= lote || !pool.length) break;
            if (n > 0 && n % 10 === 0) {
                // Alguém pausou ou cancelou no meio da rodada: para aqui.
                const { data: atual } = await supabaseAdmin.from("portal_disparos").select("status").eq("id", id).single();
                if (atual?.status !== "enviando") break;
            }
            // Reserva o item. O índice único (chave, mês) recusa quem já recebeu o aviso deste mês em outro disparo.
            const { data: reservado, error: erroReserva } = await supabaseAdmin.from("portal_disparo_itens").update({ status: "enviando" })
                .eq("id", it.id).eq("status", "fila").select("id").maybeSingle();
            if (erroReserva) {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "pulado", erro: tipo === "convite" ? "já recebeu o convite" : tipo === "ultimo_dia" ? "já recebeu o lembrete do último dia" : "já recebeu o aviso deste mês" }).eq("id", it.id);
                pulados++; continue;
            }
            if (!reservado) continue;
            if ((await chavesSemContato([it.chave])).size) {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "pulado", erro: "pediu para não receber mensagens" }).eq("id", it.id);
                pulados++; continue;
            }
            const cad = await cadastroDoTelefone(it.chave);
            if (cad.naoContatar) {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "pulado", erro: "pedido de não contato no CRM" }).eq("id", it.id);
                pulados++; continue;
            }
            // Número que envia: o da conversa recente (espera vaga nele) ou o de mais folga. O teste sai mesmo sem vaga.
            const numero = escolherNumero(pool, await ultimaConversa(it.chave), saude.reserva) ?? (d.teste ? pool[0] : null);
            if (!numero) {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "fila" }).eq("id", it.id).eq("status", "enviando");
                esperando++; continue;
            }
            const inicio = Date.now();
            const r = await enviarItem(it, numero, tipo);
            if (r.ok) {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "enviado", wa_message_id: r.wamid, erro: null, enviado_em: new Date().toISOString() }).eq("id", it.id);
                numero.usados24h++;
                enviados++;
            } else if (r.daConta && numero.extra) {
                // Problema na conta de um número de disparo: ele sai do rodízio nesta rodada e o item volta à fila.
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "fila", erro: `${numero.nome}: ${r.codigo ?? ""} ${r.mensagem}`.trim() }).eq("id", it.id);
                pool.splice(pool.indexOf(numero), 1);
                avisos.push(`número ${numero.nome} fora nesta rodada: ${r.codigo ?? ""} ${r.mensagem}`);
            } else if (r.daConta) {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "fila", erro: `${r.codigo ?? ""} ${r.mensagem}`.trim() }).eq("id", it.id);
                // Problema da conta, não da pessoa: ninguém é perdido, o item volta à fila e o disparo tenta de novo sozinho.
                const minutos = r.codigo === 130429 ? 5 : 30;
                return await pausarAuto(id, `A Meta recusou por um problema da conta (erro ${r.codigo ?? "de rede"}: ${r.mensagem}). Ninguém foi perdido; tenta de novo em ${minutos} min.`,
                    new Date(Date.now() + minutos * 60_000).toISOString());
            } else {
                await supabaseAdmin.from("portal_disparo_itens").update({ status: "falhou", erro: `${r.codigo ?? ""} ${r.mensagem}`.trim(), enviado_em: new Date().toISOString() }).eq("id", it.id);
                falhou++;
            }
            const espera = intervalo - (Date.now() - inicio);
            if (espera > 0) await dormir(espera);
        }
        const p = await contarItens(id);
        const terminou = Number(p.fila || 0) === 0;
        await atualizarDisparo(id, terminou
            ? { status: "concluido", motivo: "Todos os avisos foram processados.", concluido_em: new Date().toISOString(), trabalhando_ate: null }
            : { trabalhando_ate: null }, true);
        return { disparoId: id, enviados, falhou, pulados, esperando, restam: Number(p.fila || 0), concluido: terminou, vagasAntes: vagas,
            numeros: resumoNumeros(pool, saude.reserva), avisos };
    } finally {
        if (!simular) await supabaseAdmin.from("portal_disparos").update({ trabalhando_ate: null }).eq("id", id).then(() => {}, () => {});
    }
}

/* TESTE COM O ADMINISTRADOR */

async function testeAdmin(corpo: any, autor: string) {
    const numero = (Deno.env.get("WHATSAPP_NUMERO_ADMIN") || "").replace(/\D/g, "");
    const chave = chaveTelefone(numero);
    if (!chave) return { ok: false, erro: "WHATSAPP_NUMERO_ADMIN não configurado." };
    const d = numero.startsWith("55") ? numero.slice(2) : numero;
    const telefone = montarNumeroE164(d.slice(0, 2), d.slice(2)) || numero;
    const aluno = await chamarPortal("/api/crm/aluno", { telefone });
    const nomes = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
    const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
    const mes = aluno?.proximoMesParaPagar || `${nomes[Number(hoje.slice(5, 7)) - 1]}/${hoje.slice(0, 4)}`;
    const escola = String(aluno?.filial || "Brasília").replace(/^Nova Acr[oó]pole\s*[-–—]?\s*/i, "");
    const nome = aluno?.nome || "Henrique";
    const tipo = tipoDoPedido(corpo.modelo);
    const mesItem = tipo === "convite" ? MES_CONVITE : mes;
    const modelo = await statusDoModelo(nomeDoModelo(tipo));
    const previa = { nome, mes: mesItem, escola, modeloNome: nomeDoModelo(tipo), texto: textoDoItem(tipo, nome, mes, escola), alunoEncontrado: !!aluno?.encontrado, modelo: modelo.status, telefone: mascarar(telefone) };
    if (corpo.enviar !== true) return { ok: true, enviado: false, previa, aviso: "Sem enviar=true só mostra a prévia." };
    if (modelo.status !== "APPROVED") return { ok: false, enviado: false, previa, erro: `Modelo ${modelo.status}: o teste real só sai com o modelo aprovado.` };
    const { data: disp, error } = await supabaseAdmin.from("portal_disparos").insert({
        criado_por: autor, filiais: [], modelo: nomeDoModelo(tipo), total: 1, teste: true, status: "enviando", iniciado_em: new Date().toISOString(), motivo: "Teste com o WhatsApp do administrador",
    }).select("*").single();
    if (error) return { ok: false, erro: error.message };
    await supabaseAdmin.from("portal_disparo_itens").insert({ disparo_id: disp.id, chave, telefone, nome, mes: mesItem, filial: null, filial_nome: escola, conta_repeticao: false });
    const r = await trabalharDisparo(disp, false);
    const { data: item } = await supabaseAdmin.from("portal_disparo_itens").select("status, wa_message_id, erro").eq("disparo_id", disp.id).single();
    return { ok: item?.status === "enviado", enviado: item?.status === "enviado", disparoId: disp.id, item: { status: item?.status, erro: item?.erro, temWamid: !!item?.wa_message_id }, previa, resultado: r };
}

async function estado(corpo: any) {
    const nomeModelo = nomeDoModelo(tipoDoPedido(corpo.modelo));
    const [modelo, saude] = await Promise.all([statusDoModelo(nomeModelo), saudeDoNumero(10)]);
    // saude = número da agência (como antes); vagas e numeros = rodízio com os números de disparo (04/12/2026).
    const pool = (await numerosDeEnvio([nomeModelo], { limite: saude.limite, qualidade: saude.qualidade, status: saude.status }))
        .filter((n) => n.extra || !numeroForaDoAr(saude));
    return { ok: true, modelo: modelo.status, nomeModelo, modeloErro: modelo.erro, saude: { ...saude, vagasAgencia: saude.vagas, vagas: vagasTotais(pool, saude.reserva) },
        numeros: resumoNumeros(pool, saude.reserva), custoPorMensagem: CUSTO_POR_MENSAGEM, horario: `${HORA_INICIO}h-${HORA_FIM}h` };
}

Deno.serve(async (req) => {
    const cors = handleCors(req);
    if (cors) return cors;
    if (req.method !== "POST") return json({ ok: false, erro: "Use POST." }, 405);
    let corpo: any = {};
    try { corpo = await req.json(); } catch { /* */ }
    const token = Deno.env.get("FUNIL_ANALISE_TOKEN");
    const interno = !!token && req.headers.get("x-funil-token") === token;
    const admin = interno ? null : await adminValido(corpo.usuario, corpo.senhaHash);
    if (!interno && !admin) return json({ ok: false, erro: "Só um administrador do CRM, com a senha, mexe no disparo do Portal." }, 403);
    const autor = admin || "sistema";
    try {
        const id = Number(corpo.disparoId) || 0;
        switch (corpo.acao) {
            case "estado": return json(await estado(corpo));
            case "preparar": return json(await preparar(corpo, autor));
            case "iniciar": return json(id ? await iniciar(id) : { ok: false, erro: "disparoId faltando" });
            case "pausar": {
                const ok = id && await mudarStatus(id, ["enviando", "pausado"], "pausado", { motivo: `Pausado por ${autor}.`, retomar_em: null });
                return json(ok ? { ok: true } : { ok: false, erro: "Este disparo não está enviando." });
            }
            case "cancelar": return json(id ? await cancelar(id, autor) : { ok: false, erro: "disparoId faltando" });
            case "trabalhar": return json(await trabalhar(corpo));
            case "teste_admin": return json(await testeAdmin(corpo, autor));
            case "planejar": return json(await planejar(corpo));
            default: return json({ ok: false, erro: "Ação desconhecida." }, 400);
        }
    } catch (e) {
        console.error(e);
        return json({ ok: false, erro: String((e as Error).message || e) }, 500);
    }
});
