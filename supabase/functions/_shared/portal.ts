// Portal do Aluno (https://portal-na-one.vercel.app) — integração com o atendimento pelo WhatsApp (29/11/2026).
//
// O Portal expõe /api/crm/contatos, /api/crm/aluno e /api/crm/pix, autenticadas pelo cabeçalho x-portal-crm-token
// (segredos PORTAL_URL e PORTAL_CRM_TOKEN, iguais nos dois sistemas). A conversa é identificada pela chave do
// telefone (DDD + 8 últimos dígitos), a mesma regra de chaveTelefone() do Portal e de portal_chave_telefone() no banco.
import { supabaseAdmin } from "./supabaseAdmin.ts";

export const NOME_ROBO_PORTAL = "Robô do Portal";
export const MODELO_PORTAL = "portal_contribuicao_disponivel";
// Aviso de Pix da contribuição em aberto (02/12/2026): criado e enviado pelo portal-responder (rodada do cron).
export const MODELO_PIX_EM_ABERTO = "portal_pix_em_aberto";
// Aviso do Pix único do carrinho (contribuição + eventos), 02/12/2026.
export const MODELO_PIX_CARRINHO_EM_ABERTO = "portal_pix_carrinho_em_aberto";
// Convite ao Portal do Aluno (03/12/2026, MARKETING): só criado por enquanto, sem envio.
export const MODELO_CONVITE_PORTAL = "portal_aluno_convite";
// Confirmação depois do pagamento (04/12/2026, caso Bia): "Recebemos novembro; ainda falta dezembro". O PORTAL pede o
// envio ({acao:"contribuicao_recebida"} no portal-responder); sai só com o modelo aprovado. Criado à mão (criar_modelo).
export const MODELO_CONTRIBUICAO_RECEBIDA = "portal_contribuicao_recebida";
// Escolha dos meses do Pix (07/12/2026, decisão do dono): com mais de um mês em aberto, antes de gerar o Pix o robô
// pergunta "Só o mais antigo" ou "Todos os abertos" (dois botões). Criado uma única vez pelo portal-responder.
export const MODELO_PIX_ESCOLHA_MESES = "portal_pix_escolha_meses";
// Último dia do desconto de pontualidade (10/12/2026, dono: "crie"): UTILITY, mesmos botões do aviso. Enviado pelo
// portal-disparo (modelo "ultimo_dia"); criado à mão ({acao:"criar_modelo", modelo:"ultimo_dia"} no portal-responder).
export const MODELO_ULTIMO_DIA_DESCONTO = "portal_ultimo_dia_desconto";
// Retorno neutro fora da janela de 24 h (18/12/2026, dono: "crie o template neutro de retorno e submeta à Meta"): "recebemos sua
// mensagem, a equipe está conferindo". UTILITY, só {{1}} = nome. Permitido na seção Portal pelo whatsapp-send; criado à mão
// ({acao:"criar_modelo", modelo:"retorno"} no portal-responder).
export const MODELO_RETORNO_ATENDIMENTO = "portal_retorno_atendimento";

/** DDD + 8 últimos dígitos: casa número com e sem o 9º dígito e com ou sem o 55. */
export function chaveTelefone(t: string | null | undefined): string | null {
    let d = String(t ?? "").replace(/\D/g, "");
    if ((d.length === 12 || d.length === 13) && d.startsWith("55")) d = d.slice(2);
    if (d.length !== 10 && d.length !== 11) return null;
    return d.slice(0, 2) + d.slice(-8);
}

/** Contato do Portal pela chave (null = não é aluno do Portal). */
export async function contatoDoPortal(chave: string | null): Promise<{ chave: string; nome: string | null; matricula: string | null; filial: string | null; telefone: string | null } | null> {
    if (!chave) return null;
    const { data } = await supabaseAdmin.from("portal_contatos").select("chave, nome, matricula, filial, telefone").eq("chave", chave).maybeSingle();
    return data ?? null;
}

/** Matrícula de quem recebeu o último aviso do Portal neste telefone; senão, a do contato do Portal. */
export async function matriculaDoTelefone(telefone: string): Promise<string | null> {
    const chave = chaveTelefone(telefone);
    if (!chave) return null;
    const { data: item } = await supabaseAdmin.from("portal_disparo_itens").select("matricula, enviado_em")
        .eq("chave", chave).not("matricula", "is", null).not("enviado_em", "is", null).order("enviado_em", { ascending: false }).limit(1).maybeSingle();
    if (item?.matricula) return String(item.matricula);
    return (await contatoDoPortal(chave))?.matricula ?? null;
}

/** Chama uma rota /api/crm/* do Portal. Erro de rede ou HTTP vira { erro }. */
// `timeoutMs` (padrão 45 s): /api/crm/ficha entra no Mercúrio por robô e pode levar ~90 s (05/12/2026).
export async function chamarPortal(caminho: string, corpo?: unknown, timeoutMs = 45_000): Promise<any> {
    const base = (Deno.env.get("PORTAL_URL") || "https://portal-na-one.vercel.app").replace(/\/+$/, "");
    const token = Deno.env.get("PORTAL_CRM_TOKEN") || "";
    if (!token) return { erro: "PORTAL_CRM_TOKEN não configurado" };
    // Telefone com mais de uma pessoa (casal, família; 10/12/2026, caso Patricia/GAR): manda junto a matrícula de quem
    // recebeu o último aviso naquele número (ou a do contato do Portal). O Portal só usa quando o telefone é ambíguo.
    if (corpo && typeof corpo === "object" && (corpo as any).telefone && !(corpo as any).matricula) {
        const matricula = await matriculaDoTelefone(String((corpo as any).telefone)).catch(() => null);
        if (matricula) corpo = { ...(corpo as object), matricula };
    }
    try {
        const r = await fetch(`${base}${caminho}`, {
            method: corpo === undefined ? "GET" : "POST",
            headers: { "x-portal-crm-token": token, "Content-Type": "application/json" },
            body: corpo === undefined ? undefined : JSON.stringify(corpo),
            signal: AbortSignal.timeout(timeoutMs),
        });
        const texto = await r.text();
        let d: any = null;
        try { d = JSON.parse(texto); } catch { d = null; }
        if (!r.ok) return { erro: `Portal respondeu ${r.status}${d?.erro ? `: ${d.erro}` : ""}` };
        return d ?? { erro: "Resposta do Portal não é JSON" };
    } catch (e) {
        return { erro: "Portal fora do ar: " + String((e as Error).message || e) };
    }
}

/**
 * Quem mandou foi uma PESSOA da equipe (não um robô nem um disparo)? Usado para desligar o robô do Portal quando
 * alguém assume a conversa. Robôs gravam nomes como "Robô do Portal", "Assistente da campanha (IA)",
 * "Confirmação automática", "API", "WhatsApp da escola".
 */
export function envioDeHumano(atendenteNome: string | null | undefined, origemEnvio?: string | null): boolean {
    if (origemEnvio === "campanha" || origemEnvio === "aniversario") return false;
    const nome = String(atendenteNome || "").trim();
    if (!nome) return false;
    return !/rob[oô]|\(ia\)|\bia\b|autom[aá]tic|^api$|assistente|\bbot\b|whatsapp da escola|scraper/i.test(nome);
}
