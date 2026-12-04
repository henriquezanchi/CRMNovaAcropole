// Números que enviam os modelos automáticos do Portal (04/12/2026, pedido do usuário: dividir os envios entre o número
// da agência e os "números de disparo", que não pertencem a nenhuma escola).
//
// Um número de disparo é uma linha de whatsapp_conexoes com extra_campanhas = true (os novos, conectados pela seção
// "Números de disparo" de Gerenciar Filiais, usam a chave sintética filial = "disparo:<phone_number_id>"). Ele só entra
// no rodízio conectado, com token e com "Usar nos disparos" (usar_no_crm) ligado.
//
// O limite da Meta (pessoas diferentes que recebem modelo nosso em 24 h) é POR PORTFÓLIO: dois números no mesmo
// portfólio dividem o mesmo limite. Por isso as vagas são calculadas por portfólio (business_id).
//
// Conversa não troca de número: quem falou conosco (enviado ou recebido) nos últimos DIAS_CONVERSA_FIXA dias por um
// número que está no rodízio só recebe por esse número; se ele estiver sem vaga agora, o envio espera. Depois disso, o
// último número continua sendo o preferido quando tem vaga.
import { supabaseAdmin, NOME_TABELA_MENSAGENS } from "./supabaseAdmin.ts";
import { decifrarToken, GRAPH_VERSION, PHONE_ID_PADRAO, TOKEN_PADRAO } from "./whatsapp-numeros.ts";

export const PORTFOLIO_AGENCIA = Deno.env.get("WHATSAPP_BUSINESS_ID") || "1510384940854530";
export const DIAS_CONVERSA_FIXA = 7;

export type NumeroEnvio = {
    id: string;
    nome: string;
    extra: boolean;
    waba: string | null;
    token: string;
    portfolio: string;
    limite: number;
    qualidade: string; // GREEN, YELLOW, RED, UNKNOWN ou ""
    status: string; // CONNECTED, PENDING... ou "" (sem leitura)
    usados24h: number;
};

export function limiteDoTier(tier: string | null | undefined): number {
    const t = String(tier || "").toUpperCase();
    if (/^\d+$/.test(t)) return Number(t);
    if (t.includes("UNLIMITED") || t.includes("100K")) return 100000;
    if (t.includes("10K")) return 10000;
    if (t.includes("2K")) return 2000;
    if (t.includes("1K")) return 1000;
    return 250;
}

export const chaveModelo = (nome: string, idioma?: string | null) => `${nome}|${idioma || "pt_BR"}`;

/** Modelos APROVADOS de uma conta (nome|idioma). Erro da Meta = conjunto vazio (o número fica fora do rodízio). */
export async function modelosAprovadosDaConta(waba: string, token: string): Promise<Set<string>> {
    const aprovados = new Set<string>();
    let url = `https://graph.facebook.com/${GRAPH_VERSION}/${waba}/message_templates?fields=name,language,status&limit=200`;
    for (let i = 0; url && i < 10; i++) {
        const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
        const j = resp ? await resp.json().catch(() => ({})) : {};
        if (!resp?.ok) { console.warn("modelos da conta", waba, j?.error?.message || "sem resposta"); return aprovados; }
        for (const t of j.data || []) if (t.status === "APPROVED") aprovados.add(chaveModelo(t.name, t.language));
        url = j.paging?.next || "";
    }
    return aprovados;
}

/** Última leitura de whatsapp_saude_conta do número (cron a cada 30 min). */
export async function ultimaSaude(phoneId: string): Promise<{ limite: number; qualidade: string; status: string }> {
    const { data } = await supabaseAdmin.from("whatsapp_saude_conta")
        .select("messaging_limit_tier, quality_rating, status").eq("phone_number_id", phoneId)
        .order("verificado_em", { ascending: false }).limit(1).maybeSingle();
    return {
        limite: limiteDoTier(data?.messaging_limit_tier ?? null),
        qualidade: String(data?.quality_rating || "").toUpperCase(),
        status: String(data?.status || "").toUpperCase(),
    };
}

/** Pessoas diferentes que receberam modelo nosso por este número nas últimas 24 h (falha da Meta não conta). */
export async function iniciadas24h(phoneId: string): Promise<number> {
    const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const pessoas = new Set<string>();
    for (let de = 0; ; de += 1000) {
        let q = supabaseAdmin.from(NOME_TABELA_MENSAGENS).select('"pessoaIdentificador", telefone_whatsapp, wa_status')
            .eq("direcao", "saida").eq("tipo", "template").gte("criado_em", desde);
        // Linhas antigas sem número são da agência.
        q = phoneId === PHONE_ID_PADRAO ? q.or(`phone_number_id_meta.is.null,phone_number_id_meta.eq.${phoneId}`) : q.eq("phone_number_id_meta", phoneId);
        const { data, error } = await q.order("id").range(de, de + 999);
        if (error) throw new Error("falha_contar_envios: " + error.message);
        for (const m of data || []) if (m.wa_status !== "falhou") pessoas.add(String(m.pessoaIdentificador || m.telefone_whatsapp));
        if (!data || data.length < 1000) break;
    }
    return pessoas.size;
}

/**
 * Agência + números de disparo liberados que têm TODOS os `modelos` aprovados na conta deles. A agência entra sempre
 * (quem chama confere o modelo dela, como antes); `agencia` permite passar a leitura na hora da Graph API.
 * Números com qualidade vermelha ou fora do ar (status diferente de CONNECTED) ficam de fora.
 */
export async function numerosDeEnvio(modelos: string[], agencia?: { limite: number; qualidade: string; status: string }): Promise<NumeroEnvio[]> {
    const saudeAg = agencia ?? await ultimaSaude(PHONE_ID_PADRAO);
    const lista: NumeroEnvio[] = [{
        id: PHONE_ID_PADRAO, nome: "agência", extra: false, waba: Deno.env.get("WHATSAPP_WABA_ID") || null, token: TOKEN_PADRAO,
        portfolio: PORTFOLIO_AGENCIA, ...saudeAg, usados24h: await iniciadas24h(PHONE_ID_PADRAO),
    }];
    const { data, error } = await supabaseAdmin.from("whatsapp_conexoes")
        .select("phone_number_id, waba_id, business_id, numero_exibicao, token_cifrado, estado, usar_no_crm")
        .eq("extra_campanhas", true);
    if (error) { console.warn("números de disparo indisponíveis:", error.message); return lista; }
    for (const c of data || []) {
        if (c.estado !== "conectado" || !c.usar_no_crm || !c.token_cifrado) continue;
        const id = String(c.phone_number_id);
        let token: string;
        try { token = await decifrarToken(c.token_cifrado); } catch (e) { console.error("token do número de disparo não decifrou:", id, e); continue; }
        const saude = await ultimaSaude(id);
        if (["RED", "LOW"].includes(saude.qualidade) || (saude.status && saude.status !== "CONNECTED")) continue;
        const aprovados = await modelosAprovadosDaConta(String(c.waba_id), token);
        if (!modelos.every((m) => aprovados.has(chaveModelo(m)))) continue;
        lista.push({
            id, nome: c.numero_exibicao || id, extra: true, waba: String(c.waba_id), token,
            portfolio: c.business_id ? String(c.business_id) : `waba:${c.waba_id}`, ...saude, usados24h: await iniciadas24h(id),
        });
    }
    return lista;
}

/** Vagas do número agora: limite do portfólio − reserva − tudo o que os números do mesmo portfólio já usaram. */
export function vagasDoNumero(n: NumeroEnvio, pool: NumeroEnvio[], reserva: number): number {
    const usados = pool.filter((x) => x.portfolio === n.portfolio).reduce((t, x) => t + x.usados24h, 0);
    return Math.max(0, n.limite - reserva - usados);
}

/** Vagas somadas (cada portfólio conta uma vez). */
export function vagasTotais(pool: NumeroEnvio[], reserva: number): number {
    const vistos = new Set<string>();
    let total = 0;
    for (const n of pool) {
        if (vistos.has(n.portfolio)) continue;
        vistos.add(n.portfolio);
        total += vagasDoNumero(n, pool, reserva);
    }
    return total;
}

/** Número da última mensagem (enviada ou recebida) com este telefone. Mensagens antigas sem número são da agência. */
export async function ultimaConversa(chave: string): Promise<{ phoneId: string; em: string } | null> {
    const { data } = await supabaseAdmin.from(NOME_TABELA_MENSAGENS).select("phone_number_id_meta, criado_em, wa_status")
        .eq("chave_telefone", chave).or("wa_status.is.null,wa_status.neq.falhou")
        .order("criado_em", { ascending: false }).limit(1).maybeSingle();
    if (!data) return null;
    return { phoneId: String(data.phone_number_id_meta || PHONE_ID_PADRAO), em: String(data.criado_em) };
}

/**
 * Escolhe o número para um telefone. `null` = esperar (a conversa recente é de um número do rodízio que está sem vaga,
 * ou nenhum número tem vaga). Conversa recente com número que saiu do rodízio (desligado, sem o modelo): segue pelo
 * de mais folga.
 */
export function escolherNumero(pool: NumeroEnvio[], ultima: { phoneId: string; em: string } | null, reserva: number): NumeroEnvio | null {
    const daConversa = ultima ? pool.find((n) => n.id === ultima.phoneId) : undefined;
    if (daConversa) {
        if (vagasDoNumero(daConversa, pool, reserva) > 0) return daConversa;
        const recente = Date.now() - new Date(ultima!.em).getTime() < DIAS_CONVERSA_FIXA * 24 * 3600 * 1000;
        if (recente) return null;
    }
    const comVaga = pool.filter((n) => vagasDoNumero(n, pool, reserva) > 0)
        .sort((a, b) => vagasDoNumero(b, pool, reserva) / Math.max(1, b.limite) - vagasDoNumero(a, pool, reserva) / Math.max(1, a.limite));
    return comVaga[0] ?? null;
}

/** Envia um modelo pelo número escolhido (Graph API direta, como o portal-disparo sempre fez). */
export async function enviarModeloPor(n: NumeroEnvio, corpo: unknown, timeoutMs = 15_000): Promise<{ resp: Response | null; j: any; erroRede?: string }> {
    try {
        const resp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${n.id}/messages`, {
            method: "POST", headers: { Authorization: `Bearer ${n.token}`, "Content-Type": "application/json" },
            body: JSON.stringify(corpo), signal: AbortSignal.timeout(timeoutMs),
        });
        return { resp, j: await resp.json().catch(() => ({})) };
    } catch (e) {
        return { resp: null, j: null, erroRede: String(e) };
    }
}

/** Resumo para a tela (sem token). */
export function resumoNumeros(pool: NumeroEnvio[], reserva: number) {
    return pool.map((n) => ({ numero: n.nome, extra: n.extra, portfolio: n.portfolio, limite: n.limite, qualidade: n.qualidade || null,
        status: n.status || null, usados24h: n.usados24h, vagas: vagasDoNumero(n, pool, reserva) }));
}
