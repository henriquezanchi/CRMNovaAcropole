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

// Chamados (02/12/2026, pedido do dono): cada atendimento humano é um chamado (portal_chamados,
// migracao_portal_chamados.sql). Botão "Concluir" fecha o chamado e guarda a conversa na "Gaveta (concluídos)";
// se a pessoa escrever de novo, o banco abre outro chamado e a conversa sai da gaveta sozinha.
// Índices no topo pela rpc portal_chamados_indices. Sem a migração aplicada, nada disso aparece (lista como antes).
// 05/12/2026 (dono): "Selecionar" na lista permite marcar várias conversas e concluir todas de uma vez.
let wppPortalVista = 'abertos'; // 'abertos' | 'gaveta'
let wppPortalSelecionando = false;
const wppPortalSelecao = new Set(); // chaves marcadas
let wppPortalPeriodo = 'mes'; // 'hoje' | '7d' | 'mes'
let wppPortalChamadosOk = false; // tabela/view existe no banco
const wppPortalChamados = new Map(); // chave -> linha de vw_portal_chamado_estado
let wppCanalPortalChamados = null;
const ROTULO_PERIODO_PORTAL = { hoje: 'Hoje', '7d': '7 dias', mes: 'Mês' };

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

// Canal separado: só liga depois de confirmar que a tabela existe (não atrapalha o canal de portal_atendimentos).
function iniciarEscutaChamadosPortalWpp() {
    if (wppCanalPortalChamados || !wppPortalChamadosOk) return;
    wppCanalPortalChamados = window.supabaseClient
        .channel('wpp-portal-chamados')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'portal_chamados' }, () => {
            if (wppSecaoAtual === 'portal') agendarAtualizacaoListaWpp();
        })
        .subscribe();
}

async function carregarChamadosPortalWpp() {
    const linhas = [];
    for (let inicio = 0; ; inicio += 1000) {
        const { data, error } = await window.supabaseClient.from('vw_portal_chamado_estado').select('*').order('chave').range(inicio, inicio + 999);
        if (error) { wppPortalChamadosOk = false; wppPortalChamados.clear(); return; }
        linhas.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    wppPortalChamadosOk = true;
    wppPortalChamados.clear();
    linhas.forEach(l => wppPortalChamados.set(l.chave, l));
    iniciarEscutaChamadosPortalWpp();
}

async function carregarIndicesPortalWpp() {
    if (!wppPortalChamadosOk) return null;
    const { data, error } = await window.supabaseClient.rpc('portal_chamados_indices', { p_periodo: wppPortalPeriodo });
    if (error) return null;
    return Array.isArray(data) ? data[0] : data;
}

function htmlIndicesPortal(ind, nAbertas, nGaveta) {
    if (!wppPortalChamadosOk) return '';
    const n = v => Number(v || 0).toLocaleString('pt-BR');
    const periodo = Object.entries(ROTULO_PERIODO_PORTAL).map(([k, r]) =>
        `<button type="button" class="${k === wppPortalPeriodo ? 'ativo' : ''}" aria-pressed="${k === wppPortalPeriodo}" onclick="trocarPeriodoPortalWpp('${k}')">${r}</button>`).join('');
    return `<div class="wpp-portal-chamados">
        ${ind ? `<div class="wpp-portal-indices">
            <div class="wpp-portal-indice" title="Chamados abertos no período"><strong>${n(ind.realizados)}</strong><span>Atendimentos realizados</span></div>
            <div class="wpp-portal-indice aberto" title="Chamados em aberto agora (qualquer data)"><strong>${n(ind.em_aberto)}</strong><span>Em aberto</span></div>
            <div class="wpp-portal-indice concluido" title="Chamados concluídos no período"><strong>${n(ind.concluidos)}</strong><span>Concluídos</span></div>
        </div>` : ''}
        <div class="wpp-portal-filtros">
            <div class="wpp-portal-abas" role="group" aria-label="Conversas">
                <button type="button" class="${wppPortalVista === 'abertos' ? 'ativo' : ''}" aria-pressed="${wppPortalVista === 'abertos'}" onclick="trocarVistaPortalWpp('abertos')">Conversas (${n(nAbertas)})</button>
                <button type="button" class="${wppPortalVista === 'gaveta' ? 'ativo' : ''}" aria-pressed="${wppPortalVista === 'gaveta'}" onclick="trocarVistaPortalWpp('gaveta')"><i class="fa-solid fa-box-archive"></i> Gaveta (concluídos) (${n(nGaveta)})</button>
            </div>
            <div class="wpp-portal-periodo" role="group" aria-label="Período dos índices">${periodo}</div>
        </div>
    </div>`;
}

function trocarVistaPortalWpp(vista) {
    if (vista === wppPortalVista) return;
    wppPortalVista = vista;
    agendarAtualizacaoListaWpp();
}

function trocarPeriodoPortalWpp(periodo) {
    if (periodo === wppPortalPeriodo) return;
    wppPortalPeriodo = periodo;
    agendarAtualizacaoListaWpp();
}

function portalNaGaveta(chave) {
    return !!(wppPortalChamadosOk && wppPortalChamados.get(chave)?.na_gaveta);
}

function autorPortalWpp() {
    return (typeof usuarioLogado === 'function' && usuarioLogado()?.nome) || obterNomeAtendente() || 'Equipe CRM';
}

async function concluirChamadoPortal(chave, botao) {
    if (botao) botao.disabled = true;
    const { error } = await window.supabaseClient.rpc('portal_chamado_concluir', { p_chave: chave, p_autor: autorPortalWpp(), p_nota: null });
    if (botao) botao.disabled = false;
    if (error) { avisar('Não foi possível concluir: ' + error.message); return; }
    wppPortalChamados.set(chave, { ...(wppPortalChamados.get(chave) || { chave }), aberto_id: null, na_gaveta: true, ultimo_concluido_em: new Date().toISOString(), ultimo_concluido_por: autorPortalWpp() });
    avisar('Atendimento concluído e guardado na gaveta.');
    renderizarCabecalhoPortal(chave);
    agendarAtualizacaoListaWpp();
}

function alternarSelecaoPortalWpp(ligar) {
    wppPortalSelecionando = ligar === undefined ? !wppPortalSelecionando : !!ligar;
    if (!wppPortalSelecionando) wppPortalSelecao.clear();
    agendarAtualizacaoListaWpp();
}

function marcarConversaPortal(chave, marcada) {
    if (marcada) wppPortalSelecao.add(chave); else wppPortalSelecao.delete(chave);
    const barra = document.getElementById('wppPortalBarraSelecao');
    if (barra) barra.outerHTML = htmlBarraSelecaoPortal();
}

function marcarTodasPortal(marcar) {
    document.querySelectorAll('#wppContactList input[data-chave-portal]').forEach(i => { i.checked = marcar; marcarConversaPortal(i.dataset.chavePortal, marcar); });
}

function htmlBarraSelecaoPortal() {
    if (!wppPortalSelecionando) return '<span id="wppPortalBarraSelecao" hidden></span>';
    const n = wppPortalSelecao.size;
    return `<div id="wppPortalBarraSelecao" class="wpp-portal-barra-selecao">
        <span>${n} selecionada(s)</span>
        <button type="button" class="btn-toggle" onclick="marcarTodasPortal(true)">Todas</button>
        <button type="button" class="btn-toggle" onclick="marcarTodasPortal(false)">Nenhuma</button>
        <button type="button" class="btn-toggle wpp-portal-concluir" ${n ? '' : 'disabled'} onclick="concluirSelecionadasPortal(this)"><i class="fa-solid fa-check"></i> Concluir ${n ? n : ''}</button>
        <button type="button" class="btn-toggle" onclick="alternarSelecaoPortalWpp(false)">Cancelar</button>
    </div>`;
}

async function concluirSelecionadasPortal(botao) {
    const chaves = [...wppPortalSelecao];
    if (!chaves.length) return;
    if (botao) botao.disabled = true;
    let ok = 0; const erros = [];
    for (const chave of chaves) {
        const { error } = await window.supabaseClient.rpc('portal_chamado_concluir', { p_chave: chave, p_autor: autorPortalWpp(), p_nota: null });
        if (error) { erros.push(error.message); continue; }
        ok++;
        wppPortalChamados.set(chave, { ...(wppPortalChamados.get(chave) || { chave }), aberto_id: null, na_gaveta: true, ultimo_concluido_em: new Date().toISOString(), ultimo_concluido_por: autorPortalWpp() });
    }
    avisar(`${ok} conversa(s) concluída(s) e guardada(s) na gaveta.` + (erros.length ? ` ${erros.length} falharam: ${erros[0]}` : ''));
    wppPortalSelecao.clear();
    wppPortalSelecionando = false;
    if (wppPortalAtivaChave) renderizarCabecalhoPortal(wppPortalAtivaChave);
    agendarAtualizacaoListaWpp();
}

async function reabrirChamadoPortal(chave, botao) {
    if (botao) botao.disabled = true;
    const { error } = await window.supabaseClient.rpc('portal_chamado_reabrir', { p_chave: chave, p_autor: autorPortalWpp() });
    if (botao) botao.disabled = false;
    if (error) { avisar('Não foi possível reabrir: ' + error.message); return; }
    wppPortalChamados.set(chave, { ...(wppPortalChamados.get(chave) || { chave }), na_gaveta: false });
    avisar('Atendimento reaberto.');
    renderizarCabecalhoPortal(chave);
    agendarAtualizacaoListaWpp();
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
    const selecao = wppPortalSelecionando && !portalNaGaveta(c.chave)
        ? `<input type="checkbox" class="wpp-portal-check" data-chave-portal="${escapeHTML(c.chave)}" ${wppPortalSelecao.has(c.chave) ? 'checked' : ''} aria-label="Selecionar conversa" onclick="event.stopPropagation()" onchange="marcarConversaPortal(this.dataset.chavePortal, this.checked)">`
        : '';
    return `
        <div class="wpp-contact-item ${ativo} ${naoLida ? 'nao-lida' : ''}" onclick="abrirConversaPortal('${escapeHTML(c.chave)}')">
            ${selecao}
            <div class="wpp-contact-avatar wpp-portal-avatar"><i class="fa-solid fa-graduation-cap"></i></div>
            <div class="wpp-contact-info" style="flex:1;">
                <div class="wpp-contact-name">${escapeHTML(c.nome || c.chave)}</div>
                <div class="wpp-contact-phone">${escapeHTML(preview)}</div>
                <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                    ${c.filial ? `<div style="font-size:9px; color:var(--text-muted);"><i class="fa-solid fa-building"></i> ${escapeHTML(nomeEscolaPortal(c.filial, true))}</div>` : ''}
                    ${c.matricula ? `<div style="font-size:9px; color:var(--text-muted);">Matr. ${escapeHTML(c.matricula)}</div>` : ''}
                    ${c.pediu_atendente_em && !c.bot_ligado ? '<span class="wpp-portal-badge-atendente" title="Pediu para falar com uma pessoa">🙋 Pediu atendente</span>' : ''}
                    <span class="wpp-portal-chip ${c.bot_ligado ? 'ligado' : ''}" title="Robô do Portal nesta conversa">🤖 ${c.bot_ligado ? 'Robô' : 'Humano'}</span>
                    ${htmlChipChamadoPortal(c.chave)}
                </div>
                ${htmlTimerJanelaWpp(c.ultima_mensagem_em ? { ultima_direcao: c.ultima_direcao, ultima_mensagem_em: c.ultima_mensagem_em } : null)}
            </div>
            <time class="wpp-contact-hora">${escapeHTML(horaListaPortal(c.ultima_mensagem_em))}</time>
            ${naoLida ? '<div class="wpp-contact-nao-lida-dot"></div>' : ''}
        </div>`;
}

function dataCurtaPortal(iso) {
    return iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
}

function htmlChipChamadoPortal(chave) {
    if (!wppPortalChamadosOk) return '';
    const e = wppPortalChamados.get(chave);
    if (!e) return '';
    if (e.na_gaveta) return `<span class="wpp-portal-chip concluido" title="Concluído${e.ultimo_concluido_por ? ' por ' + escapeHTML(e.ultimo_concluido_por) : ''}">✔ Concluído ${escapeHTML(dataCurtaPortal(e.ultimo_concluido_em))}</span>`;
    if (e.aberto_id) return `<span class="wpp-portal-chip aberto" title="Chamado aberto em ${escapeHTML(dataCurtaPortal(e.aberto_em))}${e.aberto_atendente ? ' · ' + escapeHTML(e.aberto_atendente) : ''}">Chamado aberto</span>`;
    return '';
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
    // Chamados e índices: se a migração ainda não estiver no banco, seguem vazios e a lista fica como antes.
    await carregarChamadosPortalWpp().catch(() => { wppPortalChamadosOk = false; });
    const indices = await carregarIndicesPortalWpp().catch(() => null);
    if (versao !== versaoListaWpp) return;
    const nGaveta = conversas.filter(c => portalNaGaveta(c.chave)).length;
    const nAbertas = conversas.length - nGaveta;
    const daVista = conversas.filter(c => !wppPortalChamadosOk || (wppPortalVista === 'gaveta') === portalNaGaveta(c.chave));
    const filtradas = daVista.filter(c => !termo || String(c.nome || '').toLowerCase().includes(termo) || String(c.matricula || '').includes(termo));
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
        <span style="display:flex; gap:4px;">
            ${wppPortalChamadosOk && wppPortalVista === 'abertos' ? `<button type="button" class="btn-toggle ${wppPortalSelecionando ? 'ativo' : ''}" aria-pressed="${wppPortalSelecionando}" onclick="alternarSelecaoPortalWpp()" title="Marcar várias conversas e concluir todas de uma vez"><i class="fa-solid fa-list-check"></i> Selecionar</button>` : ''}
            <button type="button" class="btn-toggle" onclick="abrirDisparoPortal()" title="Disparo do aviso de pagamento (modelo do Portal) para os alunos das escolas"><i class="fa-solid fa-paper-plane"></i> Aviso de pagamento</button>
            <button type="button" class="btn-toggle" onclick="sincronizarAlunosPortalWpp(this)" title="Busca de novo a lista de alunos no Portal do Aluno (também roda sozinho todo dia às 6h)"><i class="fa-solid fa-rotate"></i> Atualizar alunos</button>
        </span>
    </div>`;
    html += htmlIndicesPortal(indices, nAbertas, nGaveta);
    if (wppPortalVista !== 'abertos') { wppPortalSelecionando = false; wppPortalSelecao.clear(); }
    html += htmlBarraSelecaoPortal();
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
        html += `<div style="padding:16px; font-size:12px; color:var(--text-muted);">${termo ? 'Nenhum aluno encontrado.' : wppPortalChamadosOk && wppPortalVista === 'gaveta' ? 'A gaveta está vazia. Conversas concluídas aparecem aqui.' : 'Nenhuma conversa do Portal ainda. Quando um aluno do Portal escrever no WhatsApp, a conversa aparece aqui. Para iniciar uma, busque o aluno pelo nome.'}</div>`;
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
        ${!wppPortalChamadosOk ? '' : portalNaGaveta(chave)
            ? `<button class="btn-toggle wpp-portal-reabrir" title="Tira da gaveta e reabre o atendimento" onclick="reabrirChamadoPortal('${escapeHTML(chave)}', this)"><i class="fa-solid fa-box-open"></i> Reabrir</button>`
            : `<button class="btn-toggle wpp-portal-concluir" title="Marca o atendimento como concluído e guarda a conversa na gaveta. Se a pessoa escrever de novo, ela volta sozinha." onclick="concluirChamadoPortal('${escapeHTML(chave)}', this)"><i class="fa-solid fa-check"></i> Concluir</button>`}
        <button class="icon-btn" title="Buscar nesta conversa" onclick="chatWpp.toggleBuscaConversa()"><i class="fa-solid fa-magnifying-glass"></i></button>
        ${c.pessoaIdentificador ? `<button class="btn-toggle" style="font-size:10px;" title="Abre o cadastro desta pessoa no CRM" onclick="abrirFichaCompletaDoWpp('${escapeHTML(c.pessoaIdentificador)}')"><i class="fa-solid fa-address-card"></i> Cadastro no CRM</button>` : ''}
    `;
}

async function alternarRoboPortal(chave, ligado, input) {
    if (input) input.disabled = true;
    const autor = autorPortalWpp();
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

// ==========================================================
// Disparo do aviso de pagamento (30/11/2026). Edge Function portal-disparo (admin + senha): "estado" (modelo na
// Meta, limite/qualidade do número), "preparar" (lista vinda do Portal, sem enviar), "iniciar" (só com o modelo
// APROVADO), "pausar", "cancelar". O envio é feito pelo trabalhador (cron a cada minuto) no ritmo do disparo,
// das 8h às 20h. Só para no limite diário da Meta (o resto sai depois, sozinho), em qualidade VERMELHA (avisa o admin)
// ou pelo botão. Quem pediu para não receber (portal_nao_contatar) é pulado.
// Progresso pela rpc portal_disparo_progresso (só números) a cada 5 s enquanto o painel está aberto.
// ==========================================================

// Escolas da cobrança pelo Portal (escopo de configCobranca() no Portal, src/lib/spread.ts).
const ESCOLAS_DISPARO_PORTAL = [
    ['BSB', 'Brasília'], ['ACL', 'Águas Claras'], ['APS', 'Anápolis'], ['BGA', 'Barra do Garças'], ['CAT', 'Catalão'],
    ['GYN', 'Goiânia Universitário'], ['JAM', 'Goiânia Jardim América'], ['STO', 'Goiânia Setor Oeste'],
    ['GAR', 'Goiânia Garavelo'], ['GY2', 'Goiânia II'], ['ELD', 'Goiânia Eldorado'], ['PER', 'Goiânia Cidade Jardim'],
    ['ALT', 'Alto da Glória'], ['RVD', 'Rio Verde'], ['ASN', 'Asa Norte'], ['LGS', 'Lago Sul'],
];
// Lago Sul (LGS) entra na cobrança a partir de dez/2026 (dono, 04/12). Asa Norte (ASN) aberta em 04/12/2026.
// Modelo do disparo (04/12/2026, decisão do dono: Jardim América recebe o convite na campanha de 05 a 10/12).
const MODELOS_DISPARO_PORTAL = {
    aviso: { rotulo: 'Aviso de contribuição', ajuda: 'Modelo portal_contribuicao_disponivel: avisa o mês da contribuição a pagar pelo Portal, por Pix. Só vai a quem tem contribuição a pagar.' },
    convite: { rotulo: 'Convite para conhecer o Portal', ajuda: 'Modelo portal_aluno_convite (marketing): "A Nova Acrópole {escola} agora tem o Portal do Aluno...", com os botões "Acessar o Portal" e "Parar mensagens". Vai só a membros, sem olhar a contribuição, e não vai a quem já entrou no Portal. Ao escolher o convite, as escolas ficam desmarcadas: marque só as que recebem o convite.' },
};
const ROTULO_EXCLUIDO_PORTAL = {
    emDia: 'Em dia (nada a pagar)', semWhatsapp: 'Sem celular válido', isentos: 'Isentos', semComposicao: 'Sem valor de contribuição',
    telefoneDuplicado: 'Telefone repetido (vai 1 vez)', negociando: 'Em negociação', pixAutomatico: 'Com Pix Automático',
    semPix: 'Escola sem Pix liberado', mesAntigo: 'Mês em aberto há mais de 12 meses (conferir a ficha)',
    naoMembros: 'Alunos do 1º nível (não membros)', jaEntrouNoPortal: 'Já entraram no Portal',
};
const ROTULO_STATUS_DISPARO = { preparado: 'Preparado', enviando: 'Enviando', pausado: 'Pausado', concluido: 'Concluído', cancelado: 'Cancelado' };
let disparoPortalSenhaHash = null;
let disparoPortalEstado = null;
let disparoPortalPreparado = null;
let disparoPortalAcompanhado = null;
let disparoPortalTimer = null;

function modeloDisparoPortal() {
    return document.getElementById('disparoPortalModelo')?.value === 'convite' ? 'convite' : 'aviso';
}

/** Troca de modelo: ajuda, "só membros" fixo no convite, escolas desmarcadas e estado do modelo consultado de novo. */
function trocarModeloDisparoPortal() {
    const modelo = modeloDisparoPortal();
    const ajuda = document.getElementById('disparoPortalModeloAjuda');
    if (ajuda) ajuda.textContent = MODELOS_DISPARO_PORTAL[modelo].ajuda;
    const membros = document.getElementById('disparoPortalSomenteMembros');
    if (membros) { if (modelo === 'convite') membros.checked = true; membros.disabled = modelo === 'convite'; }
    if (modelo === 'convite') document.querySelectorAll('#disparoPortalEscolas input[type=checkbox]').forEach(c => { c.checked = false; });
    disparoPortalPreparado = null;
    disparoPortalEstado = null;
    document.getElementById('disparoPortalPrevia').innerHTML = '';
    ESCOLAS_DISPARO_PORTAL.forEach(([s]) => { const el = document.getElementById('disparoPortalN_' + s); if (el) el.textContent = ''; });
    if (disparoPortalSenhaHash) carregarEstadoDisparoPortal();
}

async function chamarDisparoPortal(corpo) {
    const usuario = typeof usuarioLogado === 'function' ? usuarioLogado() : null;
    if (!usuario || !usuario.ehAdmin) { avisar('Só administrador mexe no disparo do Portal.'); return null; }
    if (!disparoPortalSenhaHash) {
        const campo = document.getElementById('disparoPortalSenha');
        const senha = (campo?.value || '').trim();
        if (!senha) { avisar('Digite a sua senha do CRM no campo "Senha".'); campo?.focus(); return null; }
        disparoPortalSenhaHash = await calcularHashSenha(senha);
        campo.value = '';
    }
    const { data, error } = await window.supabaseClient.functions.invoke('portal-disparo', {
        body: { ...corpo, usuario: usuario.nome, senhaHash: disparoPortalSenhaHash },
    });
    if (error) {
        let detalhe = error.message;
        try { const j = await error.context?.json(); if (j?.erro) detalhe = j.erro; } catch (_) { /* sem corpo */ }
        if (/senha/i.test(detalhe)) disparoPortalSenhaHash = null;
        return { ok: false, erro: detalhe };
    }
    return data || { ok: false, erro: 'Sem resposta do servidor.' };
}

function abrirDisparoPortal() {
    if (!usuarioEhAdminPortal()) { avisar('Só administrador mexe no disparo do Portal.'); return; }
    document.getElementById('modalDisparoPortal').classList.add('open');
    document.getElementById('overlayModalDisparoPortal').classList.add('active');
    const escolas = document.getElementById('disparoPortalEscolas');
    if (!escolas.dataset.montado) {
        escolas.innerHTML = `<label class="disparo-portal-escola todas"><input type="checkbox" checked onchange="document.querySelectorAll('#disparoPortalEscolas input[data-sigla]').forEach(c => c.checked = this.checked)"> <strong>Todas</strong></label>` +
            ESCOLAS_DISPARO_PORTAL.map(([s, n]) => `<label class="disparo-portal-escola"><input type="checkbox" data-sigla="${s}" checked> ${escapeHTML(n)} <span class="disparo-portal-n" id="disparoPortalN_${s}"></span></label>`).join('');
        escolas.dataset.montado = '1';
    }
    if (disparoPortalSenhaHash) carregarEstadoDisparoPortal();
    else document.getElementById('disparoPortalEstado').innerHTML = '<p class="filial-campo-ajuda">Digite a senha e clique em "Consultar" para ver o modelo na Meta e o limite do número.</p>';
    carregarHistoricoDisparoPortal();
    if (!disparoPortalTimer) disparoPortalTimer = setInterval(atualizarProgressoDisparoPortal, 5000);
}

function fecharDisparoPortal() {
    document.getElementById('modalDisparoPortal').classList.remove('open');
    document.getElementById('overlayModalDisparoPortal').classList.remove('active');
    if (disparoPortalTimer) { clearInterval(disparoPortalTimer); disparoPortalTimer = null; }
}

async function carregarEstadoDisparoPortal() {
    const caixa = document.getElementById('disparoPortalEstado');
    caixa.innerHTML = '<p class="filial-campo-ajuda">Consultando a Meta...</p>';
    const r = await chamarDisparoPortal({ acao: 'estado', modelo: modeloDisparoPortal() });
    if (!r) { caixa.innerHTML = ''; return; }
    if (!r.ok) { caixa.innerHTML = `<p class="wpp-oficial-aviso" role="alert">${escapeHTML(r.erro)}</p>`; return; }
    disparoPortalEstado = r;
    const s = r.saude || {};
    const aprovado = r.modelo === 'APPROVED';
    const qualidade = { GREEN: 'verde', YELLOW: 'amarela', RED: 'vermelha' }[s.qualidade] || (s.qualidade || '?');
    caixa.innerHTML = `
        <div class="disparo-portal-chips">
            <span class="filial-chip ${aprovado ? 'filial-chip-ok' : 'filial-chip-alerta'}">Modelo ${escapeHTML(r.nomeModelo || '')}: ${aprovado ? 'aprovado' : escapeHTML(r.modelo === 'PENDING' ? 'em análise na Meta' : r.modelo)}</span>
            <span class="filial-chip ${s.qualidade === 'GREEN' ? 'filial-chip-ok' : 'filial-chip-alerta'}">Qualidade do número: ${escapeHTML(qualidade)}</span>
            <span class="filial-chip">Limite da Meta: ${Number(s.limite || 0)} pessoas/24 h</span>
            <span class="filial-chip">Já usadas nas últimas 24 h: ${Number(s.usados24h || 0)}</span>
            <span class="filial-chip ${s.vagas > 0 ? 'filial-chip-ok' : 'filial-chip-alerta'}">Vagas agora: ${Number(s.vagas || 0)}${(r.numeros || []).length > 1 ? ' (todos os números)' : ''}</span>
        </div>
        ${(r.numeros || []).length > 1 ? `<p class="filial-campo-ajuda">Divididos entre ${r.numeros.map(n => `${escapeHTML(n.numero)}: ${Number(n.vagas || 0)} vagas`).join(' · ')}. Quem já conversou por um número recebe por ele.</p>` : ''}
        <p class="filial-campo-ajuda">Envio das ${escapeHTML(r.horario)}. O limite conta todas as mensagens que iniciam conversa (campanhas inclusive); o que não couber hoje sai sozinho quando abrir vaga. ${aprovado ? '' : '<strong>Enquanto o modelo não for aprovado, dá para preparar e conferir a lista, mas não para enviar.</strong>'}</p>`;
    if (disparoPortalPreparado) renderizarPreviaDisparoPortal();
}

async function prepararDisparoPortal() {
    const filiais = [...document.querySelectorAll('#disparoPortalEscolas input[data-sigla]:checked')].map(c => c.dataset.sigla);
    if (!filiais.length) { avisar('Escolha ao menos uma escola.'); return; }
    const botao = document.getElementById('disparoPortalPrepararBtn');
    const previa = document.getElementById('disparoPortalPrevia');
    botao.disabled = true;
    previa.innerHTML = '<p class="filial-campo-ajuda">Buscando a lista no Portal (pode levar até 1 minuto)...</p>';
    // Só membros (04/12/2026, decisão do dono): a campanha de pagamento não vai a aluno do 1º nível.
    const modelo = modeloDisparoPortal();
    const somenteMembros = modelo === 'convite' || document.getElementById('disparoPortalSomenteMembros')?.checked !== false;
    const r = await chamarDisparoPortal({ acao: 'preparar', filiais, somenteMembros, modelo });
    botao.disabled = false;
    if (!r) { previa.innerHTML = ''; return; }
    if (!r.ok) { previa.innerHTML = `<p class="wpp-oficial-aviso" role="alert">${escapeHTML(r.erro)}</p>`; return; }
    disparoPortalPreparado = r;
    if (!disparoPortalEstado) await carregarEstadoDisparoPortal();
    renderizarPreviaDisparoPortal();
    carregarHistoricoDisparoPortal();
}

function renderizarPreviaDisparoPortal() {
    const r = disparoPortalPreparado;
    const previa = document.getElementById('disparoPortalPrevia');
    if (!r) { previa.innerHTML = ''; return; }
    ESCOLAS_DISPARO_PORTAL.forEach(([s]) => {
        const el = document.getElementById('disparoPortalN_' + s);
        const p = r.porFilial?.[s];
        if (el) el.textContent = p ? `${p.elegiveis} de ${p.ativos}` : '';
    });
    const excl = Object.entries(r.excluidos || {}).filter(([, n]) => n > 0)
        .map(([k, n]) => `<li>${escapeHTML(ROTULO_EXCLUIDO_PORTAL[k] || k)}: <strong>${Number(n)}</strong></li>`).join('');
    const meses = Object.entries(r.porMes || {}).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${escapeHTML(m)}: ${n}`).join(' · ');
    const amostra = (r.amostra || []).map(a => `<li>${escapeHTML(a.texto)}</li>`).join('');
    // O estado consultado tem de ser o do mesmo modelo da lista (aviso ou convite).
    const aprovado = disparoPortalEstado?.modelo === 'APPROVED' && (!r.nomeModelo || disparoPortalEstado?.nomeModelo === r.nomeModelo);
    const vagas = Number(disparoPortalEstado?.saude?.vagas ?? 0);
    const convite = r.modelo === 'convite';
    const custoMsg = Number(r.custoPorMensagem || 0.035).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
    previa.innerHTML = `
        <h4 class="filial-grupo">2. Conferir</h4>
        <p style="font-size:13px;"><strong>Modelo: ${escapeHTML(MODELOS_DISPARO_PORTAL[convite ? 'convite' : 'aviso'].rotulo)}</strong></p>
        <p style="font-size:13px;"><strong>${Number(r.naFila)}</strong> pessoa(s) vão receber ${convite ? 'o convite' : 'o aviso'}${r.jaRecebeu ? ` (${r.jaRecebeu} já ${convite ? 'receberam o convite' : 'receberam o aviso do mesmo mês'} e ficam de fora)` : ''}${r.pediramParaSair ? ` · ${r.pediramParaSair} pediram para não receber mensagens e ficam de fora` : ''}. Ao lado de cada escola: quantos recebem, de quantos ativos.</p>
        ${meses ? `<p class="filial-campo-ajuda">Mês no aviso: ${meses}</p>` : ''}
        ${excl ? `<details><summary style="font-size:12px;">Quem ficou de fora e por quê</summary><ul class="disparo-portal-lista">${excl}</ul></details>` : ''}
        ${amostra ? `<details open><summary style="font-size:12px;">Como a mensagem chega (5 primeiras)</summary><ul class="disparo-portal-lista">${amostra}</ul></details>` : ''}
        <h4 class="filial-grupo">3. Enviar</h4>
        <div class="disparo-portal-confirmar">
            <p>Enviar para <strong>${Number(r.naFila)} pessoas</strong>? Custo estimado <strong>${escapeHTML(r.custoEstimado)}</strong> (R$ ${custoMsg} por mensagem ${convite ? 'de marketing, estimativa a conferir na fatura da Meta' : 'de utilidade'}).</p>
            ${vagas < r.naFila ? `<p class="wpp-oficial-aviso">Limite diário da Meta: agora cabem cerca de <strong>${vagas}</strong>. Os outros ${Number(r.naFila) - vagas} ficam na fila e recebem depois, sozinhos (em geral no dia seguinte). Ninguém é perdido.</p>` : ''}
            ${aprovado ? '' : '<p class="wpp-oficial-aviso">O modelo ainda não foi aprovado pela Meta. O botão libera quando for aprovado (clique em "Consultar" de novo).</p>'}
            <label style="font-size:12px; display:flex; gap:6px; align-items:center; margin:6px 0;"><input type="checkbox" id="disparoPortalCiente" ${aprovado && r.naFila ? '' : 'disabled'}> Conferi a lista e quero enviar agora.</label>
            <button class="btn-primary disparo-portal-enviar" ${aprovado && r.naFila ? '' : 'disabled'} onclick="iniciarDisparoPortal(${Number(r.disparoId)})"><i class="fa-solid fa-paper-plane"></i> Enviar para ${Number(r.naFila)} pessoas</button>
            <button class="btn-secondary" onclick="acaoDisparoPortal('cancelar', ${Number(r.disparoId)})">Descartar esta lista</button>
        </div>`;
}

async function iniciarDisparoPortal(id) {
    if (!document.getElementById('disparoPortalCiente')?.checked) { avisar('Marque "Conferi a lista e quero enviar agora".'); return; }
    const r = await chamarDisparoPortal({ acao: 'iniciar', disparoId: id });
    if (!r) return;
    if (!r.ok) { avisar(r.erro); return; }
    avisar('Disparo iniciado. Acompanhe o progresso abaixo.');
    disparoPortalPreparado = null;
    document.getElementById('disparoPortalPrevia').innerHTML = '';
    disparoPortalAcompanhado = id;
    carregarHistoricoDisparoPortal();
}

async function acaoDisparoPortal(acao, id) {
    const r = await chamarDisparoPortal({ acao, disparoId: id });
    if (!r) return;
    if (!r.ok) { avisar(r.erro); return; }
    avisar(acao === 'pausar' ? 'Disparo pausado.' : acao === 'cancelar' ? 'Disparo cancelado.' : 'Disparo retomado.');
    if (acao === 'cancelar' && disparoPortalPreparado?.disparoId === id) { disparoPortalPreparado = null; document.getElementById('disparoPortalPrevia').innerHTML = ''; }
    carregarHistoricoDisparoPortal();
}

async function carregarHistoricoDisparoPortal() {
    const caixa = document.getElementById('disparoPortalHistorico');
    if (!caixa) return;
    const { data, error } = await window.supabaseClient.from('portal_disparos')
        .select('id, criado_em, criado_por, filiais, status, total, enviados, falhas, pulados, motivo, retomar_em, teste, modelo')
        .order('id', { ascending: false }).limit(15);
    if (error) { caixa.innerHTML = `<p class="wpp-oficial-aviso">Não foi possível carregar o histórico: ${escapeHTML(error.message)}</p>`; return; }
    const lista = data || [];
    const ativo = lista.find(d => d.status === 'enviando' || d.status === 'pausado');
    if (!disparoPortalAcompanhado && ativo) disparoPortalAcompanhado = ativo.id;
    caixa.innerHTML = lista.length ? `<table class="disparo-portal-tabela"><thead><tr><th>#</th><th>Quando</th><th>Escolas</th><th>Situação</th><th>Total</th><th>Enviados</th><th>Falhas</th><th></th></tr></thead><tbody>${lista.map(d => `
        <tr>
            <td>${d.id}${d.teste ? ' (teste)' : ''}${d.modelo === 'portal_aluno_convite' ? '<br><small>convite</small>' : ''}</td>
            <td>${escapeHTML(new Date(d.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }))}<br><small>${escapeHTML(d.criado_por || '')}</small></td>
            <td><small>${escapeHTML((d.filiais || []).length === ESCOLAS_DISPARO_PORTAL.length ? 'todas' : (d.filiais || []).join(', '))}</small></td>
            <td title="${escapeHTML(d.motivo || '')}">${escapeHTML(ROTULO_STATUS_DISPARO[d.status] || d.status)}${d.motivo && d.status !== 'concluido' ? `<br><small>${escapeHTML(String(d.motivo).slice(0, 90))}</small>` : ''}</td>
            <td>${d.total}</td><td>${d.enviados}</td><td>${d.falhas}</td>
            <td><button class="btn-secondary-mini" onclick="disparoPortalAcompanhado=${d.id}; atualizarProgressoDisparoPortal()">Ver</button></td>
        </tr>`).join('')}</tbody></table>` : '<p class="filial-campo-ajuda">Nenhum disparo ainda.</p>';
    atualizarProgressoDisparoPortal();
}

async function atualizarProgressoDisparoPortal() {
    const caixa = document.getElementById('disparoPortalProgresso');
    if (!caixa || !disparoPortalAcompanhado) { if (caixa) caixa.innerHTML = ''; return; }
    const id = disparoPortalAcompanhado;
    const [{ data: d }, { data: p }] = await Promise.all([
        window.supabaseClient.from('portal_disparos').select('id, status, motivo, retomar_em, total, ritmo_por_minuto').eq('id', id).maybeSingle(),
        window.supabaseClient.rpc('portal_disparo_progresso', { p_id: id }),
    ]);
    if (!d || id !== disparoPortalAcompanhado) return;
    const pr = p || {};
    const total = Number(pr.total || d.total || 0);
    const feitos = Number(pr.enviados || 0) + Number(pr.falhas || 0) + Number(pr.pulados || 0);
    const pct = total ? Math.round(100 * feitos / total) : 0;
    const retomar = d.retomar_em && d.status === 'pausado' ? ` Próxima tentativa: ${new Date(d.retomar_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}.` : '';
    caixa.innerHTML = `
        <div class="disparo-portal-progresso">
            <div><strong>Disparo #${d.id}</strong> · ${escapeHTML(ROTULO_STATUS_DISPARO[d.status] || d.status)} · ${Number(d.ritmo_por_minuto)}/min${d.motivo && d.status !== 'enviando' ? `<br><small>${escapeHTML(d.motivo)}${escapeHTML(retomar)}</small>` : ''}</div>
            <div class="disparo-portal-barra" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Progresso do disparo"><span style="width:${pct}%"></span></div>
            <div class="disparo-portal-chips">
                <span class="filial-chip">Na fila: ${Number(pr.fila || 0)}</span>
                <span class="filial-chip filial-chip-ok">Enviados: ${Number(pr.enviados || 0)}</span>
                <span class="filial-chip">Entregues: ${Number(pr.entregues || 0)}</span>
                <span class="filial-chip">Lidos: ${Number(pr.lidos || 0)}</span>
                <span class="filial-chip ${pr.falhas ? 'filial-chip-alerta' : ''}">Falhas: ${Number(pr.falhas || 0)}</span>
                <span class="filial-chip">Pulados: ${Number(pr.pulados || 0)}</span>
            </div>
            <div style="margin-top:6px; display:flex; gap:6px;">
                ${d.status === 'enviando' ? `<button class="btn-secondary" onclick="acaoDisparoPortal('pausar', ${d.id})"><i class="fa-solid fa-pause"></i> Pausar</button>` : ''}
                ${d.status === 'pausado' ? `<button class="btn-primary" onclick="acaoDisparoPortal('iniciar', ${d.id})"><i class="fa-solid fa-play"></i> Retomar</button>` : ''}
                ${['enviando', 'pausado'].includes(d.status) ? `<button class="btn-secondary" onclick="acaoDisparoPortal('cancelar', ${d.id})"><i class="fa-solid fa-ban"></i> Cancelar o resto</button>` : ''}
            </div>
        </div>`;
}
