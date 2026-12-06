// Edge Function: dono-responder — responde perguntas do DONO do sistema pelo WhatsApp (06/12/2026, dono: "faça os dois").
//
// Chamada por whatsapp-webhook (via _shared/comandoAdmin.ts) quando a mensagem de TEXTO vem do número do admin
// (WHATSAPP_NUMERO_ADMIN) e não é uma palavra de confirmação ("SIM"). O modelo (Sonnet 5.5) lê a pergunta, consulta o
// Portal pela ferramenta `consultar_portal` (endpoint /api/crm/dono, SÓ LEITURA: fila do Mercúrio, margem da Aletheia,
// pagamentos, pessoa, repasses, avisos, rotinas) e responde ao dono pelo whatsapp-send (texto de sessão: o dono acabou
// de escrever, a janela de 24h está aberta).
//
// NUNCA executa ação: não lança, não transfere, não muda código. Mensagens que começam com "cc:" ou "claude:" são
// ordens para a sessão local do Claude Code (skill espera-whatsapp no repositório do Portal) e são só confirmadas aqui.
//
// Custo: 1 chamada por pergunta (mais 1 por consulta que o modelo fizer), registrado em ia_uso_tokens como
// "dono-responder". Modelo: DONO_MODELO_IA (padrão claude-sonnet-5-5).
// Deploy: npx supabase functions deploy dono-responder --no-verify-jwt --yes
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { chamarPortal } from "../_shared/portal.ts";

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY");
const MODELO = Deno.env.get("DONO_MODELO_IA") ?? "claude-sonnet-5-5";
const PREFIXO_SESSAO_LOCAL = /^\s*(cc|claude)\s*:/i;
const MAX_RODADAS = 6;

const FERRAMENTAS = [
    {
        name: "consultar_portal",
        description:
            "Consulta o Portal do Aluno (só leitura). consulta: 'fila' (fila do robô do Mercúrio: lançamentos parados e aguardando), 'margem' (margem da Aletheia a receber pela Cora, por filial), 'pagamentos' (pagamentos recebidos nos últimos N dias; use dias), 'pessoa' (cobranças e fila de um membro; use nome), 'repasses' (líquido que cada escola tem a receber da conta Cora), 'avisos' (avisos guardados para o resumo diário das 9h), 'rotinas' (última execução de cada rotina e falhas).",
        input_schema: {
            type: "object",
            properties: {
                consulta: { type: "string", enum: ["fila", "margem", "pagamentos", "pessoa", "repasses", "avisos", "rotinas"] },
                nome: { type: "string", description: "Parte do nome da pessoa (consulta 'pessoa')." },
                dias: { type: "integer", description: "Quantos dias para trás (consulta 'pagamentos'), 1 a 31." },
            },
            required: ["consulta"],
            additionalProperties: false,
        },
        strict: true,
    },
];

function sistema(): string {
    const hoje = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full", timeStyle: "short" });
    return [
        "Você é o assistente do dono do Portal do Aluno da Nova Acrópole (Brasil Norte) e da Aletheia, a empresa dele que faz o BPO financeiro das escolas.",
        `Agora: ${hoje} (Brasília).`,
        "Responda pelo WhatsApp: português, curto, direto, sem markdown pesado (no máximo *negrito* e listas com '-'). Valores em R$ no formato brasileiro.",
        "Use a ferramenta consultar_portal para qualquer dado; nunca invente número. Se a pergunta não é sobre o Portal, responda com o que souber em uma ou duas frases.",
        "Você NÃO executa ações (não lança no Mercúrio, não transfere, não altera código). Se pedirem uma ação, diga que só consulta e que ordens de código vão com o prefixo 'cc:' para a sessão local do Claude Code.",
        "Termos: 'fila' = fila do robô do Mercúrio; 'margem' = o que a Aletheia tem a receber; filiais por sigla (BSB, BGA, ACL, GYN...).",
    ].join("\n");
}

type Bloco = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown };

async function chamarModelo(mensagens: unknown[], functionName: string): Promise<{ content: Bloco[]; stop_reason: string } | { erro: string }> {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(60_000),
        headers: { "x-api-key": ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
            model: MODELO,
            max_tokens: 2000,
            output_config: { effort: "low" },
            system: [{ type: "text", text: sistema(), cache_control: { type: "ephemeral" } }],
            tools: FERRAMENTAS,
            messages: mensagens,
        }),
    });
    const texto = await resp.text();
    if (!resp.ok) return { erro: `Anthropic ${resp.status}: ${texto.slice(0, 300)}` };
    const data = JSON.parse(texto);
    if (data.usage) {
        supabaseAdmin.from("ia_uso_tokens").insert({
            function_name: functionName,
            modelo: MODELO,
            input_tokens: data.usage.input_tokens ?? 0,
            output_tokens: data.usage.output_tokens ?? 0,
            cache_creation_input_tokens: data.usage.cache_creation_input_tokens ?? 0,
            cache_read_input_tokens: data.usage.cache_read_input_tokens ?? 0,
        }).then(() => {}, (e: unknown) => console.warn("[dono-responder] log de tokens:", e));
    }
    return { content: data.content ?? [], stop_reason: data.stop_reason ?? "end_turn" };
}

async function responderAoDono(telefone: string, texto: string): Promise<void> {
    const url = `${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-send`;
    const r = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "Content-Type": "application/json" },
        body: JSON.stringify({ telefoneWhatsapp: telefone, portal: true, tipo: "texto", texto, atendenteNome: "Portal", origemEnvio: "dono_responder" }),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d?.ok) console.warn("[dono-responder] whatsapp-send não enviou:", r.status, d?.erro);
}

/** Histórico curto da conversa do dono com o número do CRM (últimas 2 h), para perguntas encadeadas ("e por filial?"). */
async function historicoRecente(telefone: string): Promise<{ role: "user" | "assistant"; content: string }[]> {
    const desde = new Date(Date.now() - 2 * 3600_000).toISOString();
    const digitos = telefone.replace(/\D/g, "");
    const { data } = await supabaseAdmin
        .from("mensagens_whatsapp")
        .select("direcao, corpo_texto, criado_em, atendente_nome")
        .like("telefone_whatsapp", `%${digitos.slice(-8)}`)
        .gte("criado_em", desde)
        .order("criado_em", { ascending: false })
        .limit(12);
    const linhas = (data ?? []).reverse().filter((m: any) => m.corpo_texto && (m.direcao === "entrada" || m.atendente_nome === "Portal"));
    return linhas.map((m: any) => ({ role: m.direcao === "entrada" ? "user" as const : "assistant" as const, content: String(m.corpo_texto).slice(0, 1500) }));
}

Deno.serve(async (req) => {
    if (req.method !== "POST") return new Response("ok");
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.includes(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "__")) return Response.json({ ok: false, erro: "nao_autorizado" }, { status: 401 });
    const { telefone, texto } = (await req.json().catch(() => ({}))) as { telefone?: string; texto?: string };
    if (!telefone || !texto) return Response.json({ ok: false, erro: "parametros_faltando" }, { status: 400 });

    if (PREFIXO_SESSAO_LOCAL.test(texto)) {
        await responderAoDono(telefone, "📥 Ordem registrada para a sessão local do Claude Code. Ela executa quando o modo de espera estiver ligado no seu computador e responde aqui ao terminar.");
        return Response.json({ ok: true, encaminhado: "sessao_local" });
    }
    if (!ANTHROPIC_API_KEY) return Response.json({ ok: false, erro: "sem_anthropic_api_key" }, { status: 500 });

    const historico = await historicoRecente(telefone).catch(() => []);
    // A pergunta atual já está gravada em mensagens_whatsapp (o webhook grava antes de chamar); evita duplicar.
    const anteriores = historico.filter((h, i) => !(i === historico.length - 1 && h.role === "user" && h.content === texto));
    while (anteriores.length && anteriores[0].role !== "user") anteriores.shift(); // a conversa começa sempre pelo dono
    const mensagens: unknown[] = [...anteriores, { role: "user", content: texto }];

    let resposta = "";
    try {
        for (let rodada = 0; rodada < MAX_RODADAS; rodada++) {
            const r = await chamarModelo(mensagens, "dono-responder");
            if ("erro" in r) { resposta = `Não consegui consultar o modelo agora (${r.erro.slice(0, 120)}).`; break; }
            mensagens.push({ role: "assistant", content: r.content });
            const usos = r.content.filter((b) => b.type === "tool_use");
            if (r.stop_reason !== "tool_use" || !usos.length) {
                resposta = r.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
                break;
            }
            const resultados = [];
            for (const u of usos) {
                const entrada = (u.input ?? {}) as { consulta?: string; nome?: string; dias?: number };
                const d = await chamarPortal("/api/crm/dono", { consulta: entrada.consulta, nome: entrada.nome, dias: entrada.dias }, 50_000);
                resultados.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(d).slice(0, 12_000) });
            }
            mensagens.push({ role: "user", content: resultados });
        }
    } catch (e) {
        resposta = `Deu erro ao responder: ${String((e as Error).message || e).slice(0, 160)}`;
    }
    if (!resposta) resposta = "Não consegui montar a resposta. Tente perguntar de outro jeito.";
    await responderAoDono(telefone, resposta.slice(0, 3500));
    return Response.json({ ok: true });
});
