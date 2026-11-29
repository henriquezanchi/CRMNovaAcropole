// Edge Function: portal-sincronizar-contatos (29/11/2026) — copia a lista de alunos do Portal do Aluno
// (GET /api/crm/contatos) para portal_contatos. É ela que decide quais conversas do WhatsApp caem na seção "Portal"
// do CRM e são atendidas pelo robô do Portal (portal-responder) em vez do robô das campanhas.
//
// Disparo: cron diário (06:00 Brasília) e botão "Atualizar lista de alunos" da seção Portal (rpc
// portal_sincronizar_agora). Só aceita o token interno (x-funil-token) ou a chave de servidor.
// Deploy: npx supabase functions deploy portal-sincronizar-contatos --no-verify-jwt
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { ehChamadaDeServidor } from "../_shared/autorizacao.ts";
import { chamarPortal } from "../_shared/portal.ts";

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
    const token = Deno.env.get("FUNIL_ANALISE_TOKEN");
    const autorizado = (token && req.headers.get("x-funil-token") === token) || ehChamadaDeServidor(req);
    if (!autorizado) return new Response("Não autorizado", { status: 401 });

    const inicio = new Date().toISOString();
    const r = await chamarPortal("/api/crm/contatos");
    if (r?.erro || !Array.isArray(r?.contatos)) return json({ ok: false, erro: r?.erro || "resposta sem contatos" }, 502);

    // Mesmo telefone em duas pessoas (família): uma linha só, com os nomes juntos. O robô pede atendente nesses casos
    // (o Portal devolve "não encontrado" para telefone ambíguo).
    const porChave = new Map<string, { chave: string; telefone: string | null; nome: string | null; matricula: string | null; filial: string | null }>();
    for (const c of r.contatos) {
        const chave = String(c?.chave || "").replace(/\D/g, "");
        if (chave.length !== 10) continue;
        const atual = porChave.get(chave);
        const item = {
            chave,
            telefone: c.telefone ? String(c.telefone) : null,
            nome: c.nome ? String(c.nome) : null,
            matricula: c.matricula != null ? String(c.matricula) : null,
            filial: c.filial ? String(c.filial) : null,
        };
        if (!atual) { porChave.set(chave, item); continue; }
        const juntar = (a: string | null, b: string | null) => [...new Set([a, b].filter(Boolean) as string[])].join(" / ") || null;
        porChave.set(chave, { ...atual, nome: juntar(atual.nome, item.nome), matricula: juntar(atual.matricula, item.matricula), filial: juntar(atual.filial, item.filial) });
    }
    const linhas = [...porChave.values()].map((l) => ({ ...l, atualizado_em: new Date().toISOString() }));

    for (let i = 0; i < linhas.length; i += 500) {
        const { error } = await supabaseAdmin.from("portal_contatos").upsert(linhas.slice(i, i + 500), { onConflict: "chave" });
        if (error) return json({ ok: false, erro: error.message, gravados: i }, 500);
    }

    // Remove quem saiu do Portal (inativou, trocou de número). Trava: se a lista veio muito menor que a atual
    // (falha do Portal), não apaga nada. As conversas já abertas continuam em portal_atendimentos.
    const { count: antes } = await supabaseAdmin.from("portal_contatos").select("chave", { count: "exact", head: true });
    let removidos = 0;
    if (linhas.length >= 50 && linhas.length >= 0.6 * (antes || 0)) {
        const { data: apagados, error } = await supabaseAdmin.from("portal_contatos").delete().lt("atualizado_em", inicio).select("chave");
        if (error) return json({ ok: false, erro: error.message }, 500);
        removidos = apagados?.length || 0;
    }
    return json({ ok: true, recebidos: r.contatos.length, gravados: linhas.length, removidos });
});
