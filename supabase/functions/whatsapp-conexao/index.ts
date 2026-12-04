// Edge Function: conecta o WhatsApp oficial de uma escola ao CRM (26/11/2026, pedido do usuário).
//
// A tela (Gerenciar Filiais > WhatsApp oficial da escola) abre o cadastro incorporado da Meta (Embedded Signup v5,
// com coexistência: o número continua no app WhatsApp Business do celular). Ao terminar, a Meta devolve um código de
// 5 minutos, o id do número e o id da conta (WABA) da escola. Esta função:
//   1. troca o código pelo token da escola (precisa do segredo do app, por isso fica no servidor);
//   2. confere que o número pertence àquela conta;
//   3. inscreve o app do CRM na conta da escola (para receber as mensagens no whatsapp-webhook);
//   4. guarda o token cifrado em whatsapp_conexoes;
//   5. pede à Meta os contatos e os últimos 6 meses de conversa do app (só pode ser pedido uma vez, até 24 h depois).
//
// Ações que mudam algo exigem usuário administrador do CRM e a senha dele (mesmo critério do PIN dos painéis).
//
// Números de disparo (04/12/2026): {acao:"conectar", disparo:true} conecta um número só de API que não é de nenhuma
// escola (Gerenciar Filiais > Números de disparo). A linha fica com filial = "disparo:<phone_number_id>",
// extra_campanhas = true, coexistencia = false e business_id = portfólio dono da conta (o limite da Meta é por
// portfólio). As outras ações (usar_no_crm, registrar, desconectar, teto) recebem essa chave em `filial`.
// {acao:"teto", filial, teto} muda o teto diário do número nas campanhas (vazio = rampa a partir de teto_inicial).
import { corsHeaders, handleCors } from "../_shared/cors.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { cifrarToken, decifrarToken, ehChaveDisparo, esquecerCacheNumeros, GRAPH_VERSION, PREFIXO_DISPARO, TOKEN_PADRAO } from "../_shared/whatsapp-numeros.ts";

// App que faz o cadastro incorporado (Embedded Signup). Pode ser outro app do mesmo portfólio já aprovado como
// Provedor de Tecnologia (27/11/2026: o da Semperia), diferente do app usado pelo número da agência. Sem os
// segredos WHATSAPP_ES_*, cai no app da agência (WHATSAPP_APP_ID/WHATSAPP_APP_SECRET).
const APP_SECRET = Deno.env.get("WHATSAPP_ES_APP_SECRET") || Deno.env.get("WHATSAPP_APP_SECRET") || "";
const CONFIG_ID = Deno.env.get("WHATSAPP_ES_CONFIG_ID") ?? "";
const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN") ?? "";
// As mensagens das contas das escolas chegam no webhook do CRM mesmo quando o app de cadastro tem outro webhook.
const WEBHOOK_CRM = Deno.env.get("WHATSAPP_WEBHOOK_URL") || `${Deno.env.get("SUPABASE_URL")}/functions/v1/whatsapp-webhook`;
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

let appIdCache: string | null = null;
/** Id do app da Meta: segredo WHATSAPP_APP_ID ou, sem ele, o app dono do token da agência. */
async function appId(): Promise<string | null> {
    if (appIdCache) return appIdCache;
    const fixo = Deno.env.get("WHATSAPP_ES_APP_ID") || Deno.env.get("WHATSAPP_APP_ID");
    if (fixo) return (appIdCache = fixo);
    if (!TOKEN_PADRAO) return null;
    const r = await fetch(`${GRAPH}/app?fields=id,name`, { headers: { Authorization: `Bearer ${TOKEN_PADRAO}` } });
    const d = await r.json().catch(() => ({}));
    return r.ok && d?.id ? (appIdCache = String(d.id)) : null;
}

// Número cadastrado SEM o app do celular (número de API) precisa do registro na Cloud API com um PIN de verificação
// em duas etapas; sem isso fica "PENDING" e não envia (27/11/2026, caso real: +55 62 3190-2994). O PIN é derivado do
// id do número com a chave de cifra do servidor: sempre o mesmo, sem precisar guardar.
async function pinDoNumero(phoneNumberId: string): Promise<string> {
    const chave = Deno.env.get("WHATSAPP_CONEXOES_CHAVE") || Deno.env.get("CREDENCIAIS_SCRAPER_CHAVE") || "crm";
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(chave), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("pin:" + phoneNumberId)));
    let n = 0;
    for (let i = 0; i < 4; i++) n = (n * 256 + mac[i]) % 1000000;
    return String(n).padStart(6, "0");
}

/** Registra o número na Cloud API se ainda não estiver conectado. Devolve o status final ou o erro. */
async function registrarNumero(phoneNumberId: string, token: string): Promise<{ status: string | null; erro: string | null }> {
    const antes = await graph(`/${phoneNumberId}?fields=status,platform_type,is_on_biz_app`, token);
    if (antes.ok && antes.dados?.status === "CONNECTED") return { status: "CONNECTED", erro: null };
    if (antes.ok && antes.dados?.is_on_biz_app === true) return { status: antes.dados?.status || null, erro: null }; // coexistência: não registra
    const r = await graph(`/${phoneNumberId}/register`, token, {
        method: "POST", body: JSON.stringify({ messaging_product: "whatsapp", pin: await pinDoNumero(phoneNumberId) }),
    });
    if (!r.ok) return { status: antes.dados?.status || null, erro: mensagemErro(r.dados) };
    const depois = await graph(`/${phoneNumberId}?fields=status`, token);
    return { status: depois.dados?.status || "CONNECTED", erro: null };
}

async function graph(caminho: string, token: string, init: RequestInit = {}) {
    const r = await fetch(`${GRAPH}${caminho}`, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) },
    });
    const dados = await r.json().catch(() => ({}));
    return { ok: r.ok, dados };
}

const mensagemErro = (dados: any) => String(dados?.error?.error_user_msg || dados?.error?.message || "erro desconhecido");

async function adminValido(usuario: unknown, senhaHash: unknown): Promise<boolean> {
    if (typeof usuario !== "string" || typeof senhaHash !== "string" || !usuario || !/^[0-9a-f]{64}$/.test(senhaHash)) return false;
    const { data } = await supabaseAdmin.from("usuarios_crm").select("id")
        .eq("nome", usuario).eq("senha_hash", senhaHash).eq("eh_admin", true).eq("ativo", true).maybeSingle();
    return !!data;
}

async function registrar(filial: string, acao: string, autor: string, detalhes: Record<string, unknown>) {
    await supabaseAdmin.from("log_atividade").insert({ filial, acao, autor, pessoa_ids: [], detalhes }).then(() => {}, () => {});
}

/** Pede contatos e histórico do app (cada um só uma vez por conexão). Devolve o que não deu certo. */
async function pedirSincronizacao(filial: string, phoneNumberId: string, token: string) {
    const erros: string[] = [];
    const agora = new Date().toISOString();
    const mudancas: Record<string, unknown> = {};
    for (const [tipo, coluna] of [["smb_app_state_sync", "contatos_sincronizacao_em"], ["history", "historico_sincronizacao_em"]] as const) {
        const r = await graph(`/${phoneNumberId}/smb_app_data`, token, {
            method: "POST",
            body: JSON.stringify({ messaging_product: "whatsapp", sync_type: tipo }),
        });
        if (r.ok) mudancas[coluna] = agora;
        else erros.push(`${tipo === "history" ? "Histórico" : "Contatos"}: ${mensagemErro(r.dados)}`);
    }
    mudancas.ultimo_erro = erros.length ? erros.join(" · ") : null;
    mudancas.atualizado_em = agora;
    await supabaseAdmin.from("whatsapp_conexoes").update(mudancas).eq("filial", filial);
    return erros;
}

Deno.serve(async (req) => {
    const cors = handleCors(req);
    if (cors) return cors;
    if (req.method !== "POST") return json({ ok: false, erro: "Use POST." }, 405);

    let corpo: any;
    try { corpo = await req.json(); } catch { return json({ ok: false, erro: "JSON inválido." }, 400); }
    const acao = String(corpo?.acao || "");

    if (acao === "config") {
        return json({ ok: true, appId: await appId(), configId: CONFIG_ID || null, graphVersion: GRAPH_VERSION });
    }

    // Número de disparo (04/12/2026): fora das escolas, chave "disparo:<phone_number_id>". Conectar um novo vem com
    // disparo = true e sem filial (a chave só existe depois que a Meta diz qual é o número).
    const disparoNovo = acao === "conectar" && corpo.disparo === true;
    let filial = typeof corpo.filial === "string" ? corpo.filial.trim() : "";
    if (!filial && !disparoNovo) return json({ ok: false, erro: "Informe a filial." }, 400);
    if (!(await adminValido(corpo.usuario, corpo.senhaHash))) {
        return json({ ok: false, erro: "Só um administrador do CRM, com a senha, pode mexer na conexão do WhatsApp." }, 403);
    }
    const autor = String(corpo.usuario);
    if (filial && !ehChaveDisparo(filial)) {
        const { data: filialRow } = await supabaseAdmin.from("filiais").select("nome").eq("nome", filial).maybeSingle();
        if (!filialRow) return json({ ok: false, erro: "Filial não encontrada." }, 404);
    }

    if (acao === "conectar") {
        const code = String(corpo.code || "");
        let wabaId = String(corpo.wabaId || "");
        let phoneNumberId = String(corpo.phoneNumberId || "");
        if (!code) return json({ ok: false, erro: "Faltou o código devolvido pela Meta." }, 400);
        const idApp = await appId();
        if (!idApp || !APP_SECRET) return json({ ok: false, erro: "App da Meta sem id ou segredo configurado no servidor." }, 500);

        // 1. Código -> token da escola.
        const troca = await fetch(`${GRAPH}/oauth/access_token?` + new URLSearchParams({ client_id: idApp, client_secret: APP_SECRET, code }));
        const trocaDados = await troca.json().catch(() => ({}));
        const token: string | undefined = trocaDados?.access_token;
        if (!troca.ok || !token) return json({ ok: false, erro: "A Meta não aceitou o código: " + mensagemErro(trocaDados) }, 400);

        // Sem o id da conta no retorno da tela, procura nas contas que o token enxerga.
        if (!wabaId) {
            const contas = await graph(`/debug_token?input_token=${encodeURIComponent(token)}`, token);
            const escopo = (contas.dados?.data?.granular_scopes || []).find((s: any) => s.scope === "whatsapp_business_management");
            wabaId = String(escopo?.target_ids?.[0] || "");
        }
        if (!wabaId) return json({ ok: false, erro: "Não foi possível descobrir a conta do WhatsApp da escola." }, 400);

        // 2. O número precisa ser daquela conta.
        const numeros = await graph(`/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,platform_type,is_on_biz_app`, token);
        if (!numeros.ok) return json({ ok: false, erro: "Não consegui ler os números da conta: " + mensagemErro(numeros.dados) }, 400);
        const lista: any[] = numeros.dados?.data || [];
        const numero = phoneNumberId ? lista.find((n) => String(n.id) === phoneNumberId) : (lista.length === 1 ? lista[0] : null);
        if (!numero) return json({ ok: false, erro: "O número escolhido não está nesta conta do WhatsApp." }, 400);
        phoneNumberId = String(numero.id);

        // Número de disparo: só de API (sem o app do celular), chave própria fora das escolas.
        const ehDisparo = disparoNovo || ehChaveDisparo(filial);
        if (ehDisparo) {
            if (numero.is_on_biz_app === true) {
                return json({ ok: false, erro: "Este número está no app WhatsApp Business do celular. Número de disparo precisa ser só de API (sem o app)." }, 400);
            }
            filial = PREFIXO_DISPARO + phoneNumberId;
        }

        const { data: outra } = await supabaseAdmin.from("whatsapp_conexoes").select("filial")
            .eq("phone_number_id", phoneNumberId).neq("filial", filial).maybeSingle();
        if (outra) {
            return json({ ok: false, erro: ehChaveDisparo(outra.filial) ? "Este número já está conectado como número de disparo."
                : `Este número já está conectado à filial ${outra.filial}.` }, 409);
        }

        // Portfólio dono da conta: o limite da Meta é por portfólio (o rodízio soma por ele).
        let businessId = corpo.businessId ? String(corpo.businessId) : "";
        if (!businessId) {
            const dono = await graph(`/${wabaId}?fields=owner_business_info`, token);
            businessId = String(dono.dados?.owner_business_info?.id || "");
        }

        // 3. App do CRM inscrito na conta da escola: as mensagens passam a chegar no whatsapp-webhook.
        const inscricao = await graph(`/${wabaId}/subscribed_apps`, token, {
            method: "POST", body: JSON.stringify({ override_callback_uri: WEBHOOK_CRM, verify_token: VERIFY_TOKEN }),
        });
        if (!inscricao.ok) return json({ ok: false, erro: "Não consegui ligar o recebimento de mensagens: " + mensagemErro(inscricao.dados) }, 400);

        // 3b. Número de API (sem app no celular): registra na Cloud API, senão fica "PENDING".
        const coexistencia = !ehDisparo && (numero.is_on_biz_app === true || corpo.coexistencia === true);
        const registro = coexistencia ? { status: null, erro: null } : await registrarNumero(phoneNumberId, token);

        // 4. Guarda a conexão. Uso no CRM sempre começa desligado. Número de disparo entra como extra das campanhas
        // (rodízio das campanhas e dos envios automáticos do Portal), com teto da rampa de sempre (teto_campanha vazio).
        const { error } = await supabaseAdmin.from("whatsapp_conexoes").upsert({
            filial, waba_id: wabaId, phone_number_id: phoneNumberId, business_id: businessId || null,
            numero_exibicao: numero.display_phone_number || null, nome_verificado: numero.verified_name || null,
            coexistencia, token_cifrado: await cifrarToken(token), estado: "conectado", usar_no_crm: false,
            contatos_sincronizacao_em: null, historico_sincronizacao_em: null, historico_progresso: null, ultimo_erro: null,
            conectado_em: new Date().toISOString(), conectado_por: autor, desconectado_em: null, atualizado_em: new Date().toISOString(),
            ...(ehDisparo ? { extra_campanhas: true } : {}),
        }, { onConflict: "filial" });
        if (error) return json({ ok: false, erro: "Não consegui guardar a conexão: " + error.message }, 500);
        esquecerCacheNumeros();

        // 5. Contatos e histórico do app (prazo de 24 h; só faz sentido em coexistência).
        const erros = coexistencia ? await pedirSincronizacao(filial, phoneNumberId, token) : [];
        if (registro.erro) erros.push(`Registro na API: ${registro.erro}`);
        await registrar(filial, ehDisparo ? "whatsapp_disparo_conectado" : "whatsapp_oficial_conectado", autor,
            { numero: numero.display_phone_number, waba_id: wabaId, business_id: businessId || null, coexistencia, registro, erros_sincronizacao: erros });
        return json({ ok: true, filial, disparo: ehDisparo, numero: numero.display_phone_number, nome: numero.verified_name, coexistencia, registro, errosSincronizacao: erros });
    }

    const { data: conexao } = await supabaseAdmin.from("whatsapp_conexoes").select("*").eq("filial", filial).maybeSingle();
    if (!conexao) return json({ ok: false, erro: "Esta filial ainda não conectou o WhatsApp." }, 404);

    // Teto diário do número nas campanhas (só números de disparo/extras). Vale a partir de hoje; a rampa de sempre
    // (sobe 25/dia com 3 dias de qualidade verde, volta a teto_inicial fora do verde) continua a partir de amanhã.
    // Vazio = começa em campanha_parametros.teto_inicial.
    if (acao === "teto") {
        if (!conexao.extra_campanhas) return json({ ok: false, erro: "Teto próprio só vale para número de disparo." }, 400);
        const bruto = corpo.teto;
        const teto = bruto === null || bruto === "" ? null : Number(bruto);
        if (teto !== null && (!Number.isInteger(teto) || teto < 0 || teto > 100000)) return json({ ok: false, erro: "Teto inválido (número inteiro de 0 a 100000)." }, 400);
        const hoje = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
        await supabaseAdmin.from("whatsapp_conexoes").update({ teto_campanha: teto, teto_ajustado_em: teto === null ? null : hoje, atualizado_em: new Date().toISOString() })
            .eq("filial", filial);
        await registrar(filial, "whatsapp_disparo_teto", autor, { numero: conexao.numero_exibicao, de: conexao.teto_campanha, para: teto });
        return json({ ok: true, teto });
    }

    if (acao === "usar_no_crm") {
        const ligar = corpo.ligar === true;
        if (ligar && conexao.estado !== "conectado") return json({ ok: false, erro: "Reconecte o WhatsApp antes de usar no CRM." }, 409);
        await supabaseAdmin.from("whatsapp_conexoes").update({ usar_no_crm: ligar, atualizado_em: new Date().toISOString() }).eq("filial", filial);
        await registrar(filial, ligar ? "whatsapp_oficial_uso_ligado" : "whatsapp_oficial_uso_desligado", autor, { numero: conexao.numero_exibicao });
        return json({ ok: true, usarNoCrm: ligar });
    }

    if (acao === "registrar") {
        if (!conexao.token_cifrado || conexao.estado !== "conectado") return json({ ok: false, erro: "Conexão sem token ativo." }, 409);
        const r = await registrarNumero(conexao.phone_number_id, await decifrarToken(conexao.token_cifrado));
        await supabaseAdmin.from("whatsapp_conexoes").update({ ultimo_erro: r.erro, atualizado_em: new Date().toISOString() }).eq("filial", filial);
        await registrar(filial, "whatsapp_oficial_registrado", autor, { numero: conexao.numero_exibicao, ...r });
        return json({ ok: !r.erro, status: r.status, erro: r.erro });
    }

    if (acao === "sincronizar") {
        if (!conexao.token_cifrado || conexao.estado !== "conectado") return json({ ok: false, erro: "Conexão sem token ativo." }, 409);
        const erros = await pedirSincronizacao(filial, conexao.phone_number_id, await decifrarToken(conexao.token_cifrado));
        return json({ ok: erros.length === 0, erros });
    }

    if (acao === "desconectar") {
        // Para de receber e de enviar pelo CRM. O número continua normal no app do celular; para tirá-lo da plataforma
        // da Meta de vez, a escola usa Configurações > Conta > Plataforma Business > Desconectar no próprio app.
        if (conexao.token_cifrado) {
            const token = await decifrarToken(conexao.token_cifrado).catch(() => "");
            if (token) await graph(`/${conexao.waba_id}/subscribed_apps`, token, { method: "DELETE" }).catch(() => null);
        }
        await supabaseAdmin.from("whatsapp_conexoes").update({
            estado: "desconectado", usar_no_crm: false, token_cifrado: null,
            desconectado_em: new Date().toISOString(), atualizado_em: new Date().toISOString(),
        }).eq("filial", filial);
        esquecerCacheNumeros();
        await registrar(filial, "whatsapp_oficial_desconectado", autor, { numero: conexao.numero_exibicao });
        return json({ ok: true });
    }

    return json({ ok: false, erro: "Ação desconhecida." }, 400);
});
