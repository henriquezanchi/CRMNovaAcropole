// ==========================================================
// Seção "Portal" do WhatsApp (29/11/2026, pedido do usuário): "uma sessão específica dentro do CRM para essas
// mensagens, para não misturar com os casos das outras campanhas".
//
// Alunos do Portal do Aluno (portal_contatos, sincronizada do Portal) que escrevem no WhatsApp da agência são
// atendidos pelo robô do Portal (Edge Function portal-responder: Pix da contribuição, situação, acesso ao Portal) e
// as conversas ficam aqui, fora da lista geral. Só administrador vê a seção.
//
// A conversa é o TELEFONE do aluno (chave DDD + 8 dígitos; o aluno pode não ter cadastro no CRM). O chat é o mesmo
// controlador do WhatsApp Unificado (criarChatController, js/whatsapp.js), aberto com
// chatWpp.abrir({ portal: {...} }): balões, tiques, áudio com transcrição, mídia, reações, citações e tempo real
// iguais. Cabeçalho: nome, matrícula, escola, seletor "Robô ligado/desligado" (portal_atendimentos.bot_ligado,
// rpc portal_definir_robo) e aviso quando a pessoa pediu atendente.
// Qualquer mensagem enviada por uma pessoa da equipe para o aluno desliga o robô na conversa (whatsapp-send).
// ==========================================================

let wppSecaoAtual = 'conversas'; // 'conversas' | 'portal'
let wppPortalAtivaChave = null;
let wppCanalPortal = null;
const wppPortalConversasCache = new Map(); // chave -> linha de vw_portal_conversas
let wppPortalFiliais = null; // código do Mercúrio (portal_contatos.filial) -> nome da filial do CRM

function usuarioEhAdminPortal() {
    const u = typeof usuarioLogado === 'function' ? usuarioLogado() : null;
    return !!(u && u.ehAdmin);
}

// Botão "Portal" só para administrador (chamado ao abrir a aba WhatsApp e depois do login).
function atualizarSecoesWpp() {
    const botao = document.getElementById('wppSecaoPortalBtn');
    if (botao) botao.hidden = !usuarioEhAdminPortal();
    if (wppSecaoAtual === 'portal' && !usuarioEhAdminPortal()) trocarSecaoWpp('conversas');
}

function trocarSecaoWpp(secao) {
    if (secao === 'portal' && !usuarioEhAdminPortal()) { avisar('Só administrador vê a seção Portal.'); return; }
    if (secao === wppSecaoAtual) return;
    wppSecaoAtual = secao;
    document.querySelectorAll('#wppSecoes button').forEach(b => {
        const ativo = b.dataset.secao === secao;
        b.classList.toggle('ativo', ativo);
        b.setAttribute('aria-pressed', ativo ? 'true' : 'false');
    });
    document.querySelector('#tab-whatsapp .wpp-sidebar')?.classList.toggle('secao-portal', secao === 'portal');
    // Troca de seção fecha a conversa aberta (cada seção tem a sua lista).
    if (typeof chatWpp !== 'undefined' && chatWpp.fechar) chatWpp.fechar();
    wppContatoAtivoId = null;
    wppPortalAtivaChave = null;
    wppTelefoneNaoIdentAtivo = null;
    const header = document.getElementById('wppChatHeader');
    if (header) header.innerHTML = `<div style="width:36px; height:36px; background:#cbd5e1; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:18px; color:white;"><i class="fa-solid ${secao === 'portal' ? 'fa-graduation-cap' : 'fa-user'}"></i></div><div style="font-size:13px; color:var(--text-muted);">Selecione um contato à esquerda</div>`;
    ['wppChatTagsBlock', 'wppSugestaoIaBox', 'wppChatInputArea'].forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ''; });
    const msgs = document.getElementById('wppMessages');
    if (msgs) msgs.innerHTML = '<div style="text-align:center; font-size:11px; color:#64748b; margin-top:20px;">Selecione um contato para ver a conversa.</div>';
    const search = document.getElementById('wppSearch');
    if (search) search.placeholder = secao === 'portal' ? 'Buscar aluno (nome ou matrícula)' : 'Buscar uma conversa';
    if (secao === 'portal') iniciarEscutaPortalWpp();
    renderizarContatosWpp(search ? search.value : '');
}

function iniciarEscutaPortalWpp() {
    if (wppCanalPortal) return;
    wppCanalPortal = window.supabaseClient
        .channel('wpp-portal-atendimentos')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_atendimentos' }, (payload) => {
            wppExclusaoPortalCache = null;
            if (wppSecaoAtual !== 'portal') return;
            agendarAtualizacaoListaWpp();
            const chave = payload.new?.chave || payload.old?.chave;
            if (chave && chave === wppPortalAtivaChave) {
                const atual = wppPortalConversasCache.get(chave) || {};
                wppPortalConversasCache.set(chave, { ...atual, ...payload.new });
                renderizarCabecalhoPortal(chave);
            }
        })
        .subscribe();
}

// Conversas que estão na seção Portal saem da lista geral (cadastro do CRM e "não identificados"). Cache de 1 min.
let wppExclusaoPortalCache = null;
async function carregarExclusaoPortalWpp() {
    if (wppExclusaoPortalCache && Date.now() - wppExclusaoPortalCache.em < 60_000) return wppExclusaoPortalCache;
    const pessoas = new Set();
    const chaves = new Set();
    for (let inicio = 0; ; inicio += 1000) {
        const { data, error } = await window.supabaseClient.from('vw_portal_conversas')
            .select('chave, pessoaIdentificador').order('chave').range(inicio, inicio + 999);
        if (error) throw error;
        (data || []).forEach(r => { chaves.add(r.chave); if (r.pessoaIdentificador) pessoas.add(String(r.pessoaIdentificador)); });
        if (!data || data.length < 1000) break;
    }
    wppExclusaoPortalCache = { em: Date.now(), pessoas, chaves };
    return wppExclusaoPortalCache;
}

async function carregarFiliaisPortalWpp() {
    if (wppPortalFiliais) return wppPortalFiliais;
    const mapa = new Map();
    const { data } = await window.supabaseClient.from('filiais').select('nome, mercurio_unidade').not('mercurio_unidade', 'is', null);
    (data || []).forEach(f => mapa.set(String(f.mercurio_unidade).trim().toUpperCase(), f.nome));
    wppPortalFiliais = mapa;
    return mapa;
}

// "GYN / BSB" -> "Goiânia - Jardim América / Brasília" (o que existir no cadastro de filiais; senão o código).
function nomeEscolaPortal(codigos, curto) {
    if (!codigos) return '';
    return String(codigos).split('/').map(c => {
        const nome = wppPortalFiliais?.get(c.trim().toUpperCase()) || c.trim();
        return curto ? nome.replace(/^Goiânia - /, '') : nome;
    }).join(' / ');
}

function horaListaPortal(iso) {
    if (!iso) return '';
    return rotuloDataSeparadorWpp(iso) === 'Hoje' ? formatarHoraWpp(iso) : new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

function htmlConversaPortal(c) {
    const ativo = c.chave === wppPortalAtivaChave ? 'active' : '';
    const naoLida = c.ultima_direcao === 'entrada' && (() => {
        const lida = obterUltimasLeiturasWpp()['portal:' + c.chave];
        return !lida || new Date(c.ultima_mensagem_em) > new Date(lida);
    })();
    const preview = c.ultima_mensagem_em ? `${c.ultima_direcao === 'saida' ? 'Você: ' : ''}${(c.ultimo_texto || '').slice(0, 40)}` : 'Sem mensagens ainda';
    return `
        <div class="wpp-contact-item ${ativo} ${naoLida ? 'nao-lida' : ''}" onclick="abrirConversaPortal('${escapeHTML(c.chave)}')">
            <div class="wpp-contact-avatar wpp-portal-avatar"><i class="fa-solid fa-graduation-cap"></i></div>
            <div class="wpp-contact-info" style="flex:1;">
                <div class="wpp-contact-name">${escapeHTML(c.nome || c.chave)}</div>
                <div class="wpp-contact-phone">${escapeHTML(preview)}</div>
                <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                    ${c.filial ? `<div style="font-size:9px; color:var(--text-muted);"><i class="fa-solid fa-building"></i> ${escapeHTML(nomeEscolaPortal(c.filial, true))}</div>` : ''}
                    ${c.matricula ? `<div style="font-size:9px; color:var(--text-muted);">Matr. ${escapeHTML(c.matricula)}</div>` : ''}
                    ${c.pediu_atendente_em && !c.bot_ligado ? '<span class="wpp-portal-badge-atendente" title="Pediu para falar com uma pessoa">🙋 Pediu atendente</span>' : ''}
                    <span class="wpp-portal-chip ${c.bot_ligado ? 'ligado' : ''}" title="Robô do Portal nesta conversa">🤖 ${c.bot_ligado ? 'Robô' : 'Humano'}</span>
                </div>
                ${htmlTimerJanelaWpp(c.ultima_mensagem_em ? { ultima_direcao: c.ultima_direcao, ultima_mensagem_em: c.ultima_mensagem_em } : null)}
            </div>
            <time class="wpp-contact-hora">${escapeHTML(horaListaPortal(c.ultima_mensagem_em))}</time>
            ${naoLida ? '<div class="wpp-contact-nao-lida-dot"></div>' : ''}
        </div>`;
}

async function renderizarConversasPortal(filtro, versao) {
    const lista = document.getElementById('wppContactList');
    if (!lista) return;
    if (!usuarioEhAdminPortal()) { lista.innerHTML = '<div style="padding:16px; font-size:12px; color:var(--text-muted);">Só administrador vê a seção Portal.</div>'; return; }
    const termo = String(filtro || '').trim().toLowerCase();
    await carregarFiliaisPortalWpp().catch(() => null);

    const conversas = [];
    for (let inicio = 0; ; inicio += 500) {
        const { data, error } = await window.supabaseClient.from('vw_portal_conversas').select('*')
            .order('ultima_mensagem_em', { ascending: false, nullsFirst: false }).order('chave').range(inicio, inicio + 499);
        if (versao !== versaoListaWpp) return;
        if (error) { lista.innerHTML = '<p class="wpp-lista-erro" role="alert">Não foi possível carregar as conversas do Portal. <button onclick="filtrarContatosWpp()">Tentar novamente</button></p>'; return; }
        conversas.push(...(data || []));
        if (!data || data.length < 500) break;
    }
    conversas.forEach(c => wppPortalConversasCache.set(c.chave, c));
    const filtradas = conversas.filter(c => !termo || String(c.nome || '').toLowerCase().includes(termo) || String(c.matricula || '').includes(termo));
    // Quem pediu atendente sobe para o topo.
    filtradas.sort((a, b) => (b.pediu_atendente_em && !b.bot_ligado ? 1 : 0) - (a.pediu_atendente_em && !a.bot_ligado ? 1 : 0));

    // Busca: alunos do Portal ainda sem conversa (para mandar o modelo do Portal).
    let novos = [];
    if (termo.length >= 2) {
        const jaListados = new Set(conversas.map(c => c.chave));
        const ehNumero = /^\d+$/.test(termo);
        let q = window.supabaseClient.from('portal_contatos').select('chave, nome, matricula, filial, telefone').limit(15);
        q = ehNumero ? q.eq('matricula', termo) : q.ilike('nome', `%${termo}%`);
        const { data } = await q;
        if (versao !== versaoListaWpp) return;
        novos = (data || []).filter(c => !jaListados.has(c.chave));
    }

    const { count: totalAlunos } = await window.supabaseClient.from('portal_contatos').select('chave', { count: 'exact', head: true });
    if (versao !== versaoListaWpp) return;

    let html = `<div class="wpp-portal-topo">
        <span>${filtradas.length} conversa(s) · ${Number(totalAlunos || 0).toLocaleString('pt-BR')} alunos no Portal</span>
        <button type="button" class="btn-toggle" onclick="sincronizarAlunosPortalWpp(this)" title="Busca de novo a lista de alunos no Portal do Aluno (também roda sozinho todo dia às 6h)"><i class="fa-solid fa-rotate"></i> Atualizar alunos</button>
    </div>`;
    html += filtradas.map(htmlConversaPortal).join('');
    if (novos.length) {
        html += `<div style="padding:8px 14px; font-size:10px; font-weight:700; color:var(--text-muted); text-transform:uppercase;">Alunos do Portal sem conversa</div>`;
        html += novos.map(c => `
            <div class="wpp-contact-item" onclick="iniciarConversaPortal('${escapeHTML(c.chave)}')">
                <div class="wpp-contact-avatar wpp-portal-avatar"><i class="fa-solid fa-graduation-cap"></i></div>
                <div class="wpp-contact-info" style="flex:1;">
                    <div class="wpp-contact-name">${escapeHTML(c.nome || c.chave)}</div>
                    <div class="wpp-contact-phone">${escapeHTML(nomeEscolaPortal(c.filial, true))}${c.matricula ? ' · Matr. ' + escapeHTML(c.matricula) : ''}</div>
                </div>
            </div>`).join('');
    }
    if (!filtradas.length && !novos.length) {
        html += `<div style="padding:16px; font-size:12px; color:var(--text-muted);">${termo ? 'Nenhum aluno encontrado.' : 'Nenhuma conversa do Portal ainda. Quando um aluno do Portal escrever no WhatsApp, a conversa aparece aqui. Para iniciar uma, busque o aluno pelo nome.'}</div>`;
    }
    const rolagem = lista.scrollTop;
    lista.innerHTML = html;
    lista.scrollTop = rolagem;
}

async function sincronizarAlunosPortalWpp(botao) {
    if (botao) botao.disabled = true;
    const { data, error } = await window.supabaseClient.rpc('portal_sincronizar_agora');
    if (botao) botao.disabled = false;
    if (error) { avisar('Não foi possível atualizar: ' + error.message); return; }
    avisar(String(data || 'Atualização pedida.'));
    setTimeout(() => agendarAtualizacaoListaWpp(), 8000);
}

async function iniciarConversaPortal(chave) {
    const { error } = await window.supabaseClient.rpc('portal_abrir_conversa', { p_chave: chave });
    if (error) { avisar('Não foi possível abrir a conversa: ' + error.message); return; }
    wppExclusaoPortalCache = null;
    await abrirConversaPortal(chave);
}

function renderizarCabecalhoPortal(chave) {
    const header = document.getElementById('wppChatHeader');
    const c = wppPortalConversasCache.get(chave);
    if (!header || !c) return;
    const pediu = c.pediu_atendente_em && !c.bot_ligado;
    const quando = c.pediu_atendente_em ? new Date(c.pediu_atendente_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    header.innerHTML = `
        <div style="width:36px; height:36px; background:#0f766e; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:17px; color:white;"><i class="fa-solid fa-graduation-cap"></i></div>
        <div style="flex:1; min-width:0;">
            <div style="font-size:13px; font-weight:600;">${escapeHTML(c.nome || chave)} <span class="wpp-portal-chip ligado" style="margin-left:4px;">Portal do Aluno</span></div>
            <div style="font-size:11px; color:var(--na-green); display:flex; align-items:center; gap:4px; flex-wrap:wrap;">
                <i class="fa-brands fa-whatsapp"></i> ${escapeHTML(c.telefone || '')}
                ${c.matricula ? ` · Matrícula ${escapeHTML(c.matricula)}` : ''}
                ${c.filial ? ` · <i class="fa-solid fa-building"></i> ${escapeHTML(nomeEscolaPortal(c.filial))}` : ''}
            </div>
            ${pediu ? `<div class="wpp-portal-badge-atendente" style="margin-top:4px; display:inline-block;" title="${escapeHTML(c.motivo_atendente || '')}">🙋 Pediu atendente${quando ? ' em ' + escapeHTML(quando) : ''}${c.motivo_atendente ? ' — ' + escapeHTML(String(c.motivo_atendente).slice(0, 80)) : ''}</div>` : ''}
        </div>
        <label class="wpp-portal-robo" title="Ligado: o robô do Portal responde (Pix, situação, acesso). Desligado: só a equipe responde. Mandar mensagem pela equipe desliga sozinho.">
            <input type="checkbox" ${c.bot_ligado ? 'checked' : ''} onchange="alternarRoboPortal('${escapeHTML(chave)}', this.checked, this)">
            <span>${c.bot_ligado ? '🤖 Robô ligado' : '🙋 Robô desligado'}</span>
        </label>
        <button class="icon-btn" title="Buscar nesta conversa" onclick="chatWpp.toggleBuscaConversa()"><i class="fa-solid fa-magnifying-glass"></i></button>
        ${c.pessoaIdentificador ? `<button class="btn-toggle" style="font-size:10px;" title="Abre o cadastro desta pessoa no CRM" onclick="abrirFichaCompletaDoWpp('${escapeHTML(c.pessoaIdentificador)}')"><i class="fa-solid fa-address-card"></i> Cadastro no CRM</button>` : ''}
    `;
}

async function alternarRoboPortal(chave, ligado, input) {
    if (input) input.disabled = true;
    const autor = (typeof usuarioLogado === 'function' && usuarioLogado()?.nome) || obterNomeAtendente() || 'Equipe CRM';
    const { error } = await window.supabaseClient.rpc('portal_definir_robo', { p_chave: chave, p_ligado: !!ligado, p_autor: autor });
    if (input) input.disabled = false;
    if (error) { avisar('Não foi possível mudar o robô: ' + error.message); if (input) input.checked = !ligado; return; }
    const atual = wppPortalConversasCache.get(chave) || {};
    wppPortalConversasCache.set(chave, { ...atual, bot_ligado: !!ligado, ...(ligado ? { pediu_atendente_em: null, motivo_atendente: null } : {}) });
    renderizarCabecalhoPortal(chave);
    agendarAtualizacaoListaWpp();
}

async function abrirConversaPortal(chave) {
    if (!usuarioEhAdminPortal()) return;
    document.querySelector('#tab-whatsapp .wpp-layout')?.classList.add('conversa-aberta');
    wppPortalAtivaChave = chave;
    wppContatoAtivoId = 'portal:' + chave;
    wppTelefoneNaoIdentAtivo = null;
    marcarConversaLidaWpp('portal:' + chave);
    if (typeof wppCanalSugestaoIa !== 'undefined' && wppCanalSugestaoIa) { window.supabaseClient.removeChannel(wppCanalSugestaoIa); wppCanalSugestaoIa = null; }
    ['wppChatTagsBlock', 'wppSugestaoIaBox'].forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ''; });

    let c = wppPortalConversasCache.get(chave);
    const { data } = await window.supabaseClient.from('vw_portal_conversas').select('*').eq('chave', chave).maybeSingle();
    if (data) { c = data; wppPortalConversasCache.set(chave, data); }
    if (!c) {
        const { data: contato } = await window.supabaseClient.from('portal_contatos').select('chave, nome, matricula, filial, telefone').eq('chave', chave).maybeSingle();
        c = { ...(contato || { chave }), bot_ligado: true };
        wppPortalConversasCache.set(chave, c);
    }
    if (wppPortalAtivaChave !== chave) return;
    await carregarFiliaisPortalWpp().catch(() => null);
    renderizarCabecalhoPortal(chave);
    const searchEl = document.getElementById('wppSearch');
    renderizarContatosWpp(searchEl ? searchEl.value : '');
    await chatWpp.abrir({ portal: { chave, telefone: c.telefone, nome: c.nome, escola: nomeEscolaPortal(c.filial, true) } });
}

document.addEventListener('DOMContentLoaded', () => setTimeout(atualizarSecoesWpp, 500));
