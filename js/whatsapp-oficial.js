// WhatsApp oficial de cada escola no CRM (26/11/2026, pedido do usuário).
//
// Em Gerenciar Filiais, cada escola tem o bloco "WhatsApp oficial da escola". "Conectar" abre o cadastro
// incorporado da Meta (Embedded Signup v5) com coexistência: o número continua funcionando no app WhatsApp Business
// do celular e passa a funcionar também no CRM. A troca do código pelo token e todo o resto ficam na Edge Function
// whatsapp-conexao (o segredo do app nunca chega ao navegador).
//
// Depois de conectar, as conversas do número da escola já entram no CRM, mas nada sai por ele até ligar
// "Usar no CRM" (inclusive os robôs). Mexer na conexão exige administrador e a senha do CRM.

const SDK_FACEBOOK = 'https://connect.facebook.net/pt_BR/sdk.js';
// Versão do diálogo de login. O cadastro v5 (coexistência ligada por padrão, out/2026) pede a versão mais recente;
// com v21.0 a Meta abria o fluxo antigo, sem a opção de conectar o app WhatsApp Business (27/11/2026).
const VERSAO_SDK_FACEBOOK = 'v27.0';
let configWhatsappOficial = null;
let sdkFacebookPronto = null;

async function chamarWhatsappConexao(corpo) {
    const { data, error } = await window.supabaseClient.functions.invoke('whatsapp-conexao', { body: corpo });
    if (error) {
        // Erro HTTP da função: a mensagem útil vem no corpo.
        let detalhe = error.message;
        try { const j = await error.context?.json(); if (j?.erro) detalhe = j.erro; } catch (_) { /* sem corpo */ }
        return { ok: false, erro: detalhe };
    }
    return data || { ok: false, erro: 'Sem resposta do servidor.' };
}

/** Pede a senha do administrador logado (a função confere de novo no servidor). */
async function credenciaisAdminWhatsapp(acao) {
    const usuario = typeof usuarioLogado === 'function' ? usuarioLogado() : null;
    if (!usuario || !usuario.ehAdmin) { avisar('Só um administrador mexe na conexão do WhatsApp.'); return null; }
    const senha = prompt(`${acao}\n\nConfirme com a sua senha do CRM:`);
    if (!senha) return null;
    return { usuario: usuario.nome, senhaHash: await calcularHashSenha(senha) };
}

function carregarSdkFacebook(appId, versao) {
    if (sdkFacebookPronto) return sdkFacebookPronto;
    sdkFacebookPronto = new Promise((resolve, reject) => {
        window.fbAsyncInit = function () {
            window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version: versao });
            resolve(window.FB);
        };
        const script = document.createElement('script');
        script.src = SDK_FACEBOOK;
        script.async = true;
        script.defer = true;
        script.crossOrigin = 'anonymous';
        script.onerror = () => { sdkFacebookPronto = null; reject(new Error('Não foi possível carregar o login da Meta. Verifique bloqueadores de anúncio.')); };
        document.body.appendChild(script);
    });
    return sdkFacebookPronto;
}

/**
 * Abre o cadastro da Meta e devolve { code, sessao } quando a pessoa termina. A sessão (número, conta) chega por
 * postMessage; o código, pelo retorno do FB.login. Os dois podem chegar em qualquer ordem.
 */
function abrirCadastroMeta(configId, opcoes = {}) {
    return new Promise((resolve, reject) => {
        let sessao = null;
        let code = null;
        let encerrado = false;
        const terminar = (fn, valor) => {
            if (encerrado) return;
            encerrado = true;
            window.removeEventListener('message', ouvir);
            fn(valor);
        };
        const talvezResolver = () => { if (code && sessao) terminar(resolve, { code, sessao }); };
        function ouvir(evento) {
            if (!/(^|\.)facebook\.com$/.test(new URL(evento.origin).hostname)) return;
            let dados;
            try { dados = typeof evento.data === 'string' ? JSON.parse(evento.data) : evento.data; } catch (_) { return; }
            if (!dados || dados.type !== 'WA_EMBEDDED_SIGNUP') return;
            if (dados.event === 'CANCEL') {
                const etapa = dados.data?.current_step ? ` (parou em: ${dados.data.current_step})` : '';
                return terminar(reject, new Error('O cadastro foi fechado antes de terminar' + etapa + '.'));
            }
            if (dados.event === 'ERROR') {
                return terminar(reject, new Error('A Meta informou um erro: ' + (dados.data?.error_message || 'sem detalhe')));
            }
            if (String(dados.event || '').startsWith('FINISH')) {
                sessao = { ...(dados.data || {}), evento: dados.event };
                talvezResolver();
            }
        }
        window.addEventListener('message', ouvir);
        window.FB.login((resposta) => {
            code = resposta?.authResponse?.code || null;
            if (!code) return terminar(reject, new Error('O cadastro foi fechado antes de terminar.'));
            // Se a sessão não chegar em 10 s, segue só com o código: o servidor descobre a conta pelo token.
            if (!sessao) setTimeout(() => { if (!encerrado) terminar(resolve, { code, sessao: null }); }, 10000);
            talvezResolver();
        }, {
            config_id: configId,
            response_type: 'code',
            override_default_response_type: true,
            // Número de disparo: fluxo padrão (número só de API, sem o app do celular); escola: coexistência.
            extras: opcoes.disparo
                ? { setup: {}, version: 'v5', sessionInfoVersion: '3' }
                : { setup: {}, version: 'v5', featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' },
        });
    });
}

async function conectarWhatsappOficial(nomeFilial) {
    if (!configWhatsappOficial) configWhatsappOficial = await chamarWhatsappConexao({ acao: 'config' });
    const cfg = configWhatsappOficial;
    if (!cfg?.ok || !cfg.appId) { configWhatsappOficial = null; avisar('O app da Meta não está configurado no servidor.'); return; }
    if (!cfg.configId) { configWhatsappOficial = null; avisar('Falta a configuração do cadastro da Meta (WHATSAPP_ES_CONFIG_ID) no servidor.'); return; }
    const confirmou = confirm(
        `Conectar o WhatsApp oficial de ${nomeFilial} ao CRM.\n\n` +
        '1. Tenha em mãos o celular com o app WhatsApp Business da escola (versão atualizada).\n' +
        '2. Na janela da Meta, escolha a empresa da própria escola e a opção de conectar o app WhatsApp Business existente.\n' +
        '3. Leia o QR code com o celular quando pedir.\n\n' +
        'O WhatsApp Web e o desktop da escola serão desconectados e precisarão ser conectados de novo no celular. ' +
        'Grupos não aparecem no CRM. Abra o app no celular pelo menos a cada 14 dias.\n\nContinuar?');
    if (!confirmou) return;
    const cred = await credenciaisAdminWhatsapp(`Conectar o WhatsApp de ${nomeFilial}`);
    if (!cred) return;
    try {
        await carregarSdkFacebook(cfg.appId, VERSAO_SDK_FACEBOOK);
        const { code, sessao } = await abrirCadastroMeta(cfg.configId);
        avisar('Conectando o número ao CRM...');
        const r = await chamarWhatsappConexao({
            acao: 'conectar', filial: nomeFilial, ...cred, code,
            phoneNumberId: sessao?.phone_number_id || null,
            wabaId: sessao?.waba_id || sessao?.messaging_account_ids?.[0] || null,
            businessId: sessao?.business_id || null,
            coexistencia: sessao?.evento === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' || sessao?.is_on_biz_app === true,
        });
        if (!r.ok) { avisar('Não foi possível conectar: ' + r.erro); return; }
        const aviso = r.errosSincronizacao?.length ? `\n\nAtenção, a importação do histórico não começou: ${r.errosSincronizacao.join(' · ')}` : '';
        avisar(`WhatsApp ${r.numero || ''} (${r.nome || nomeFilial}) conectado. As conversas já entram no CRM; para enviar por este número, ligue "Usar no CRM".${aviso}`);
    } catch (e) {
        avisar(e.message || String(e));
    }
    carregarStatusWhatsappOficial();
}

async function alternarUsoWhatsappOficial(nomeFilial, ligar) {
    const texto = ligar
        ? `Usar o WhatsApp de ${nomeFilial} nos envios do CRM?\n\nAs respostas, os modelos e os robôs (campanhas, reengajamento) passam a sair por este número. Os modelos de mensagem precisam estar aprovados na conta do WhatsApp da própria escola.`
        : `Parar de enviar pelo WhatsApp de ${nomeFilial}? As conversas continuam entrando no CRM.`;
    if (!confirm(texto)) { carregarStatusWhatsappOficial(); return; }
    const cred = await credenciaisAdminWhatsapp(ligar ? 'Ligar o uso no CRM' : 'Desligar o uso no CRM');
    if (!cred) { carregarStatusWhatsappOficial(); return; }
    const r = await chamarWhatsappConexao({ acao: 'usar_no_crm', filial: nomeFilial, ligar, ...cred });
    if (!r.ok) avisar('Não foi possível salvar: ' + r.erro);
    carregarStatusWhatsappOficial();
}

async function registrarWhatsappOficial(nomeFilial) {
    const cred = await credenciaisAdminWhatsapp(`Registrar na API o ${rotuloConexaoWpp(nomeFilial)}`);
    if (!cred) return;
    const r = await chamarWhatsappConexao({ acao: 'registrar', filial: nomeFilial, ...cred });
    avisar(r.ok ? `Número registrado (status ${r.status || 'CONNECTED'}).` : 'Não foi possível registrar: ' + (r.erro || '?'));
    carregarStatusWhatsappOficial();
}

async function sincronizarWhatsappOficial(nomeFilial) {
    const cred = await credenciaisAdminWhatsapp(`Pedir de novo os contatos e o histórico de ${nomeFilial}`);
    if (!cred) return;
    const r = await chamarWhatsappConexao({ acao: 'sincronizar', filial: nomeFilial, ...cred });
    avisar(r.ok ? 'Pedido enviado. O histórico chega aos poucos.' : 'A Meta recusou: ' + (r.erros || [r.erro]).join(' · '));
    carregarStatusWhatsappOficial();
}

async function desconectarWhatsappOficial(nomeFilial) {
    const disparo = ehChaveDisparoWpp(nomeFilial);
    if (!confirm(`Desconectar o ${rotuloConexaoWpp(nomeFilial)} do CRM?\n\n${disparo ? 'Nada mais sai nem chega por ele no CRM.' : 'O número continua normal no celular.'} As conversas já importadas ficam no CRM.`)) return;
    const cred = await credenciaisAdminWhatsapp(`Desconectar o ${rotuloConexaoWpp(nomeFilial)}`);
    if (!cred) return;
    const r = await chamarWhatsappConexao({ acao: 'desconectar', filial: nomeFilial, ...cred });
    avisar(r.ok ? (disparo ? 'Número de disparo desconectado do CRM.' : 'Desconectado do CRM. Para tirar o número da plataforma de vez, use no app: Configurações > Conta > Plataforma Business > Desconectar.') : 'Não foi possível desconectar: ' + r.erro);
    carregarStatusWhatsappOficial();
}

function dataCurtaWhatsappOficial(iso) {
    return iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
}

/** HTML do bloco de uma filial, a partir da linha da view (ou null, se nunca conectou). */
function htmlWhatsappOficial(nomeFilial, c) {
    const nomeJs = escapeHTML(JSON.stringify(nomeFilial));
    if (!c || c.estado === 'desconectado') {
        const antes = c ? `<div class="wpp-oficial-aviso">Desconectado em ${dataCurtaWhatsappOficial(c.desconectado_em)}${c.ultimo_erro ? ' · ' + escapeHTML(c.ultimo_erro) : ''}.</div>` : '';
        return `${antes}<button type="button" class="btn-primary" onclick="conectarWhatsappOficial(${nomeJs})"><i class="fa-brands fa-whatsapp"></i> ${c ? 'Conectar de novo' : 'Conectar WhatsApp da escola'}</button>`;
    }
    const historico = c.historico_sincronizacao_em
        ? (c.historico_progresso != null ? `Histórico: ${c.historico_progresso}% importado` : 'Histórico pedido, aguardando a Meta')
        : (c.coexistencia ? 'Histórico ainda não pedido' : '');
    return `
        <div class="wpp-oficial-linha">
            <span class="filial-chip ${c.estado === 'conectado' ? 'filial-chip-ok' : 'filial-chip-alerta'}">${c.estado === 'conectado' ? 'Conectado' : 'Com erro'}</span>
            <strong>${escapeHTML(c.numero_exibicao || '')}</strong> ${c.nome_verificado ? '· ' + escapeHTML(c.nome_verificado) : ''}
            ${c.coexistencia ? '<span class="filial-chip">Também no app do celular</span>' : ''}
            ${c.extra_campanhas ? '<span class="filial-chip filial-chip-ok" title="Soma capacidade às campanhas de todas as escolas, com limite próprio na Meta">Número extra das campanhas (todas as escolas)</span>' : ''}
        </div>
        <div class="wpp-oficial-detalhe">Conectado em ${dataCurtaWhatsappOficial(c.conectado_em)}${c.conectado_por ? ' por ' + escapeHTML(c.conectado_por) : ''}${historico ? ' · ' + historico : ''}</div>
        ${c.ultimo_erro ? `<div class="wpp-oficial-aviso">${escapeHTML(c.ultimo_erro)}</div>` : ''}
        <label class="filial-opcao" title="Desligado: as conversas deste número entram no CRM, mas nada sai por ele.">
            <input type="checkbox" ${c.usar_no_crm ? 'checked' : ''} onchange="alternarUsoWhatsappOficial(${nomeJs}, this.checked)"> ${c.extra_campanhas ? 'Usar no CRM (convites das campanhas também saem por este número; ligue depois dos modelos aprovados)' : 'Usar no CRM (respostas, modelos e robôs saem por este número)'}
        </label>
        <div class="wpp-oficial-acoes">
            ${c.coexistencia ? `<button type="button" class="btn-secondary" onclick="sincronizarWhatsappOficial(${nomeJs})">Pedir histórico de novo</button>` : ''}
            ${!c.coexistencia ? `<button type="button" class="btn-secondary" onclick="registrarWhatsappOficial(${nomeJs})" title="Número de API (sem app no celular) pendente na Meta: conclui o registro">Registrar na API</button>` : ''}
            <button type="button" class="btn-secondary" onclick="conectarWhatsappOficial(${nomeJs})">Reconectar</button>
            <button type="button" class="btn-secondary wpp-oficial-perigo" onclick="desconectarWhatsappOficial(${nomeJs})">Desconectar do CRM</button>
        </div>`;
}

async function carregarStatusWhatsappOficial() {
    const blocos = document.querySelectorAll('.wpp-oficial[data-filial]');
    const caixaDisparo = document.getElementById('numerosDisparo');
    if (!blocos.length && !caixaDisparo) return;
    const { data, error } = await window.supabaseClient.from('whatsapp_conexoes_status').select('*');
    // Números de disparo (chave "disparo:...") nunca aparecem como número de uma escola.
    const por = new Map((data || []).filter(c => !ehChaveDisparoWpp(c.filial)).map(c => [c.filial, c]));
    blocos.forEach(bloco => {
        bloco.innerHTML = error
            ? `<span class="filial-campo-ajuda">Ainda indisponível (${escapeHTML(error.message)}).</span>`
            : htmlWhatsappOficial(bloco.dataset.filial, por.get(bloco.dataset.filial) || null);
    });
    if (caixaDisparo) await renderizarNumerosDisparo(caixaDisparo, error ? null : (data || []).filter(c => ehChaveDisparoWpp(c.filial)), error);
}

/* NÚMEROS DE DISPARO (04/12/2026) ----------------------------------------------------------------------------------
 * Números de WhatsApp que não pertencem a nenhuma escola: somam capacidade aos envios automáticos (campanhas e avisos
 * do Portal), cada um com o limite do próprio portfólio na Meta. Ficam em whatsapp_conexoes com a chave
 * filial = "disparo:<phone_number_id>" e extra_campanhas = true. Conectar: cadastro incorporado da Meta no fluxo de
 * número só de API (sem o app do celular). Nada sai por eles até ligar "Usar nos disparos" (depois dos modelos
 * aprovados e da forma de pagamento cadastrada na conta). Passo a passo: docs/conectar-numeros-whatsapp.md.
 */
const PREFIXO_DISPARO_WPP = 'disparo:';
const ehChaveDisparoWpp = (filial) => String(filial || '').startsWith(PREFIXO_DISPARO_WPP);
let numerosDisparoCache = [];

/** "WhatsApp de <escola>" ou "número de disparo <número>" (para as mensagens de confirmação). */
function rotuloConexaoWpp(filial) {
    if (!ehChaveDisparoWpp(filial)) return `WhatsApp de ${filial}`;
    const c = numerosDisparoCache.find(x => x.filial === filial);
    return `número de disparo ${c?.numero_exibicao || String(filial).slice(PREFIXO_DISPARO_WPP.length)}`;
}

async function conectarNumeroDisparo() {
    if (!configWhatsappOficial) configWhatsappOficial = await chamarWhatsappConexao({ acao: 'config' });
    const cfg = configWhatsappOficial;
    if (!cfg?.ok || !cfg.appId) { configWhatsappOficial = null; avisar('O app da Meta não está configurado no servidor.'); return; }
    if (!cfg.configId) { configWhatsappOficial = null; avisar('Falta a configuração do cadastro da Meta (WHATSAPP_ES_CONFIG_ID) no servidor.'); return; }
    const confirmou = confirm(
        'Conectar um número de disparo (fora das escolas).\n\n' +
        '1. O número já precisa estar na conta do WhatsApp (WABA) do portfólio, verificado por SMS ou ligação, e SEM o app WhatsApp Business no celular.\n' +
        '2. Na janela da Meta, escolha o portfólio, a conta do WhatsApp e o número.\n' +
        '3. Depois de conectar: "Copiar modelos da agência", esperar a aprovação, cadastrar o cartão da conta e só então ligar "Usar nos disparos".\n\nContinuar?');
    if (!confirmou) return;
    const cred = await credenciaisAdminWhatsapp('Conectar um número de disparo');
    if (!cred) return;
    try {
        await carregarSdkFacebook(cfg.appId, VERSAO_SDK_FACEBOOK);
        const { code, sessao } = await abrirCadastroMeta(cfg.configId, { disparo: true });
        avisar('Conectando o número ao CRM...');
        const r = await chamarWhatsappConexao({
            acao: 'conectar', disparo: true, ...cred, code,
            phoneNumberId: sessao?.phone_number_id || null,
            wabaId: sessao?.waba_id || sessao?.messaging_account_ids?.[0] || null,
            businessId: sessao?.business_id || null,
        });
        if (!r.ok) { avisar('Não foi possível conectar: ' + r.erro); return; }
        const reg = r.registro?.erro ? `\n\nAtenção, o registro na API não terminou: ${r.registro.erro}. Use "Registrar na API".` : '';
        avisar(`Número de disparo ${r.numero || ''} conectado (desligado). Próximo passo: "Copiar modelos da agência".${reg}`);
    } catch (e) {
        avisar(e.message || String(e));
    }
    carregarStatusWhatsappOficial();
}

async function definirTetoNumeroDisparo(chave, atual) {
    const texto = prompt('Teto diário deste número nas campanhas (pessoas por dia).\n\nEm branco: começa no teto inicial das campanhas e sobe sozinho com a qualidade verde. ' +
        'Os avisos do Portal não usam este teto: usam o limite da Meta do portfólio.', atual ?? '');
    if (texto === null) return;
    const teto = texto.trim() === '' ? null : Number(texto.trim());
    if (teto !== null && (!Number.isInteger(teto) || teto < 0)) { avisar('Digite um número inteiro (ex.: 250) ou deixe em branco.'); return; }
    const cred = await credenciaisAdminWhatsapp('Mudar o teto diário do número de disparo');
    if (!cred) return;
    const r = await chamarWhatsappConexao({ acao: 'teto', filial: chave, teto, ...cred });
    if (!r.ok) avisar('Não foi possível salvar: ' + r.erro);
    carregarStatusWhatsappOficial();
}

async function alternarUsoNumeroDisparo(chave, numero, ligar) {
    const texto = ligar
        ? `Usar o número ${numero} nos disparos?\n\nOs convites das campanhas e os avisos do Portal passam a ser divididos entre o número da agência e este. ` +
          'Ligue só depois que os modelos estiverem APROVADOS na conta dele e o cartão estiver cadastrado em Cobrança e pagamentos.'
        : `Parar de enviar pelo número ${numero}? Nada mais sai por ele, nem as respostas a quem escreveu para ele.`;
    if (!confirm(texto)) { carregarStatusWhatsappOficial(); return; }
    const cred = await credenciaisAdminWhatsapp(ligar ? 'Ligar o número nos disparos' : 'Desligar o número dos disparos');
    if (!cred) { carregarStatusWhatsappOficial(); return; }
    const r = await chamarWhatsappConexao({ acao: 'usar_no_crm', filial: chave, ligar, ...cred });
    if (!r.ok) avisar('Não foi possível salvar: ' + r.erro);
    carregarStatusWhatsappOficial();
}

async function copiarModelosNumeroDisparo(chave, numero) {
    if (!confirm(`Copiar todos os modelos APROVADOS da agência (inclusive os do Portal) para a conta do número ${numero}? Cada um entra em análise na Meta; os que já existem lá são pulados.`)) return;
    const cred = await credenciaisAdminWhatsapp(`Copiar os modelos da agência para ${numero}`);
    if (!cred) return;
    avisar('Copiando os modelos (pode levar 1 minuto)...');
    const { data, error } = await window.supabaseClient.functions.invoke('whatsapp-modelos', { body: { acao: 'copiar', filial: chave, ...cred } });
    let r = data;
    if (error) {
        let detalhe = error.message;
        try { const j = await error.context?.json(); if (j?.erro) detalhe = j.erro; } catch (_) { /* sem corpo */ }
        r = { ok: false, erro: detalhe };
    }
    if (!r?.ok) { avisar('Não deu: ' + (r?.erro || '?')); return; }
    const ok = r.resultado.filter(x => x.status).length, pul = r.resultado.filter(x => x.pulado).length, err = r.resultado.filter(x => x.erro);
    avisar(`${ok} modelo(s) enviado(s) para análise, ${pul} pulado(s)${err.length ? `, ${err.length} com erro: ${err.map(x => x.nome + ' (' + x.erro + ')').join('; ')}` : ''}. ` +
        'Acompanhe a aprovação em "Modelos de mensagem (Meta)", escolhendo este número.');
}

function verModelosNumeroDisparo(chave) {
    modelosWppFilial = chave;
    abrirModelosWhatsapp();
}

const ROTULO_QUALIDADE_WPP = { GREEN: ['verde', 'filial-chip-ok'], YELLOW: ['amarela', 'filial-chip-alerta'], RED: ['vermelha', 'filial-chip-alerta'], UNKNOWN: ['sem avaliação', ''] };

function htmlNumeroDisparo(c, saude) {
    const chaveJs = escapeHTML(JSON.stringify(c.filial));
    const numero = c.numero_exibicao || c.phone_number_id;
    const numeroJs = escapeHTML(JSON.stringify(numero));
    if (c.estado === 'desconectado') {
        return `<div class="wpp-oficial-linha"><span class="filial-chip filial-chip-alerta">Desconectado</span> <strong>${escapeHTML(numero)}</strong>
            <span class="filial-campo-ajuda">em ${dataCurtaWhatsappOficial(c.desconectado_em)}${c.ultimo_erro ? ' · ' + escapeHTML(c.ultimo_erro) : ''}</span></div>
            <div class="wpp-oficial-acoes"><button type="button" class="btn-secondary" onclick="conectarNumeroDisparo()">Conectar de novo</button></div>`;
    }
    const [rotQual, classeQual] = ROTULO_QUALIDADE_WPP[String(saude?.quality_rating || '').toUpperCase()] || [saude?.quality_rating ? String(saude.quality_rating) : 'sem leitura ainda', ''];
    const statusMeta = saude?.status ? String(saude.status) : '';
    const limite = saude?.messaging_limit_tier ? String(saude.messaging_limit_tier).replace(/^TIER_/, '') : '';
    return `
        <div class="wpp-oficial-linha">
            <span class="filial-chip ${c.estado === 'conectado' ? 'filial-chip-ok' : 'filial-chip-alerta'}">${c.estado === 'conectado' ? 'Conectado' : 'Com erro'}</span>
            <strong>${escapeHTML(numero)}</strong> ${c.nome_verificado ? '· ' + escapeHTML(c.nome_verificado) : ''}
            <span class="filial-chip ${c.usar_no_crm ? 'filial-chip-ok' : ''}">${c.usar_no_crm ? 'Nos disparos' : 'Desligado'}</span>
        </div>
        <div class="wpp-oficial-linha">
            ${statusMeta ? `<span class="filial-chip ${statusMeta === 'CONNECTED' ? 'filial-chip-ok' : 'filial-chip-alerta'}" title="Situação do número na Meta">Meta: ${escapeHTML(statusMeta === 'CONNECTED' ? 'registrado' : statusMeta)}</span>` : ''}
            <span class="filial-chip ${classeQual}" title="Qualidade do número na Meta (últimos 7 dias)">Qualidade: ${escapeHTML(rotQual)}</span>
            ${limite ? `<span class="filial-chip" title="Limite da Meta: pessoas diferentes por 24 h, por portfólio">Limite: ${escapeHTML(limite)}/24 h</span>` : ''}
            <span class="filial-chip" title="Teto diário deste número nas campanhas">Teto nas campanhas: ${c.teto_campanha != null ? Number(c.teto_campanha) : 'rampa (começa no teto inicial)'}</span>
        </div>
        <div class="wpp-oficial-detalhe">Conectado em ${dataCurtaWhatsappOficial(c.conectado_em)}${c.conectado_por ? ' por ' + escapeHTML(c.conectado_por) : ''}${saude?.verificado_em ? ' · leitura da Meta em ' + dataCurtaWhatsappOficial(saude.verificado_em) : ''}</div>
        ${c.ultimo_erro ? `<div class="wpp-oficial-aviso">${escapeHTML(c.ultimo_erro)}</div>` : ''}
        <label class="filial-opcao" title="Desligado: nada sai por este número.">
            <input type="checkbox" ${c.usar_no_crm ? 'checked' : ''} onchange="alternarUsoNumeroDisparo(${chaveJs}, ${numeroJs}, this.checked)"> Usar nos disparos (campanhas e avisos do Portal)
        </label>
        <div class="wpp-oficial-acoes">
            <button type="button" class="btn-secondary" onclick="registrarWhatsappOficial(${chaveJs})" title="Conclui o registro do número na Cloud API (status PENDING na Meta)">Registrar na API</button>
            <button type="button" class="btn-secondary" onclick="copiarModelosNumeroDisparo(${chaveJs}, ${numeroJs})">Copiar modelos da agência</button>
            <button type="button" class="btn-secondary" onclick="verModelosNumeroDisparo(${chaveJs})">Ver modelos</button>
            <button type="button" class="btn-secondary" onclick="definirTetoNumeroDisparo(${chaveJs}, ${c.teto_campanha != null ? Number(c.teto_campanha) : 'null'})">Teto diário</button>
            <button type="button" class="btn-secondary wpp-oficial-perigo" onclick="desconectarWhatsappOficial(${chaveJs})">Desconectar do CRM</button>
        </div>`;
}

async function renderizarNumerosDisparo(caixa, lista, erro) {
    const topo = `
        <h4 class="filial-grupo">Números de disparo (fora das escolas)</h4>
        <p class="filial-campo-ajuda">Números que só enviam os disparos automáticos (convites das campanhas e avisos do Portal), divididos com o número da agência. Cada portfólio da Meta tem o próprio limite diário. Quem já conversou por um número continua recebendo por ele.</p>
        <button type="button" class="btn-primary" style="margin-bottom:10px;" onclick="conectarNumeroDisparo()"><i class="fa-brands fa-whatsapp"></i> Conectar número de disparo</button>`;
    if (erro) { caixa.innerHTML = topo + `<span class="filial-campo-ajuda">Ainda indisponível (${escapeHTML(erro.message)}).</span>`; return; }
    numerosDisparoCache = lista || [];
    if (!numerosDisparoCache.length) { caixa.innerHTML = topo + '<p class="filial-campo-ajuda">Nenhum número de disparo conectado.</p>'; return; }
    const ids = numerosDisparoCache.map(c => String(c.phone_number_id));
    const { data: saudes } = await window.supabaseClient.from('whatsapp_saude_conta')
        .select('phone_number_id, status, quality_rating, messaging_limit_tier, verificado_em')
        .in('phone_number_id', ids).order('verificado_em', { ascending: false }).limit(ids.length * 4);
    const ultima = new Map();
    (saudes || []).forEach(s => { if (!ultima.has(String(s.phone_number_id))) ultima.set(String(s.phone_number_id), s); });
    caixa.innerHTML = topo + numerosDisparoCache
        .map(c => `<div class="wpp-oficial numero-disparo">${htmlNumeroDisparo(c, ultima.get(String(c.phone_number_id)))}</div>`).join('');
}
