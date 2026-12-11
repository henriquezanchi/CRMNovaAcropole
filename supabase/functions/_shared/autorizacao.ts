// Reconhece chamadas feitas por outra Edge Function, cron ou scraper com a
// chave de servidor (service_role). A chave pública do navegador também passa
// pela verificação de JWT do Supabase, então ela sozinha não prova que a
// chamada é interna.
export function ehChamadaDeServidor(req: Request): boolean {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const chaveServidor = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    return token !== "" && chaveServidor !== "" && igualConstante(token, chaveServidor);
}

/** Comparação em tempo constante (11/12/2026): a comparação simples vazava, pelo tempo, quantos caracteres batiam. */
export function igualConstante(a: string, b: string): boolean {
    const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
    let dif = x.length ^ y.length;
    for (let i = 0; i < Math.max(x.length, y.length); i++) dif |= (x[i] ?? 0) ^ (y[i] ?? 0);
    return dif === 0;
}

/**
 * Chamada do Portal do Aluno (11/12/2026): cabeçalho x-funil-token com PORTAL_CRM_TOKEN (chave que os dois sistemas
 * compartilham) ou FUNIL_ANALISE_TOKEN (cron interno). Vale como chamada de servidor.
 */
export function ehChamadaDoPortal(req: Request): boolean {
    const recebido = (req.headers.get("x-funil-token") || "").trim();
    if (!recebido) return false;
    for (const nome of ["PORTAL_CRM_TOKEN", "FUNIL_ANALISE_TOKEN"]) {
        const esperado = Deno.env.get(nome) || "";
        if (esperado && igualConstante(recebido, esperado)) return true;
    }
    return false;
}

/** Mascara telefones e matrículas (5+ dígitos seguidos) antes de mandar texto a serviço de terceiros (CallMeBot). */
export function semDadosPessoais(texto: string): string {
    return texto.replace(/\d{5,}/g, (d) => d.slice(0, 2) + "***");
}
