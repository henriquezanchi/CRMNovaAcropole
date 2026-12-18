// Apoio do robô das campanhas (18/12/2026): ficha de respostas da escola, conferência do link
// de inscrição e inscrição no Ulisses pela conversa. Tudo aqui é regra fixa; a IA só escreve.
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { chamarUlisses, filtrarEmails } from "./ulisses.ts";

// ---------------------------------------------------------------------------
// Ficha de respostas da escola (filiais.ficha_robo)
// ---------------------------------------------------------------------------
export const CAMPOS_FICHA: { chave: string; rotulo: string }[] = [
    { chave: "curso_online", rotulo: "Curso on-line" },
    { chave: "outros_horarios", rotulo: "Outros dias e horários de aula" },
    { chave: "proxima_turma", rotulo: "Próxima turma" },
    { chave: "pagamento", rotulo: "Formas de pagamento" },
    { chave: "outros_cursos", rotulo: "Outros cursos e atividades (oratória, clube de leitura...)" },
    { chave: "videos", rotulo: "Vídeos e palestras gravadas" },
    { chave: "estacionamento", rotulo: "Estacionamento e acesso" },
    { chave: "outras", rotulo: "Outras informações" },
];

export function primeiraAulaLivre(ficha: any): boolean {
    return String(ficha?.primeira_aula || "").toLowerCase() === "sim";
}

// Linhas para o prompt. Vazio = escola sem ficha (o robô segue passando para a equipe).
export function textoFichaEscola(ficha: any): string {
    if (!ficha || typeof ficha !== "object") return "";
    const linhas: string[] = [];
    for (const c of CAMPOS_FICHA) {
        const v = String(ficha[c.chave] || "").trim();
        if (v) linhas.push(`      - ${c.rotulo}: ${v.slice(0, 500)}`);
    }
    const pa = String(ficha.primeira_aula || "").toLowerCase();
    if (pa === "sim") linhas.push("      - Primeira aula: quem não puder ir à aula experimental PODE assistir à primeira aula da turma sem custo, para conhecer. Pode dizer isso.");
    if (pa === "nao") linhas.push("      - Primeira aula: só a aula experimental é gratuita; a primeira aula da turma já faz parte do curso. Pode dizer isso com gentileza, sem passar para atendente.");
    for (const a of Array.isArray(ficha.aprendido) ? ficha.aprendido.slice(-25) : []) {
        const p = String(a?.p || "").trim(), r = String(a?.r || "").trim();
        if (p && r) linhas.push(`      - Pergunta já respondida pela equipe ("${p.slice(0, 160)}"): ${r.slice(0, 500)}`);
    }
    return linhas.length ? `\n   Respostas da escola (use quando perguntarem; não passe para atendente por estes assuntos):\n${linhas.join("\n")}` : "";
}

// ---------------------------------------------------------------------------
// Evento no Ulisses: link disponível? qual é a vaga (produto) da escola?
// ---------------------------------------------------------------------------
const cacheEvento = new Map<number, { em: number; ok: boolean; dados?: any; motivo?: string }>();
const VALIDADE_CACHE_MS = 10 * 60_000;

// GET /evento/{id} é a chamada pública que alimenta a página de inscrição: responde 400 quando
// o evento está lotado e erro quando não existe/está inativo. Falha de rede NÃO conta como
// indisponível (ok: true, sem dados): o robô não deixa de convidar por instabilidade nossa.
export async function eventoNoUlisses(admin: SupabaseClient, eventoIdUlisses: number): Promise<{ ok: boolean; dados?: any; motivo?: string }> {
    const c = cacheEvento.get(eventoIdUlisses);
    if (c && Date.now() - c.em < VALIDADE_CACHE_MS) return c;
    let r: { ok: boolean; dados?: any; motivo?: string };
    try {
        const dados = await Promise.race([
            chamarUlisses(admin, `/evento/${eventoIdUlisses}`, { autenticar: false }),
            new Promise((_, rej) => setTimeout(() => rej(new Error("tempo esgotado")), 12_000)),
        ]);
        // Evento inativado responde 200 com "msgIndisponivel" (visto em 18/12/2026, evento 24890).
        const indisponivel = dados && typeof dados === "object" ? String((dados as any).msgIndisponivel || "").trim() : "";
        if (indisponivel) r = { ok: false, motivo: indisponivel.slice(0, 120) };
        else if (dados && typeof dados === "object" && Array.isArray((dados as any).filiaisEventos)) {
            const ativos = (dados as any).filiaisEventos.filter((fe: any) => fe?.ativo !== false);
            r = ativos.length ? { ok: true, dados } : { ok: false, motivo: "inscrições encerradas" };
        } else r = { ok: true, dados: null };
    } catch (e) {
        const msg = String((e as Error).message || e);
        const m = msg.match(/Ulisses respondeu (\d{3}): (.*)/);
        if (m && ["400", "404", "410"].includes(m[1])) r = { ok: false, motivo: /vagas/i.test(m[2]) ? "vagas esgotadas" : (m[2] || "inscrições encerradas").slice(0, 120) };
        else return { ok: true }; // instabilidade: não guarda no cache
    }
    cacheEvento.set(eventoIdUlisses, { em: Date.now(), ...r });
    return r;
}

const FILIAL_ID_CONHECIDO: Record<string, number> = { "Goiânia II": 65, "Rio Verde": 31 };

export function nucleoFilial(nome: string): string {
    return String(nome || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
        .replace(/\b(nova acropole|goiania|goias|aparecida|ap|de|do|da|mt|go|setor)\b/g, " ")
        .replace(/[^a-z0-9]+/g, " ").trim();
}

function dataBrasilia(epochMs: number): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date(epochMs));
}

// Acha, dentro do evento do Ulisses, a entrada da nossa escola: nome batendo E mesma data do
// evento cadastrado no CRM. Só devolve com exatamente 1 candidato.
export function vagaDaEscola(dadosEvento: any, filialCrm: string, dataISO: string): { filialId: number; produtoId: number } | null {
    const fes = (dadosEvento?.filiaisEventos || []).filter((fe: any) => fe?.ativo !== false && fe?.filial?.id != null && (fe.produtos || [])[0]?.id != null);
    const comData = (fe: any) => { const d = fe.produtos[0].dataEvento; return !d || dataBrasilia(d) === dataISO; };
    let cands: any[];
    if (FILIAL_ID_CONHECIDO[filialCrm]) cands = fes.filter((fe: any) => fe.filial.id === FILIAL_ID_CONHECIDO[filialCrm]);
    else {
        const alvo = nucleoFilial(filialCrm);
        if (!alvo) return null;
        cands = fes.filter((fe: any) => {
            const rot = nucleoFilial(fe.filial.labelBotaoLandingPage || fe.filial.nome || "");
            return !!rot && (rot === alvo || rot.includes(alvo) || alvo.includes(rot));
        });
        // "goiania 2" x "ii" e parecidos: nome igual vence quando há mais de um candidato.
        if (cands.length > 1) { const exatos = cands.filter((fe: any) => nucleoFilial(fe.filial.labelBotaoLandingPage || fe.filial.nome || "") === alvo); if (exatos.length === 1) cands = exatos; }
    }
    cands = cands.filter(comData);
    if (cands.length !== 1) return null;
    return { filialId: Number(cands[0].filial.id), produtoId: Number(cands[0].produtos[0].id) };
}

// ---------------------------------------------------------------------------
// Inscrição pela conversa
// ---------------------------------------------------------------------------
export function emailValido(email: string): boolean {
    return /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(email) && email.length <= 120 && !/\.\.|@.*@/.test(email);
}
export function nomeCompletoValido(nome: string): boolean {
    const partes = nome.trim().split(/\s+/).filter((p) => /^[\p{L}'.-]{2,}$/u.test(p));
    return partes.length >= 2 && nome.length <= 100 && !/\d|@|https?:/i.test(nome);
}
// O e-mail e o nome precisam ter sido escritos pela própria pessoa nesta conversa.
export function ditoPelaPessoa(valor: string, textoDela: string): boolean {
    const n = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    return n(textoDela).includes(n(valor));
}

export type ResultadoInscricao = { ok: boolean; jaInscrita?: boolean; simulado?: boolean; erro?: string; emailEventoId?: number | null };

export async function inscreverPeloRobo(admin: SupabaseClient, p: {
    pessoa: string; ev: { id: number; filial: string; data: string; evento_id_ulisses: number | null };
    nome: string; email: string; ddd: string; telefone: string; campanha?: string | null; simular?: boolean;
}): Promise<ResultadoInscricao> {
    const evU = Number(p.ev.evento_id_ulisses);
    if (!evU) return { ok: false, erro: "evento sem código do Ulisses" };
    if (!/^\d{2}$/.test(p.ddd) || !/^\d{8,9}$/.test(p.telefone)) return { ok: false, erro: "cadastro sem telefone válido" };
    const fim8 = p.telefone.slice(-8);
    // Já inscrita (pelo link ou antes)?
    const base = () => admin.from("ulisses_inscricoes_evento").select("email_evento_id").eq("evento_id_ulisses", evU).is("removido_em", null).limit(1);
    for (const q of [base().eq("pessoaIdentificador", p.pessoa), base().ilike("email", p.email), base().like("telefone", `%${fim8}`).eq("ddd", p.ddd)]) {
        const { data: ja } = await q;
        if (ja?.length) return { ok: true, jaInscrita: true, emailEventoId: ja[0].email_evento_id };
    }

    const info = await eventoNoUlisses(admin, evU);
    if (!info.ok) return { ok: false, erro: info.motivo || "inscrições encerradas" };
    if (!info.dados) return { ok: false, erro: "não consegui consultar o evento no Ulisses" };
    const vaga = vagaDaEscola(info.dados, p.ev.filial, String(p.ev.data).slice(0, 10));
    if (!vaga) return { ok: false, erro: `não achei a vaga de ${p.ev.filial} neste evento do Ulisses` };
    if (p.simular) return { ok: true, simulado: true, emailEventoId: null, erro: `simulação: filial ${vaga.filialId}, produto ${vaga.produtoId}` };

    // Reserva: a chave única impede inscrever a mesma pessoa duas vezes (webhook + varredura).
    const { data: reg, error: eReg } = await admin.from("robo_inscricoes").insert({
        pessoaIdentificador: p.pessoa, evento_id: p.ev.id, evento_id_ulisses: evU, filial_id_ulisses: vaga.filialId,
        produto_id_ulisses: vaga.produtoId, nome: p.nome, email: p.email,
    }).select("id").single();
    if (eReg) return /duplicate|unique/i.test(eReg.message) ? { ok: true, jaInscrita: true } : { ok: false, erro: "falha ao registrar: " + eReg.message };
    const concluir = (campos: Record<string, unknown>) => admin.from("robo_inscricoes").update(campos).eq("id", reg.id);
    try {
        await chamarUlisses(admin, "/salvarInscricaoV2", {
            method: "POST", autenticar: false,
            corpo: {
                nome: p.nome, ddd: p.ddd, telefone: p.telefone, email: p.email, receberInformativo: true,
                produtoId: vaga.produtoId, produtosId: [vaga.produtoId],
                pontoConversao: "whatsapp-crm", landingPage: false, atualizar: false,
                utmSource: "crm-robo", utmMedium: "whatsapp", utmCampaign: p.campanha || null,
                pagamento: {}, pagamentoV2: {},
            },
        });
    } catch (e) {
        const erro = String((e as Error).message || e).slice(0, 250);
        await concluir({ status: "falhou", erro });
        return { ok: false, erro };
    }
    // Localiza a inscrição recém-criada (mesma conferência da recepção do evento).
    let eeId: number | null = null, achada: any = null;
    for (let t = 0; t < 2 && !eeId; t++) {
        if (t) await new Promise((r) => setTimeout(r, 2500));
        const pessoas = await Promise.race([
            filtrarEmails(admin, evU, vaga.filialId),
            new Promise<any[]>((res) => setTimeout(() => res([]), 12_000)),
        ]).catch(() => [] as any[]);
        for (const x of pessoas || []) {
            const bateTel = String(x.telefone || "").replace(/\D/g, "").slice(-8) === fim8;
            const bateEmail = String(x.email || "").trim().toLowerCase() === p.email.toLowerCase();
            if (!bateTel && !bateEmail) continue;
            for (const ee of x.emailEventos || []) if (ee?.evento?.id === evU && ee.id != null && (!eeId || ee.id > eeId)) { eeId = ee.id; achada = x; }
        }
    }
    if (eeId) {
        await admin.from("ulisses_inscricoes_evento").upsert({
            email_evento_id: eeId, evento_id_ulisses: evU, filial_id_ulisses: vaga.filialId,
            pessoa_id_ulisses: achada?.id != null ? String(achada.id) : null, nome: achada?.nome || p.nome,
            email: achada?.email || p.email, ddd: p.ddd, telefone: p.telefone, compareceu: null, pessoaIdentificador: p.pessoa,
            inscrito_em: new Date().toISOString(), visto_em: new Date().toISOString(), removido_em: null,
            bruto: { inscricao: { id: eeId, origem: { pontoConversao: "whatsapp-crm", utmSource: "crm-robo" } } },
        }, { onConflict: "email_evento_id" });
    }
    await concluir({ status: eeId ? "feita" : "feita_sem_localizar", email_evento_id: eeId });
    await admin.from("evento_leads").upsert(
        { evento_id: p.ev.id, pessoaIdentificador: p.pessoa, origem: "ulisses", resposta_convite: "confirmado" },
        { onConflict: "evento_id,pessoaIdentificador" });
    return { ok: true, emailEventoId: eeId };
}
