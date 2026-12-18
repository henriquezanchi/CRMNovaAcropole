// ==========================================
// ESTADO GLOBAL
// ==========================================
let leadsAtuais = [];
let inicioLote = 0;
const tamanhoLote = 500;
let currentLeadId = null;
let podeCarregarMais = false;

// Colunas cujo CONTEÚDO já está 100% carregado em leadsAtuais (não só a
// janela já paginada) — toda coluna secundária já entra aqui sozinha
// (carregarColunasSecundariasSemPaginacao() sempre carrega todas por
// completo); a 1ª coluna (paginada de verdade) só entra quando alguém usa
// o filtro dela, via garantirColunaFiltravelCompleta() — ver bug real
// corrigido logo abaixo. Resetado a cada troca de filial/reset de
// carregarLeads().
let colunasFiltroCompletasCarregadas = new Set();
let versaoCargaLeads = 0;
let baseFiltravelCompleta = false;
let promessaBaseFiltravel = null;

const NOME_TABELA = 'leads_inscricoes'; // ajuste aqui se o nome da tabela no Supabase for outro
const NOME_TABELA_FILIAIS = 'filiais';

// Lead cadastrado manualmente (abrirNovoLeadManual()) — nunca veio de
// planilha/scraper. ID sintético numa faixa própria (985000000-989999999),
// distinta de todas as outras já em uso no projeto: 900000000+ (Ativos sem
// correspondência), 950000000+ (Inativos sem correspondência), 980000000+
// (auditoria resgatada, js/importador.js) e 990000000+ (matrícula via
// print, js/matricula-importar.js).
const BASE_ID_LEAD_MANUAL = 985000000;
const TAG_LEAD_MANUAL = 'CRM';
const CHAVE_STORAGE_COLUNAS = 'crm_na_colunas_config';
const CHAVE_STORAGE_COLUNAS_RECOLHIDAS = 'crm_na_colunas_recolhidas';
const CHAVE_STORAGE_FILIAL = 'crm_na_filial_atual';
// Versão das colunas do Kanban por tarefa (ver colunasPadrao()). PRECISA
// ficar antes de `let columnsConfig = carregarColunasLocal()` mais abaixo:
// declarada depois, ela ainda não existe quando o navegador já tem colunas
// salvas, e o arquivo inteiro para de carregar (bug real de 2026-10-29).
const VERSAO_COLUNAS_KANBAN = 'tarefas-2026-10-29';
const CHAVE_STORAGE_VERSAO_COLUNAS = 'crm_na_colunas_versao';
const COLUNAS_KANBAN_ANTIGAS = ['Abordagem', 'RSVP'];

// Coluna LEGADA: o importador (js/importador.js) criava ela automaticamente
// pra leads novos sem telefone — desde que a aba "Leads a Tratar" existe
// (ver js/leads-a-tratar.js), esse é o destino novo pra esses leads, e o
// importador não cria mais essa coluna. Mantida aqui só pra continuar
// tratando como "coluna fria" (não trabalhada) nos KPIs do Dashboard
// qualquer lead que já estivesse nela de antes dessa mudança.
const COLUNA_SEM_WHATSAPP = 'Sem Whatsapp';

// SLA de atendimento: horas que um lead pode ficar na PRIMEIRA coluna do
// funil (frio, ainda não abordado) antes do card ganhar borda vermelha no
// Kanban — ver renderizarCards(). Ajustável aqui direto no código (não
// pareceu justificar uma tela de configuração própria, diferente do Lead
// Forte/Trilhas, que têm reajuste mais frequente e analítico).
const SLA_HORAS_COLUNA_FRIA = 2;

// Estado da filial selecionada
let filialAtual = '';
let filiaisDisponiveis = [];

// Configuração das colunas do funil (editável pelo usuário e persistida no navegador)
let columnsConfig = carregarColunasLocal();

// Colunas "guardadas na gaveta" (escondidas do board pra reduzir poluição
// visual, sem mexer nos leads que estão nelas) — também client-side.
let colunasRecolhidas = carregarColunasRecolhidasLocal();

// Colunas com a "soneca" temporariamente revelada (ver renderizarCards()) —
// só em memória, some ao recarregar a página, de propósito: é uma espiada
// rápida em quem está com follow-up agendado pra depois, não uma
// preferência duradoura como colunasRecolhidas acima.
let colunasSonecaRevelada = new Set();
function toggleSonecaColuna(key) {
    if (colunasSonecaRevelada.has(key)) colunasSonecaRevelada.delete(key);
    else colunasSonecaRevelada.add(key);
    renderizarCards();
}
function atualizarChipSonecaColuna(key, count) {
    const chip = document.getElementById(`soneca-${key}`);
    if (!chip) return;
    if (count === 0 && !colunasSonecaRevelada.has(key)) { chip.style.display = 'none'; return; }
    chip.style.display = 'inline-flex';
    chip.innerHTML = colunasSonecaRevelada.has(key)
        ? `<i class="fa-solid fa-eye"></i> Ocultar soneca`
        : `<i class="fa-solid fa-moon"></i> ${count} em soneca`;
}

// Filtros avançados (tags/evento/data/telefone/e-mail) são por COLUNA, não
// mais um estado global único — cada coluna do Kanban tem seu próprio
// filtro independente. `filtrosColuna[key].tags` é combinatório em E: só
// mostra o lead se ele tiver TODAS as tags marcadas (não qualquer uma).
// Status/Telemarketing não fazem mais parte do filtro: Telemarketing foi
// descontinuado, e Status passou a ser exibido na gaveta do lead em vez de
// filtrado por coluna (ver abrirGaveta()).
let filtrosColuna = {}; // { chaveDaColuna: { tags, evento, dataDe, dataAte, temTelefone, temEmail } }

// "Organizar Quadro" deixou de ser global (2026-09-11, pedido do usuário) —
// cada coluna ordena os próprios cards de forma independente. Só em
// memória (mesmo padrão de filtrosColuna) — não persiste entre sessões,
// volta pro "padrão" (data de chegada) a cada reload.
let ordenacaoColuna = {}; // { chaveDaColuna: 'padrao'|'az'|'za'|'nivel_aluno' }
function getOrdenacaoColuna(key) {
    return ordenacaoColuna[key] || 'padrao';
}
function definirOrdenacaoColuna(key, valor) {
    ordenacaoColuna[key] = valor;
    renderizarCards();
}
// Comparador reaproveitado tanto pela ordenação por coluna (abaixo) quanto
// por qualquer outro código que precise da mesma lógica de sempre.
function compararLeadsPorOrdenacao(a, b, opcao) {
    if (opcao === 'az') return (a.pessoaNome || "").localeCompare(b.pessoaNome || "");
    if (opcao === 'za') return (b.pessoaNome || "").localeCompare(a.pessoaNome || "");
    if (opcao === 'nivel_aluno') return rankNivelAluno(a) - rankNivelAluno(b);
    return 0; // 'padrao' — mantém a ordem de chegada (não reordena)
}

function filtroColunaVazio() {
    // tagsExcluidas: "filter out" — esconde o lead se ele tiver QUALQUER
    // uma dessas tags, independente do que estiver marcado em `tags`
    // (que continua sendo E — precisa ter todas).
    return { tags: [], tagsExcluidas: [], evento: '', dataDe: '', dataAte: '', temTelefone: false, temEmail: false, temResumo: false, resumoTexto: '' };
}

function getFiltroColuna(key) {
    if (!filtrosColuna[key]) filtrosColuna[key] = filtroColunaVazio();
    return filtrosColuna[key];
}

// Kanban por TAREFA (2026-10-29, pedido do usuário): cada coluna diz o que
// fazer com o lead. O banco move os cards sozinho a cada 15 minutos
// (crm_reorganizar_kanban(), migracao_kanban_tarefas.sql) — as chaves aqui
// precisam bater exatamente com as usadas lá. "Frios" mantém a chave antiga
// (é a 1ª coluna, destino do importador/Mercúrio) e só muda o rótulo.
// A chave da coluna "Matricular" é "QuerEntrar" de propósito: várias
// heurísticas procuram "matriculad" na chave pra achar a coluna Matriculados.
// As constantes de versão ficam no topo do arquivo (perto de
// CHAVE_STORAGE_COLUNAS), porque carregarColunasLocal() roda já na criação
// de columnsConfig.
function colunasPadrao() {
    return [
        { key: 'Frios', label: 'Convidar p/ Palestra', color: '#64748b' },
        { key: 'VaiPalestra', label: 'Vai à Palestra', color: '#009485' },
        { key: 'ComoFoi', label: 'Perguntar Como Foi', color: '#F39300' },
        { key: 'FalarCurso', label: 'Falar do Curso', color: '#FFCA00' },
        { key: 'QuerEntrar', label: 'Matricular', color: '#05433B' },
        { key: 'Matriculados', label: 'Matriculados', color: '#086357' },
        { key: 'Alunos', label: 'Alunos', color: '#7c8a96' },
        // Lead fora do escopo de verdade (mudou de cidade, pediu pra não ser
        // contatado, é de outra escola) — não pede motivo estruturado como
        // "Perdido", só arquiva. O automático nunca tira ninguém daqui.
        { key: 'Truncados', label: 'Truncados', color: '#78716c' }
    ];
}

function carregarColunasLocal() {
    let salvas = null;
    try {
        const salvo = localStorage.getItem(CHAVE_STORAGE_COLUNAS);
        if (salvo) {
            const parsed = JSON.parse(salvo);
            if (Array.isArray(parsed) && parsed.length > 0) salvas = parsed;
        }
    } catch (e) { /* ignora e cai no padrão */ }
    let versao = null;
    try { versao = localStorage.getItem(CHAVE_STORAGE_VERSAO_COLUNAS); } catch (e) { /* sem storage */ }
    if (salvas && versao === VERSAO_COLUNAS_KANBAN) return salvas;

    // Quadro novo ou de antes do Kanban por tarefa: adota as colunas novas e
    // mantém no fim qualquer coluna criada à mão (sem as antigas Em
    // Abordagem/RSVP, que o automático já esvaziou).
    const padrao = colunasPadrao();
    const chavesPadrao = new Set(padrao.map(c => c.key));
    const extras = (salvas || []).filter(c => c && c.key && !chavesPadrao.has(c.key) && !COLUNAS_KANBAN_ANTIGAS.includes(c.key));
    const colunas = [...padrao, ...extras];
    try {
        localStorage.setItem(CHAVE_STORAGE_COLUNAS, JSON.stringify(colunas));
        localStorage.setItem(CHAVE_STORAGE_VERSAO_COLUNAS, VERSAO_COLUNAS_KANBAN);
    } catch (e) { /* sem storage, segue só em memória */ }
    return colunas;
}

// Selo nas colunas "Vai à Palestra" e "Perguntar Como Foi": mostra se a
// pessoa está inscrita no Ulisses (evento futuro) e se a presença foi
// registrada lá (evento passado). Vem de evento_leads, sem IA — a inscrição
// e a presença já chegam do Ulisses pela sincronização da API.
let statusEventoKanban = new Map();
async function carregarStatusEventosKanban(filial, versao) {
    const ids = leadsAtuais.filter(l => ['VaiPalestra', 'ComoFoi'].includes(l.funil_agencia)).map(l => String(l.pessoaIdentificador));
    const mapa = new Map();
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    try {
        for (let i = 0; i < ids.length; i += 300) {
            const { data, error } = await window.supabaseClient.from('evento_leads')
                .select('"pessoaIdentificador", resposta_convite, origem, compareceu, eventos(nome, data)')
                .in('pessoaIdentificador', ids.slice(i, i + 300));
            if (error) throw error;
            (data || []).forEach(v => {
                const ev = v.eventos;
                if (!ev || !ev.data || (v.resposta_convite !== 'confirmado' && v.origem !== 'ulisses')) return;
                const id = String(v.pessoaIdentificador);
                const atual = mapa.get(id) || { futuro: null, passado: null };
                const item = { nome: ev.nome, data: ev.data, inscrito: v.origem === 'ulisses', compareceu: v.compareceu };
                if (ev.data >= hoje) { if (!atual.futuro || ev.data < atual.futuro.data) atual.futuro = item; }
                else if (!atual.passado || ev.data > atual.passado.data) atual.passado = item;
                mapa.set(id, atual);
            });
        }
    } catch (e) { console.warn('[kanban] status de evento indisponível:', e.message || e); return; }
    if (versao !== versaoCargaLeads || filial !== filialAtual) return;
    statusEventoKanban = mapa;
    renderizarCards();
}

function htmlSeloEventoKanban(lead, coluna) {
    const st = statusEventoKanban.get(String(lead.pessoaIdentificador));
    if (!st) return '';
    const dataCurta = d => String(d).slice(8, 10) + '/' + String(d).slice(5, 7);
    if (coluna === 'VaiPalestra' && st.futuro) {
        const e = st.futuro;
        return e.inscrito
            ? `<span class="tag tag-ativo" title="${escapeHTML(e.nome)}"><i class="fa-solid fa-circle-check"></i> Inscrito no Ulisses · ${dataCurta(e.data)}</span>`
            : `<span class="tag tag-warning" title="${escapeHTML(e.nome)}"><i class="fa-solid fa-triangle-exclamation"></i> Confirmou, sem inscrição no Ulisses · ${dataCurta(e.data)}</span>`;
    }
    if (coluna === 'ComoFoi' && st.passado) {
        const e = st.passado;
        return e.compareceu === true
            ? `<span class="tag tag-ativo" title="${escapeHTML(e.nome)}"><i class="fa-solid fa-user-check"></i> Presença no Ulisses · ${dataCurta(e.data)}</span>`
            : `<span class="tag tag-convite-neutro" title="${escapeHTML(e.nome)}"><i class="fa-regular fa-circle-question"></i> Sem presença registrada · ${dataCurta(e.data)}</span>`;
    }
    return '';
}

function carregarColunasRecolhidasLocal() {
    try {
        const salvo = localStorage.getItem(CHAVE_STORAGE_COLUNAS_RECOLHIDAS);
        if (salvo) {
            const parsed = JSON.parse(salvo);
            if (Array.isArray(parsed)) return new Set(parsed);
        }
    } catch (e) { /* ignora e cai no padrão */ }
    return new Set();
}
function salvarColunasRecolhidasLocal() {
    localStorage.setItem(CHAVE_STORAGE_COLUNAS_RECOLHIDAS, JSON.stringify(Array.from(colunasRecolhidas)));
}

function salvarColunasLocal() {
    localStorage.setItem(CHAVE_STORAGE_COLUNAS, JSON.stringify(columnsConfig));
}

// ==========================================
// 0. FILIAIS (multi-unidade)
// ==========================================
async function carregarFiliais() {
    const select = document.getElementById('filialSelect');

    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA_FILIAIS)
        .select('*')
        .eq('ativo', true)
        .order('ordem', { ascending: true });

    if (error || !data || data.length === 0) {
        // Fallback: se a tabela "filiais" ainda não existir (migração não rodada),
        // o CRM continua funcionando com a filial histórica, sem quebrar.
        console.warn('Não foi possível carregar a tabela "filiais" (rode a migração SQL). Usando fallback.', error);
        filiaisDisponiveis = [{ nome: 'Goiânia - Jardim América' }];
    } else {
        filiaisDisponiveis = data;
    }

    select.innerHTML = filiaisDisponiveis.map(f =>
        `<option value="${escapeHTML(f.nome)}">${escapeHTML(f.nome)}</option>`
    ).join('');

    const salvo = localStorage.getItem(CHAVE_STORAGE_FILIAL);
    filialAtual = (salvo && filiaisDisponiveis.some(f => f.nome === salvo))
        ? salvo
        : filiaisDisponiveis[0].nome;
    select.value = filialAtual;

    renderizarColunas(); // monta o esqueleto do Kanban uma única vez
    carregarLeads(filialAtual);
}

function trocarFilial(novaFilial) {
    if (!novaFilial || novaFilial === filialAtual) return;
    filialAtual = novaFilial;
    if (typeof conteudoConsulta !== 'undefined') { conteudoConsulta++; conteudoEventoAtual = null; ['conteudoConvitesLista','conteudoConvitesEditor'].forEach(id => { const el = document.getElementById(id); if (el) el.replaceChildren(); }); }
    localStorage.setItem(CHAVE_STORAGE_FILIAL, filialAtual);
    document.querySelectorAll('.column-search').forEach(input => { input.value = ''; });
    carregarLeads(filialAtual, true);
    if (typeof carregarEventos === 'function') carregarEventos();
    if (typeof carregarLeadsATratar === 'function') carregarLeadsATratar();
}

// ==========================================
// 1. CARREGAMENTO DO BANCO (Busca os dados)
// ==========================================
let preCargasIniciais = null;
async function carregarLeads(filial, resetar = true) {
    if (resetar && typeof limparEspecialistas === 'function') limparEspecialistas();
    if (resetar && typeof acompanhamentoFila !== 'undefined') { acompanhamentoFila = []; acompanhamentoConsulta++; const lista = document.getElementById('acompanhamentoLista'); if (lista) lista.textContent = 'Atualize para consultar a escola selecionada.'; ['acompanhamentoResumo','acompanhamentoContagem','sinaisMatricula','acompanhamentoDia'].forEach(id => { const el = document.getElementById(id); if (el) el.textContent = ''; }); }
    filialAtual = filial;
    if (resetar) { versaoCargaLeads++; baseFiltravelCompleta = false; promessaBaseFiltravel = null; }
    const versao = versaoCargaLeads;

    if (resetar) {
        inicioLote = 0;
        leadsAtuais = [];
        colunasFiltroCompletasCarregadas = new Set();
        if (typeof iniciarNotificacoesParaFilial === 'function') iniciarNotificacoesParaFilial();
        // Carrega TODAS as colunas SECUNDÁRIAS por FORA da paginação normal
        // — bug real, mesma classe já corrigida antes só pra "Matriculados"
        // (2026-09-11) e pra tags Ativo/Inativo (2026-09-18), agora
        // generalizado depois do usuário relatar o MESMO sintoma numa 3ª
        // coluna ("Em Abordagem"): a paginação principal (abaixo) ordena
        // TODOS os leads da filial por pessoaIdentificador e só traz os
        // primeiros `tamanhoLote` — em filiais com muitos leads "Frios" (a
        // maioria da base, e sempre a 1ª coluna do funil), um lead que já
        // foi movido pra QUALQUER outra coluna (Em Abordagem, Matriculados,
        // Perdido, Truncados, ou uma coluna custom) simplesmente não
        // aparecia em lugar nenhum até alguém clicar "Carregar Mais" o
        // suficiente pra alcançar aquele id — o card "parecia" preso à
        // paginação de Frios, mas na real é a MESMA paginação global que
        // afeta todo mundo, só que a maioria dos leads "novos" cai em Frios.
        // Qualquer coluna que NÃO seja a 1ª do funil é, por definição, gente
        // que já foi trabalhada (bem menos volume que o funil inteiro) —
        // então buscar TODAS elas inteiras de uma vez é seguro. Só a 1ª
        // coluna (o "balde" de leads nunca trabalhados) continua paginada
        // de verdade.
        // As pré-cargas rodam EM PARALELO com a 1ª página (abaixo); antes
        // eram em fila e o 1º card só aparecia depois de todas.
        preCargasIniciais = Promise.all([
            carregarColunasSecundariasSemPaginacao(filial),
            carregarAtivosInativosSemPaginacao(filial),
        ]);
        // Depois das pré-cargas: antes rodava com leadsAtuais vazio e o selo nunca aparecia.
        preCargasIniciais.then(() => carregarStatusEventosKanban(filial, versao)).catch(() => {});
        atualizarContagemLixeira();
    }

    const btnAntigo = document.getElementById('btn-carregar-mais');
    if (btnAntigo) {
        btnAntigo.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Puxando...';
        btnAntigo.disabled = true;
    }

    atualizarStatsCarregando();

    const fimLote = inicioLote + tamanhoLote - 1;

    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('*')
        .eq('filial', filial)
        .is('lixeira_em', null) // lead na lixeira não aparece no Kanban normal — ver seção "Lixeira de Leads"
        .order('pessoaIdentificador', { ascending: true })
        .range(inicioLote, fimLote);

    if (resetar && preCargasIniciais) await preCargasIniciais;
    if (versao !== versaoCargaLeads) return;
    if (error) {
        console.error("Erro ao carregar dados:", error);
        avisar("Erro de conexão com o Supabase. Veja o console (F12) para detalhes.");
        if (btnAntigo) btnAntigo.remove();
        return;
    }

    // Deduplica por pessoaIdentificador — necessário desde que
    // carregarColunasSecundariasSemPaginacao()/carregarAtivosInativosSemPaginacao()
    // (acima) podem ter carregado adiantado um lead que essa página
    // normal também traria.
    const idsJaCarregados = new Set(leadsAtuais.map(l => l.pessoaIdentificador));
    const novosSemDuplicar = (data || []).filter(l => !idsJaCarregados.has(l.pessoaIdentificador));
    leadsAtuais = [...leadsAtuais, ...novosSemDuplicar];

    if (!baseFiltravelCompleta && data.length === tamanhoLote) {
        podeCarregarMais = true;
        inicioLote += tamanhoLote;
    } else {
        podeCarregarMais = false;
    }

    renderizarCards();
}

// Busca TODOS os leads de cada coluna SECUNDÁRIA da filial (toda coluna
// exceto a 1ª — ver comentário em carregarLeads()), paginado 1000 em 1000
// por coluna (mesma lição de PostgREST de sempre: corta em 1000 linhas
// por página mesmo pedindo limit maior). Superseder de
// carregarMatriculadosSemPaginacao() (só cobria "Matriculados" por
// substring) — generalizada pra qualquer coluna, 2026-09-18, depois do
// usuário relatar o MESMO sintoma em "Em Abordagem".
async function carregarColunasSecundariasSemPaginacao(filial) {
    const versao = versaoCargaLeads;
    const validKeys = typeof getColumnKeys === 'function' ? getColumnKeys() : columnsConfig.map(c => c.key);
    if (validKeys.length < 2) return; // só existe a 1ª coluna — nada "secundário" pra pré-carregar

    // Uma busca só para todas as colunas secundárias (antes era uma por
    // coluna, em fila, o que somava várias idas ao banco antes do 1º card).
    const TAMANHO_PAGINA = 1000;
    for (let de = 0; ; de += TAMANHO_PAGINA) {
        const { data, error } = await window.supabaseClient
            .from(NOME_TABELA)
            .select('*')
            .eq('filial', filial)
            .in('funil_agencia', validKeys.slice(1))
            .is('lixeira_em', null)
            .order('pessoaIdentificador', { ascending: true })
            .range(de, de + TAMANHO_PAGINA - 1);
        if (versao !== versaoCargaLeads || filial !== filialAtual) return;
        if (error) { console.error('Erro ao pré-carregar as colunas secundárias:', error); return; }
        const idsJaCarregados = new Set(leadsAtuais.map(l => l.pessoaIdentificador));
        const novos = (data || []).filter(l => !idsJaCarregados.has(l.pessoaIdentificador));
        leadsAtuais = [...leadsAtuais, ...novos];
        if (!data || data.length < TAMANHO_PAGINA) break;
    }
    // A completude para filtros é validada pela consulta integral da escola, não por esta pré-carga.
}

// Bug real relatado pelo usuário (2026-10-05): "quando coloco um filtro,
// ele não considera todos os leads daquela coluna, só os visíveis" — o
// filtro avançado por coluna (tags/evento/data/telefone/e-mail/resumo,
// aplicarFiltroVisualColuna() abaixo) sempre rodou em cima dos CARDS JÁ
// RENDERIZADOS no DOM, que pra colunas secundárias já é o conteúdo
// completo (carregarColunasSecundariasSemPaginacao() acima carrega todas
// inteiras), mas pra 1ª coluna do funil (a única que continua paginada de
// verdade, geralmente "Frios") só cobre a janela já paginada — igual o
// bug já documentado de Matriculados/Ativos-Inativos, mesma classe.
//
// Chamada antes de aplicar qualquer filtro (chip de tag, excluir, ou o
// dropdown de campos) — se a coluna ainda não está 100% carregada,
// busca TUDO dela no banco (paginado 1000 em 1000, mesmo padrão de
// carregarColunasSecundariasSemPaginacao()) antes de filtrar. Devolve
// `true` quando trouxe lead novo (o chamador precisa rodar
// renderizarCards() pra esses cards passarem a existir no DOM antes do
// filtro poder escondê-los/mostrá-los); `false` quando a coluna já
// estava completa (nada pra fazer, filtra na hora).
async function garantirColunaFiltravelCompleta(_key) {
    // O quadro coloca funis nulos/desconhecidos na primeira coluna. Por isso,
    // consultar apenas funil_agencia=key nunca representa a coluna visual inteira.
    if (baseFiltravelCompleta) return false;
    if (promessaBaseFiltravel) return promessaBaseFiltravel;
    const filial = filialAtual;
    const versao = versaoCargaLeads;
    if (!filial) throw new Error('Selecione uma escola antes de filtrar.');
    const consulta = (async () => {
        const registros = [];
        for (let inicio = 0; ; inicio += 1000) {
            const { data, error } = await window.supabaseClient.from(NOME_TABELA).select('*')
                .eq('filial', filial).is('lixeira_em', null)
                .order('pessoaIdentificador', { ascending: true }).range(inicio, inicio + 999);
            if (versao !== versaoCargaLeads || filial !== filialAtual) throw new Error('A escola mudou durante a consulta.');
            if (error || !Array.isArray(data)) throw new Error('Não foi possível consultar toda a base. Tente aplicar o filtro novamente.');
            registros.push(...data);
            if (data.length < 1000) break;
        }
        // Publica somente depois da última página. Falhas não deixam cache
        // parcial marcado como completo e não exigem “Carregar mais”.
        const porId = new Map(registros.map(lead => [String(lead.pessoaIdentificador), lead]));
        leadsAtuais.forEach(lead => porId.set(String(lead.pessoaIdentificador), lead));
        leadsAtuais = [...porId.values()];
        baseFiltravelCompleta = true;
        colunasFiltroCompletasCarregadas = new Set(getColumnKeys());
        podeCarregarMais = false;
        return true;
    })();
    promessaBaseFiltravel = consulta;
    try { return await consulta; }
    finally { if (promessaBaseFiltravel === consulta) promessaBaseFiltravel = null; }
}

function mostrarEstadoFiltroCompleto(key, texto, ocultar) {
    const estado = document.getElementById(`estadoFiltroCompleto-${key}`);
    if (estado) { estado.textContent = texto; estado.hidden = !texto; }
    const coluna = document.getElementById(`col-${key}`);
    if (coluna) { coluna.hidden = ocultar; coluna.setAttribute('aria-busy', texto.startsWith('Consultando') ? 'true' : 'false'); }
}
async function aplicarFiltrosEmTodaBase(chaves) {
    const versao = versaoCargaLeads;
    const filial = filialAtual;
    // A coluna continua visível enquanto carrega (antes sumia por vários
    // segundos nas escolas grandes); só aparece o aviso de consulta.
    chaves.forEach(key => mostrarEstadoFiltroCompleto(key, baseFiltravelCompleta ? '' : 'Consultando todos os contatos da escola…', false));
    try {
        const trouxe = await garantirColunaFiltravelCompleta(chaves[0]);
        if (versao !== versaoCargaLeads || filial !== filialAtual) return;
        if (trouxe) renderizarCards();
        else chaves.forEach(key => aplicarFiltroVisualColuna(key));
        chaves.forEach(key => mostrarEstadoFiltroCompleto(key, '', false));
    } catch (erro) {
        if (versao === versaoCargaLeads && filial === filialAtual) chaves.forEach(key => mostrarEstadoFiltroCompleto(key, erro.message, true));
    }
}

// Mesmo problema do bug acima (Matriculados), mas pra tags "Ativo"/
// "Inativo" — bug real relatado pelo usuário (2026-09-18): as tags
// existem no banco (confirmado consultando direto), mas ficam invisíveis
// no Kanban de filiais grandes porque esses leads costumam ter ID
// SINTÉTICO (900000000+/950000000+ — "Ativos/Inativos sem correspondência
// em Inscrições", ver js/importador.js), que sorta sempre no FINAL da
// ordenação ascendente por pessoaIdentificador — atrás de qualquer lead
// com ID real do Ulisses. Confirmado: em Setor Oeste, 925 leads têm ID
// menor que a faixa sintética (carregam primeiro) contra só 174
// Ativo/Inativo, todos sintéticos — com a página padrão de 500, NENHUM
// deles chegava a carregar. Não dá pra filtrar `tags` (jsonb) direto do
// supabase-js (`.ilike()`/`.or()` já deu "operator does not exist: jsonb
// ~~* unknown" antes — ver leads_agenda_geral_prioritarios()), por isso
// usa a função SQL leads_ativos_inativos_da_filial()
// (migracao_rpc_leads_ativos_inativos.sql).
async function carregarAtivosInativosSemPaginacao(filial) {
    const versao = versaoCargaLeads;
    // Paginado 1000 em 1000 (mesma lição de sempre: o PostgREST limita a
    // 1000 linhas por resposta mesmo numa função — sem isso, filiais
    // grandes como Jardim América, com 2700+ Ativo/Inativo, perderiam
    // silenciosamente tudo depois da linha 1000).
    const TAMANHO_PAGINA = 1000;
    for (let de = 0; ; de += TAMANHO_PAGINA) {
        const { data, error } = await window.supabaseClient
            .rpc('leads_ativos_inativos_da_filial', { p_filial: filial })
            .range(de, de + TAMANHO_PAGINA - 1);
        if (versao !== versaoCargaLeads || filial !== filialAtual) return;
        if (error) { console.warn('Não foi possível pré-carregar Ativos/Inativos (rode migracao_rpc_leads_ativos_inativos.sql se ainda não rodou):', error.message); return; }
        const idsJaCarregados = new Set(leadsAtuais.map(l => l.pessoaIdentificador));
        const novos = (data || []).filter(l => !idsJaCarregados.has(l.pessoaIdentificador));
        leadsAtuais = [...leadsAtuais, ...novos];
        if (!data || data.length < TAMANHO_PAGINA) break;
    }
}

// ==========================================
// REDE DE ATIVOS/INATIVOS (independente de filial) — pedido do usuário
// (2026-09-18): "uma aluna ativa do Jardim América participou de uma
// palestra no Setor Oeste e entrou no Ulisses de lá... não deveria
// importar que não é a mesma escola". O lead dela em Setor Oeste nunca
// ganha a tag Ativo/Inativo local (o Mercúrio de Setor Oeste não a
// conhece), mesmo sendo a MESMA pessoa. `pessoas_ativas_rede`
// (migracao_rede_ativos_inativos.sql), alimentada por
// scraper/mercurio.js (sincronizarRedeAtivosInativos()), é a "lista
// geral" — carregada 1x aqui (tabela pequena, poucos milhares de linhas
// no total da rede) e consultada por lead ao renderizar cards
// (renderizarCards()), casando por telefone/e-mail (nunca nome —
// homônimo entre filiais é risco real demais).
// ==========================================
let redeAtivosInativos = [];
let mapaRedeAtivosInativosTelefone = new Map();
let mapaRedeAtivosInativosEmail = new Map();

async function carregarRedeAtivosInativos() {
    const TAMANHO_PAGINA = 1000;
    let acumulado = [];
    for (let de = 0; ; de += TAMANHO_PAGINA) {
        const { data, error } = await window.supabaseClient
            .from('pessoas_ativas_rede')
            .select('telefone_normalizado, email_normalizado, nome, status, filial').order('id')
            .range(de, de + TAMANHO_PAGINA - 1);
        if (error) {
            console.warn('Não foi possível carregar a rede de Ativos/Inativos (rode migracao_rede_ativos_inativos.sql se ainda não rodou):', error.message);
            return;
        }
        acumulado = [...acumulado, ...(data || [])];
        if (!data || data.length < TAMANHO_PAGINA) break;
    }
    redeAtivosInativos = acumulado;
    mapaRedeAtivosInativosTelefone = new Map();
    mapaRedeAtivosInativosEmail = new Map();
    acumulado.forEach(r => {
        for (const [mapa,chave] of [[mapaRedeAtivosInativosTelefone,r.telefone_normalizado],[mapaRedeAtivosInativosEmail,r.email_normalizado]]) {
            if(!chave)continue;if(!mapa.has(chave))mapa.set(chave,[]);mapa.get(chave).push(r);
        }
    });
    // Sem redesenhar o quadro: o selo de rede saiu dos cards; estes mapas só
    // servem ao filtro de disparos (filtrarExclusaoInteligenteWpp).
}

// Devolve {status, filial} se este lead bate (por telefone/e-mail) com
// alguém marcado Ativo/Inativo em QUALQUER filial da rede — null se não
// achar nada. A chamada em renderizarCards() só usa o resultado quando a
// filial bate DIFERENTE da própria filial do lead (senão duplicaria o
// badge normal de quem já é Ativo/Inativo aqui mesmo).
function buscarStatusRedeAtivosInativos(lead) {
    let tags;try{tags=Array.isArray(lead.tags)?lead.tags:JSON.parse(lead.tags||'[]');}catch{return null;}
    if(tags.includes('Contato em conferência'))return null;
    const telefoneNormalizado = typeof normalizarTelefoneParaChave === 'function'
        ? normalizarTelefoneParaChave(lead.pessoaTelefoneDDD,lead.pessoaTelefoneNumero):null;
    const emailNormalizado=(lead.pessoaEmail||'').trim().toLowerCase();
    const candidatos=[...(mapaRedeAtivosInativosTelefone.get(telefoneNormalizado)||[]),...(mapaRedeAtivosInativosEmail.get(emailNormalizado)||[])];
    const compativeis=candidatos.filter(r=>typeof nomesCompativeisParaAutoMesclagem==='function'&&nomesCompativeisParaAutoMesclagem(lead.pessoaNome,r.nome));
    // Status conflitante não pode ser decidido pela ordem de carregamento da rede.
    if(new Set(compativeis.map(r=>r.status)).size>1)return null;
    return compativeis[0]||null;
}

// ==========================================
// 2. COLUNAS DINÂMICAS DO KANBAN
// ==========================================
function renderizarColunas() {
    const board = document.getElementById('kanbanBoard');
    board.innerHTML = '';

    // Colunas recolhidas (guardadas na gaveta) não ganham elemento no board
    // — os leads delas continuam intactos, só não aparecem em lugar nenhum
    // enquanto estiverem recolhidas. montarGavetaColunas() (chamada dentro
    // de renderizarCards()) cuida da barra superior com os chips.
    columnsConfig.filter(col => !colunasRecolhidas.has(col.key)).forEach(col => {
        const colEl = document.createElement('div');
        colEl.className = 'kanban-col';
        colEl.id = `kanban-col-wrap-${col.key}`;
        colEl.style.setProperty('--col-accent', col.color || '#086357');
        colEl.innerHTML = `
            <div class="col-header">
                <div class="col-header-top">
                    <span style="color:${col.color || 'inherit'};">${escapeHTML(labelExibicaoColuna(col))}</span>
                    <div style="display:flex; align-items:center; gap:6px;">
                        <span class="col-count" id="count-${col.key}">0</span>
                        <button type="button" class="col-collapse-btn" onclick="recolherColuna('${col.key}')" title="Guardar coluna na gaveta"><i class="fa-solid fa-angles-up"></i></button>
                    </div>
                </div>
                <button type="button" class="col-soneca-chip" id="soneca-${col.key}" style="display:none;" onclick="toggleSonecaColuna('${col.key}')" title="Leads com follow-up agendado pra depois — não aparecem até o dia marcado"></button>
                <button type="button" class="col-select-all-btn" onclick="toggleSelecionarTodosColuna('${col.key}')">
                    <i class="fa-regular fa-square-check"></i> Selecionar visíveis
                </button>
                <select class="col-ordenar-select" title="Organizar esta coluna" onchange="definirOrdenacaoColuna('${col.key}', this.value)">
                    <option value="padrao" ${getOrdenacaoColuna(col.key) === 'padrao' ? 'selected' : ''}>Data de Chegada (Padrão)</option>
                    <option value="az" ${getOrdenacaoColuna(col.key) === 'az' ? 'selected' : ''}>Nome (A - Z)</option>
                    <option value="za" ${getOrdenacaoColuna(col.key) === 'za' ? 'selected' : ''}>Nome (Z - A)</option>
                    <option value="nivel_aluno" ${getOrdenacaoColuna(col.key) === 'nivel_aluno' ? 'selected' : ''}>Nível de Aluno</option>
                </select>
                ${col.key.toLowerCase().includes('matriculad') || col.label.toLowerCase().includes('matriculad') ? `
                    <span class="col-matricula-info" title="Matrículas novas do Mercúrio já entram sozinhas (todo dia às 5h, ou na hora pelo botão 'Sincronização Automática')" onclick="switchModule('tab-importar', 'Importar Planilhas', 'Ativos, Inativos e Inscrições → CRM')">
                        <i class="fa-solid fa-circle-info"></i> Atualize na aba Importação
                    </span>
                ` : ''}
                <div class="col-filter-wrapper">
                    <input type="text" class="col-filter-input column-search" data-col="col-${col.key}" placeholder="Buscar em ${escapeHTML(col.label)}..." onkeyup="filtroColunaComDebounce('${col.key}')">
                    <p id="estadoFiltroCompleto-${col.key}" role="status" aria-live="polite" hidden style="font-size:12px;line-height:1.5"></p>
                    <i class="fa-solid fa-circle-notch fa-spin" id="buscaBancoIndicador-${col.key}" style="display:none; position:absolute; right:8px; top:8px; color:var(--na-green); font-size:10px;"></i>
                    <i class="fa-solid fa-filter" id="buscaBancoIcone-${col.key}"></i>
                </div>
                <div class="col-tag-filter">
                    <button type="button" class="col-tag-btn" onclick="toggleDropdownFiltroColuna('${col.key}')">
                        <span><i class="fa-solid fa-sliders"></i> Filtros</span>
                        <span style="display:flex; align-items:center; gap:4px;">
                            <span class="col-tag-badge" id="filterBadge-${col.key}" style="display:none;">0</span>
                            <i class="fa-solid fa-chevron-down" style="font-size:8px;"></i>
                        </span>
                    </button>
                    <div class="col-filter-dropdown" id="filterDropdown-${col.key}"><label class="busca-tags-rotulo">Encontrar tag<input type="search" class="busca-tags" data-busca-tags="${escapeHTML(col.key)}" placeholder="Digite parte do nome"></label>
                        <div class="col-filter-section">
                            <div class="col-filter-section-title">Tags (precisa ter todas)</div>
                            <div class="col-filter-chip-list" id="tagsChips-${col.key}"></div>
                        </div>
                        <div class="col-filter-section">
                            <div class="col-filter-section-title">Excluir (não pode ter nenhuma destas)</div>
                            <div class="col-filter-chip-list col-filter-exclude-list" id="tagsExcluidasChips-${col.key}"></div>
                        </div>
                        <div class="col-filter-section">
                            <div class="col-filter-section-title">Evento (nome contém)</div>
                            <input type="text" id="filtroEvento-${col.key}" placeholder="Ex: Palestra, Workshop..." onkeydown="if(event.key==='Enter') aplicarFiltroColunaCampos('${col.key}')">
                        </div>
                        <div class="col-filter-section col-filter-dates">
                            <div>
                                <div class="col-filter-section-title">Data — de</div>
                                <input type="date" id="filtroDataDe-${col.key}">
                            </div>
                            <div>
                                <div class="col-filter-section-title">Data — até</div>
                                <input type="date" id="filtroDataAte-${col.key}">
                            </div>
                        </div>
                        <div class="col-filter-section col-filter-checks">
                            <label class="col-tag-option"><input type="checkbox" id="filtroTemTelefone-${col.key}"> Tem telefone</label>
                            <label class="col-tag-option"><input type="checkbox" id="filtroTemEmail-${col.key}"> Tem e-mail</label>
                        </div>
                        <div class="col-filter-section">
                            <div class="col-filter-section-title">Resumo da Conversa</div>
                            <label class="col-tag-option"><input type="checkbox" id="filtroTemResumo-${col.key}"> Tem resumo preenchido</label>
                            <input type="text" id="filtroResumoTexto-${col.key}" placeholder="Palavra-chave no resumo..." style="margin-top:6px;" onkeydown="if(event.key==='Enter') aplicarFiltroColunaCampos('${col.key}')">
                        </div>
                        <div class="col-filter-actions">
                            <button type="button" class="btn-mini btn-secondary-mini" onclick="limparFiltroColuna('${col.key}')">Limpar</button>
                            <button type="button" class="btn-mini btn-primary-mini" onclick="aplicarFiltroColunaCampos('${col.key}')"><i class="fa-solid fa-check"></i> Aplicar</button>
                        </div>
                    </div>
                </div>
            </div>
            <div class="col-body" id="col-${col.key}" ondragover="permitirDrop(event)" ondragleave="this.classList.remove('drag-over')" ondrop="soltar(event, '${col.key}')"></div>
        `;
        board.appendChild(colEl);
    });

    montarSelectBulkAction(); // repopula o "mover para..." da barra de seleção com as colunas atuais
}

function getColumnKeys() {
    return columnsConfig.map(c => c.key);
}

// Mês corrente (pt-BR, com inicial maiúscula) — usado só pra exibição, não
// muda em nada o que cai em cada coluna (a coluna de Matriculados continua
// acumulando TODO mundo que já foi matriculado, sem filtro por mês nenhum;
// isso é só o rótulo visual, calculado na hora, pra nunca precisar renomear
// a coluna manualmente todo mês).
function nomeMesAtualCapitalizado() {
    const mes = new Date().toLocaleDateString('pt-BR', { month: 'long' });
    return mes.charAt(0).toUpperCase() + mes.slice(1);
}

// Mesma heurística por substring "matricul" já usada em vários lugares do
// app (Dashboard/Relatórios/matricula-importar.js) pra achar a coluna de
// Matriculados sem depender de uma chave fixa.
function labelExibicaoColuna(col) {
    if (col.key.toLowerCase().includes('matriculad') || col.label.toLowerCase().includes('matriculad')) {
        return `${col.label} em ${nomeMesAtualCapitalizado()}`;
    }
    return col.label;
}

// ==========================================
// GAVETA DE COLUNAS (recolher/restaurar)
// ==========================================
function recolherColuna(key) {
    const visiveisRestantes = columnsConfig.filter(c => !colunasRecolhidas.has(c.key) && c.key !== key);
    if (visiveisRestantes.length === 0) {
        avisar('É preciso manter pelo menos uma coluna visível no board.');
        return;
    }
    colunasRecolhidas.add(key);
    salvarColunasRecolhidasLocal();
    renderizarColunas();
    renderizarCards();
}

function restaurarColuna(key) {
    colunasRecolhidas.delete(key);
    salvarColunasRecolhidasLocal();
    renderizarColunas();
    renderizarCards();
}

// Chamada ao final de renderizarCards(), que já sabe quantos leads caem em
// cada coluna (inclusive as recolhidas, mesmo sem elemento no DOM).
function montarGavetaColunas(contagemPorColuna) {
    const bar = document.getElementById('colunasGaveta');
    if (!bar) return;

    const chaves = columnsConfig.map(c => c.key).filter(k => colunasRecolhidas.has(k));
    if (chaves.length === 0) {
        bar.style.display = 'none';
        return;
    }

    bar.style.display = 'flex';
    bar.innerHTML = chaves.map(key => {
        const col = columnsConfig.find(c => c.key === key);
        if (!col) return '';
        const n = contagemPorColuna[key] || 0;
        return `
            <button type="button" class="coluna-recolhida-chip" style="border-left-color:${col.color || '#94a3b8'};" onclick="restaurarColuna('${key}')" title="Restaurar coluna">
                <i class="fa-solid fa-arrow-turn-down"></i> ${escapeHTML(labelExibicaoColuna(col))} <span class="coluna-recolhida-count ${n > 0 ? 'tem-leads' : ''}">${n}</span>
            </button>
        `;
    }).join('');
}

// ==========================================
// 3. MOTOR DE DESENHO E ORDENAÇÃO
// ==========================================
const ORDEM_NIVEL_ALUNO = ['CA', 'Merlin', 'JN', 'PP', 'N1', 'Membro'];

// Tags antigas derivadas de contagens de eventos não devem aparecer como
// interesse ou influenciar a navegação visual. Os valores salvos ficam
// intactos para manter o histórico; filtros e renderizadores apenas ocultam.
function ehTagHeuristicaLegada(tag) {
    const texto = String(tag || '').trim();
    return /^Lead Forte(?:\s+[1-3])?$/i.test(texto) || /^Jornada\s*:/i.test(texto) || /^Retorno:\s*Só 1 Evento$/i.test(texto);
}

// Posição na progressão TA → JN → PP → N1 → Membro; sem nível vai pro final
function rankNivelAluno(lead) {
    const tags = parseTags(lead.tags).map(t => t.trim());
    const indices = tags.map(t => ORDEM_NIVEL_ALUNO.indexOf(t)).filter(i => i >= 0);
    return indices.length > 0 ? Math.min(...indices) : 99;
}

// "É aluno ativo?" pela etiqueta: "Ativo: <filial>" vem da requalificação
// pelo Mercúrio (crm_requalificar_leads, 2026-10-29); "Ativo"/"Aluno Ativo"
// só sobram em filial sem código do Mercúrio.
function ehTagAtivo(tag) {
    const t = String(tag || '').trim();
    return t === 'Ativo' || t === 'Aluno Ativo' || t.startsWith('Ativo: ');
}
function ehLeadAtivo(lead) {
    return parseTags(lead && lead.tags).some(ehTagAtivo);
}

function organizarTagsDoCartao(tags) {
    const aliases = { 'Aluno Ativo':'Ativo', 'Ex-Aluno (Inativo)':'Inativo' };
    const unicas = [...new Set(tags.map(tag => String(tag).trim()).filter(tag => Boolean(tag) && !ehTagHeuristicaLegada(tag)).map(tag => Object.hasOwn(aliases, tag) ? aliases[tag] : tag))];
    // Ordem de destaque no card: bloqueio, situação no Mercúrio, momento.
    const prioridade = tag => {
        if (tag === 'Não Contatar') return 0;
        if (tag === 'Perdido') return 1;
        if (ehTagAtivo(tag)) return 2;
        if (tag === 'Inativo') return 3;
        if (tag === 'Inativo reaproximando') return 4;
        if (tag.startsWith('Saída: ')) return 5;
        if (['Saída recente', 'Janela de resgate', 'Saída antiga'].includes(tag)) return 6;
        if (tag.startsWith('Temperatura: ')) return 7;
        if (tag === 'Recuperado') return 8;
        return -1;
    };
    const destaque = unicas.filter(tag => prioridade(tag) >= 0).sort((a,b) => prioridade(a)-prioridade(b));
    const operacionais = unicas.filter(tag => !destaque.includes(tag) && !/^(CRM$|Trilha:|Jornada:|Retorno:|Contato Recente:)/i.test(tag));
    const principais = [...destaque, ...operacionais].slice(0,4);
    return { principais, outras: unicas.filter(tag => !principais.includes(tag)) };
}
function montarTagsDoCartao(tags) {
    const grupos = organizarTagsDoCartao(tags);
    const badge = tag => `<span class="tag ${classeVisualTag(tag)}">${escapeHTML(tag)}</span>`;
    let html = grupos.principais.map(badge).join('');
    if (grupos.outras.length) html += `<details class="tags-contexto" data-tags-contexto="${escapeHTML(JSON.stringify(grupos.outras))}" onclick="event.stopPropagation()" ontoggle="carregarContextoTags(this)"><summary>Histórico e contexto · ${grupos.outras.length}</summary><div></div></details>`;
    return html;
}

function carregarContextoTags(elemento) {
    if (!elemento.open || elemento.dataset.carregado === 'sim') return;
    let tags;
    try { tags = JSON.parse(elemento.dataset.tagsContexto || '[]'); } catch { return; }
    const lista = elemento.querySelector('div');
    tags.forEach(tag => { const span = document.createElement('span'); span.className = 'tag ' + classeVisualTag(tag); span.textContent = tag; lista.append(span); });
    elemento.dataset.carregado = 'sim';
}

function renderizarCards() {
    if (columnsConfig.length === 0) return;

    // 1. Sem pré-filtro global — cada coluna filtra a si mesma mais abaixo
    //    (passo 6, aplicarFiltroVisualColuna), depois que os cards já estão
    //    no DOM. "Ativo" não é mais excluído daqui: alunos ativos são
    //    uma fonte importante de indicação de novos alunos, e o time
    //    precisa conseguir contatá-los pra isso — por isso aparecem
    //    normalmente no Kanban, com um badge próprio.
    // Só a escola selecionada: cadastros de outra filial abertos pela busca, pelo
    // WhatsApp Unificado ou por notificação ficam em leadsAtuais para a gaveta, mas
    // não entram no quadro (caso real 05/11: lead do Setor Oeste no Kanban de Jataí).
    let leadsBase = filialAtual ? leadsAtuais.filter(l => !l.filial || l.filial === filialAtual) : leadsAtuais;

    // 2. Ordenação — agora é POR COLUNA (2026-09-11, pedido do usuário),
    //    não mais um critério global aplicado antes de distribuir. Cada
    //    lead ainda entra na coluna certa nesta ordem "padrão" (chegada);
    //    o critério de cada coluna só é aplicado no passo 4, depois que os
    //    cards já foram separados por coluna (ver compararLeadsPorOrdenacao()).

    // 3. Prepara as colunas (o "limpar" acontece junto da escrita, mais abaixo)
    const validKeys = getColumnKeys();

    // 4. Distribui os cards — o HTML de cada coluna é montado em memória
    //    (array de strings) e só é escrito no DOM UMA VEZ por coluna ao final.
    //    Isso é essencial em bases grandes: inserir card por card no DOM
    //    (insertAdjacentHTML repetido) é o que travava o navegador acima de
    //    alguns milhares de leads, pois cada inserção força um recálculo de
    //    layout. Uma escrita só por coluna é ordens de magnitude mais rápida.
    const primeiraColuna = validKeys[0];
    const tagsPorColuna = {};
    const htmlPorColuna = {};
    const contagemPorColuna = {}; // inclui colunas recolhidas (sem DOM), pra alimentar os chips da gaveta
    // Leads com lembrete_em NO FUTURO ficam em "soneca" — somem da coluna
    // até o dia marcado (sonecaPorColuna conta quantos, pra mostrar um chip
    // "N em soneca" no cabeçalho; colunasSonecaRevelada.has(key) mostra de
    // volta temporariamente, ver toggleSonecaColuna()). Cards com lembrete
    // vencido HOJE ou atrasado (lembreteVencido) vão pro topo da coluna
    // (array "urgente", concatenado antes do resto) com a tag "Ligar Hoje".
    const sonecaPorColuna = {};
    validKeys.forEach(key => {
        tagsPorColuna[key] = new Set();
        htmlPorColuna[key] = { urgente: [], normal: [] };
        contagemPorColuna[key] = 0;
        sonecaPorColuna[key] = 0;
    });

    leadsBase.forEach(lead => {
        let colunaAlvo = lead.funil_agencia;
        if (!validKeys.includes(colunaAlvo)) colunaAlvo = primeiraColuna;
        contagemPorColuna[colunaAlvo]++;

        const tagsArray = parseTags(lead.tags);

        const tagsLimpo = tagsArray.map(t => t.trim());
        tagsLimpo.filter(tag => Boolean(tag) && !ehTagHeuristicaLegada(tag)).forEach(tag => tagsPorColuna[colunaAlvo]?.add(tag));
        let badgesHTML = montarTagsDoCartao(tagsArray);
        if (typeof AcompanhamentoModelo !== 'undefined') {
            const sinal = AcompanhamentoModelo.proximidade(lead);
            if (['inscricao', 'decididos', 'visita'].includes(sinal.grupo)) badgesHTML += `<span class="tag sinal-matricula sinal-${sinal.grupo}" title="${escapeHTML(sinal.motivo)}">${escapeHTML(sinal.rotulo)}</span>`;
        }
        // O selo antigo "Ativo/Inativo · <outra filial>" (pessoas_ativas_rede)
        // saiu em 2026-10-29: era alimentado pela API do Mercury, pausada. A
        // etiqueta "Ativo: <filial>" da requalificação já cobre outras filiais.

        const identificador = lead.pessoaIdentificador;
        const tagsAttr = escapeHTML(tagsArray.map(t => t.trim()).filter(t => Boolean(t) && !ehTagHeuristicaLegada(t)).join('|'));
        const textoBuscaAttr = escapeHTML(
            `${lead.pessoaNome || ''} ${lead.pessoaTelefoneDDD || ''} ${lead.pessoaTelefoneNumero || ''} ${lead.pessoaEmail || ''}`.toLowerCase()
        );
        const temTelefone = lead.pessoaTelefoneNumero && String(lead.pessoaTelefoneNumero).trim() !== '';
        const temEmail = lead.pessoaEmail && String(lead.pessoaEmail).trim() !== '';
        // Pedido do usuário (2026-09-15): filtrar por "tem Resumo da
        // Conversa preenchido" + palavra-chave dentro dele — separado do
        // data-search geral (nome/telefone/e-mail) porque é uma busca de
        // propósito diferente (conteúdo de anotação, não identidade).
        const temResumo = lead.resumo_ia && String(lead.resumo_ia).trim() !== '';
        const resumoAttr = escapeHTML(String(lead.resumo_ia || '').toLowerCase());
        // Lembrete de follow-up (soneca): vencido HOJE ou atrasado vira
        // prioridade máxima ("Ligar Hoje", sobe pro topo da coluna); no
        // FUTURO, o card fica em soneca (não aparece na coluna até o dia
        // marcado) — ver salvarLembreteLead().
        const hojeISO = hojeISOBrasilia();
        const lembreteVencido = lead.lembrete_em && String(lead.lembrete_em) <= hojeISO;
        const lembreteFuturo = lead.lembrete_em && String(lead.lembrete_em) > hojeISO;
        const lembreteIconHTML = lembreteVencido
            ? `<i class="fa-solid fa-bell lembrete-badge-icon" title="Lembrete (${escapeHTML(lead.lembrete_em)}): ${escapeHTML(lead.lembrete_nota || 'sem nota')}"></i>`
            : '';
        // Radar de Acompanhantes: sinaliza que esse lead tem gente vinculada
        // (cônjuge, amigo...) — sem contar quantas aqui (proxy, poderia
        // subestimar se os outros membros ainda não foram carregados), só
        // avisa que existe vínculo; detalhe fica na gaveta.
        const vinculoIconHTML = lead.grupo_familiar_id
            ? `<i class="fa-solid fa-link vinculo-badge-icon" title="Tem vínculo familiar — veja a ficha"></i>`
            : '';
        if (lembreteVencido) {
            badgesHTML += `<span class="tag tag-ligar-hoje"><i class="fa-solid fa-phone-volume"></i> Ligar Hoje</span>`;
        }
        if (lembreteFuturo && !colunasSonecaRevelada.has(colunaAlvo)) {
            sonecaPorColuna[colunaAlvo]++;
            return; // fica em soneca — não desenha o card nesta coluna por enquanto
        }
        // Borda vermelha de "sem contato há mais de 2h" removida a pedido do usuário
        // (05/11/2026): não queremos pressa para matricular ninguém.
        const slaVencido = false;
        const cardHTML = `
            <div class="lead-card ${slaVencido ? 'lead-card-sla-vencido' : ''}" draggable="true" id="card-${identificador}" data-tags="${tagsAttr}" data-search="${textoBuscaAttr}"
                 data-evento="${escapeHTML(String(lead.eventoNome || '').toLowerCase())}" data-eventodata="${escapeHTML(lead.eventoData || '')}"
                 data-tem-telefone="${temTelefone ? '1' : '0'}" data-tem-email="${temEmail ? '1' : '0'}"
                 data-tem-resumo="${temResumo ? '1' : '0'}" data-resumo="${resumoAttr}"
                 ondragstart="arrastar(event, '${identificador}')"
                 ondragend="this.style.opacity='1'"
                 ${slaVencido ? `title="Sem contato há mais de ${SLA_HORAS_COLUNA_FRIA}h nesta coluna"` : ''}
                 onclick="abrirGaveta('${identificador}')">
                <label class="lead-select" onclick="event.stopPropagation()">
                    <input type="checkbox" ${cardsSelecionados.has(String(identificador)) ? 'checked' : ''} onchange="toggleSelecaoCard('${identificador}', this.checked)">
                </label>
                <div class="lead-name">${escapeHTML(lead.pessoaNome || 'Sem nome')}${lembreteIconHTML}${vinculoIconHTML}</div>
                <div class="lead-source">
                    <i class="fa-solid fa-phone"></i> ${escapeHTML(lead.pessoaTelefoneDDD || '')} ${escapeHTML(lead.pessoaTelefoneNumero || 'Sem Tlf')}
                </div>
                <div class="lead-tags">${htmlSeloEventoKanban(lead, colunaAlvo)}${badgesHTML}</div>
            </div>
        `;

        if (htmlPorColuna[colunaAlvo]) {
            (lembreteVencido ? htmlPorColuna[colunaAlvo].urgente : htmlPorColuna[colunaAlvo].normal).push({ lead, html: cardHTML });
        }
    });

    // Escreve o HTML de cada coluna de uma vez só (1 innerHTML por coluna)
    // — "Ligar Hoje" (urgente) sempre antes do resto (normal), cada grupo
    // ordenado pelo critério ESCOLHIDO NAQUELA COLUNA (getOrdenacaoColuna).
    validKeys.forEach(key => {
        const el = document.getElementById(`col-${key}`);
        if (el) {
            const opcao = getOrdenacaoColuna(key);
            const urgente = [...htmlPorColuna[key].urgente].sort((a, b) => compararLeadsPorOrdenacao(a.lead, b.lead, opcao));
            const normal = [...htmlPorColuna[key].normal].sort((a, b) => compararLeadsPorOrdenacao(a.lead, b.lead, opcao));
            el.innerHTML = urgente.map(x => x.html).join('') + normal.map(x => x.html).join('');
        }
        atualizarChipSonecaColuna(key, sonecaPorColuna[key]);
    });

    // Popula o dropdown de filtros de cada coluna (tags)
    validKeys.forEach(key => {
        montarDropdownFiltroColuna(key, Array.from(tagsPorColuna[key]).sort());
    });

    montarGavetaColunas(contagemPorColuna);

    // 5. Botão "carregar mais" (na primeira coluna)
    if (podeCarregarMais && primeiraColuna) {
        const btnHTML = `
            <button id="btn-carregar-mais" onclick="carregarLeads(filialAtual, false)"
            style="width: 100%; padding: 12px; margin-top: 10px; background: #e2e8f0; border: 1px dashed #cbd5e1; border-radius: 8px; cursor: pointer; color: var(--text-dark); font-weight: 600; font-size: 12px; transition: 0.2s;">
                <i class="fa-solid fa-angles-down"></i> Carregar Mais 500 Leads
            </button>`;
        const alvo = document.getElementById(`col-${primeiraColuna}`);
        if (alvo) alvo.insertAdjacentHTML('beforeend', btnHTML);
    }

    atualizarContadores();
    atualizarStats(leadsBase.length, leadsAtuais.length);

    // 6. Reaplica busca de coluna (texto rápido) + filtro de tags por coluna
    validKeys.forEach(key => aplicarFiltroVisualColuna(key));

    // 7. Mantém a ABA ATUALMENTE VISÍVEL sincronizada com o estado dos leads.
    //    (Antes isso recalculava Dashboard + Relatórios + WhatsApp em toda
    //    interação, mesmo com as abas escondidas — trabalho desperdiçado que
    //    também pesava bastante em bases grandes. Cada aba já se atualiza
    //    sozinha quando você clica nela, via switchModule().)
    sincronizarAbaAtiva();

}

function sincronizarAbaAtiva() {
    const abaAtiva = document.querySelector('.tab-pane.active');
    if (!abaAtiva) return;
    // Só o que é calculado em memória. Os painéis que consultam o banco
    // (Relatórios inteiros, lembretes/aniversariantes/eventos do Dashboard)
    // só recarregam ao abrir a aba ou no botão Atualizar: refazê-los a cada
    // card movido e a cada 3 min apagava o que a pessoa estava digitando
    // (simulador de acertos, ciclos, "informado pela escola") e fazia as
    // listas piscarem.
    if (abaAtiva.id === 'tab-dashboard') atualizarDashboard({ completo: false });
    if (abaAtiva.id === 'tab-relatorios') atualizarRelatorios({ completo: false });
    // Sem fetch aqui — só re-renderiza com o que já está em eventosAtuais,
    // pra manter "Confirmados" em dia conforme leadsAtuais muda, sem bater
    // no banco a cada re-render (que acontece com muita frequência).
    if (abaAtiva.id === 'tab-agenda' && typeof renderizarListaEventos === 'function') renderizarListaEventos();
    if (abaAtiva.id === 'tab-whatsapp') {
        const wppSearchEl = document.getElementById('wppSearch');
        renderizarContatosWpp(wppSearchEl ? wppSearchEl.value : '');
    }
}

// ==========================================
// 4. FILTROS AVANÇADOS — POR COLUNA
// ==========================================
// Cada coluna tem seu próprio botão "Filtros" com um dropdown contendo
// tags (E — precisa ter todas as marcadas), status, telemarketing (OU
// dentro do próprio campo), evento, intervalo de data e telefone/e-mail.
// A casca estática do dropdown (inputs de texto/data, checkboxes, botões)
// é montada uma vez em renderizarColunas() — aqui só populamos/atualizamos
// os chips (tags/status/telemarketing), que mudam a cada renderizarCards().
let opcoesFiltroColuna = {}; // { chaveDaColuna: { tags: [], status: [], telemkt: [] } } — cache das opções disponíveis, usado ao reconstruir os chips sem esperar o próximo renderizarCards()

function toggleDropdownFiltroColuna(key) {
    const dropdown = document.getElementById(`filterDropdown-${key}`);
    if (!dropdown) return;
    const estavaAberto = dropdown.classList.contains('open');
    document.querySelectorAll('.col-filter-dropdown').forEach(d => d.classList.remove('open'));
    if (!estavaAberto) dropdown.classList.add('open');
}

// Fecha qualquer dropdown de filtro aberto ao clicar fora dele
document.addEventListener('click', (e) => {
    if (!e.target.closest('.col-tag-filter')) {
        document.querySelectorAll('.col-filter-dropdown').forEach(d => d.classList.remove('open'));
    }
});

function montarChips(containerId, valores, ativos, onClickHandlerName) {
    const container = document.getElementById(containerId);
    if (!container) return;

    const assinatura = valores.join('|');
    if (container.dataset.assinatura === assinatura) {
        // O conjunto de valores não mudou desde a última vez — só atualiza
        // quais chips estão marcados como ativos, sem recriar o DOM inteiro.
        container.querySelectorAll('.chip').forEach(chip => {
            chip.classList.toggle('active', ativos.includes(chip.getAttribute('data-valor')));
        });
        return;
    }

    if (valores.length === 0) {
        container.innerHTML = '<span style="font-size:10px; color:var(--text-muted);">Nenhum valor disponível ainda.</span>';
        container.dataset.assinatura = assinatura;
        return;
    }
    container.innerHTML = valores.map(v => {
        const ativo = ativos.includes(v);
        return `<button type="button" class="chip ${ativo ? 'active' : ''}" data-valor="${escapeHTML(v)}">${escapeHTML(v)}</button>`;
    }).join('');

    container.querySelectorAll('.chip').forEach(chip => {
        chip.addEventListener('click', () => onClickHandlerName(chip.getAttribute('data-valor')));
    });
    container.dataset.assinatura = assinatura;
}

// Mesma ideia de montarChips(), mas agrupando as tags por família
// (FAMILIAS_TAG) pra ficar mais fácil localizar no dropdown de filtro —
// "Sistema", "Nível", "Engajamento / SDR", "Objeções", "Interesses /
// Origem", "Outras". Reconstrói o grupo inteiro a cada chamada (sem o
// truque de assinatura de montarChips): a lista é pequena (algumas dezenas
// de tags), então o custo é desprezível.
function montarChipsTagsAgrupados(containerId, valores, ativos, onClickHandlerName) {
    const container = document.getElementById(containerId);
    if (!container) return;

    if (valores.length === 0) {
        container.innerHTML = '<span style="font-size:10px; color:var(--text-muted);">Nenhuma tag disponível ainda.</span>';
        return;
    }

    const grupos = new Map(); // label da família -> [tags]
    valores.forEach(v => {
        const label = identificarFamiliaTag(v).label;
        if (!grupos.has(label)) grupos.set(label, []);
        grupos.get(label).push(v);
    });

    const ordemLabels = FAMILIAS_TAG.map(f => f.label);
    const labelsOrdenados = Array.from(grupos.keys()).sort((a, b) => ordemLabels.indexOf(a) - ordemLabels.indexOf(b));

    container.innerHTML = labelsOrdenados.map(label => {
        const chipsHTML = grupos.get(label).sort().map(v => {
            const ativo = ativos.includes(v);
            return `<button type="button" class="chip ${ativo ? 'active' : ''}" data-valor="${escapeHTML(v)}">${escapeHTML(v)}</button>`;
        }).join('');
        return `
            <details class="tag-filter-grupo" ${grupos.get(label).some(v => ativos.includes(v)) ? 'open' : ''}>
                <summary class="tag-filter-grupo-titulo">${escapeHTML(label)} <small>${grupos.get(label).length}</small></summary>
                <div class="col-filter-chip-list">${chipsHTML}</div>
            </details>
        `;
    }).join('');

    container.querySelectorAll('.chip').forEach(chip => {
        chip.addEventListener('click', () => onClickHandlerName(chip.getAttribute('data-valor')));
    });
}

// Popula os 3 grupos de chips do dropdown de uma coluna com as opções que
// realmente aparecem nela (chamado a cada renderizarCards()).
function montarDropdownFiltroColuna(key, tagsDisponiveis) {
    // Une as tags que já aparecem nesta coluna com o catálogo de tags
    // sugeridas (TAGS_SUGERIDAS) — assim o dropdown já vem "rico" com o
    // padrão de qualificação do SDR, mesmo antes de qualquer lead ter sido
    // marcado com elas.
    const filtro = getFiltroColuna(key);
    // Um filtro sem correspondência deve mostrar zero, não desmarcar a tag
    // e revelar todos os contatos da coluna silenciosamente.
    const tagsComSugeridas = Array.from(new Set([...tagsDisponiveis, ...TAGS_SUGERIDAS, ...filtro.tags, ...filtro.tagsExcluidas]))
        .filter(tag => !ehTagHeuristicaLegada(tag)).sort();
    opcoesFiltroColuna[key] = { tags: tagsComSugeridas };

    montarChipsTagsAgrupados(`tagsChips-${key}`, tagsComSugeridas, filtro.tags, (v) => toggleFiltroColunaChip(key, 'tags', v));
    // Lista de exclusão fica FLAT (sem agrupar por família) — geralmente é
    // só 1 ou 2 tags de "situação" indesejada (No-Show, Lista de Espera...),
    // não precisa da mesma organização da lista de inclusão.
    montarChips(`tagsExcluidasChips-${key}`, tagsComSugeridas, filtro.tagsExcluidas, (v) => toggleFiltroColunaChipExcluir(key, v));

    atualizarBadgeFiltroColuna(key);
    const buscaTags = document.getElementById(`filterDropdown-${key}`)?.querySelector('.busca-tags');
    if (buscaTags?.value) buscarTagsDoFiltro(buscaTags);
}

async function toggleFiltroColunaChip(key, campo, valor) {
    const filtro = getFiltroColuna(key);
    const lista = filtro[campo];
    const idx = lista.indexOf(valor);
    if (idx >= 0) {
        lista.splice(idx, 1);
    } else {
        lista.push(valor);
        registrarUsoFiltroTag(valor); // só conta ativação, não remoção (campo é sempre 'tags' agora)
    }

    const opcoes = opcoesFiltroColuna[key] || { tags: [] };
    montarChipsTagsAgrupados(`tagsChips-${key}`, opcoes.tags, filtro.tags, (v) => toggleFiltroColunaChip(key, 'tags', v));
    // Reaplica a busca digitada no dropdown (os chips foram refeitos do zero).
    const buscaTags = document.querySelector(`#filterDropdown-${CSS.escape(key)} .busca-tags`);
    if (buscaTags && buscaTags.value) buscarTagsDoFiltro(buscaTags);

    atualizarBadgeFiltroColuna(key);
    // Garante o conteúdo COMPLETO da coluna antes de filtrar (ver bug real
    // "filtro só considera os visíveis", garantirColunaFiltravelCompleta()).
    await aplicarFiltrosEmTodaBase([key]);
}

// "Filter out": mesma mecânica do toggle de inclusão, só que marca a tag
// pra EXCLUIR (esconder qualquer lead que tenha ela), independente do que
// estiver marcado na lista de inclusão acima.
async function toggleFiltroColunaChipExcluir(key, valor) {
    const filtro = getFiltroColuna(key);
    const lista = filtro.tagsExcluidas;
    const idx = lista.indexOf(valor);
    if (idx >= 0) lista.splice(idx, 1);
    else lista.push(valor);

    const opcoes = opcoesFiltroColuna[key] || { tags: [] };
    montarChips(`tagsExcluidasChips-${key}`, opcoes.tags, filtro.tagsExcluidas, (v) => toggleFiltroColunaChipExcluir(key, v));

    atualizarBadgeFiltroColuna(key);
    await aplicarFiltrosEmTodaBase([key]);
}

// Lê os campos de texto/data/checkbox do dropdown (só aplicados ao clicar
// "Aplicar", diferente dos chips que já filtram na hora).
async function aplicarFiltroColunaCampos(key) {
    const filtro = getFiltroColuna(key);
    filtro.evento = (document.getElementById(`filtroEvento-${key}`) || {}).value || '';
    filtro.dataDe = (document.getElementById(`filtroDataDe-${key}`) || {}).value || '';
    filtro.dataAte = (document.getElementById(`filtroDataAte-${key}`) || {}).value || '';
    filtro.temTelefone = (document.getElementById(`filtroTemTelefone-${key}`) || {}).checked || false;
    filtro.temEmail = (document.getElementById(`filtroTemEmail-${key}`) || {}).checked || false;
    filtro.temResumo = (document.getElementById(`filtroTemResumo-${key}`) || {}).checked || false;
    filtro.resumoTexto = (document.getElementById(`filtroResumoTexto-${key}`) || {}).value || '';
    atualizarBadgeFiltroColuna(key);
    await aplicarFiltrosEmTodaBase([key]);
}

function limparFiltroColuna(key) {
    mostrarEstadoFiltroCompleto(key, '', false);
    filtrosColuna[key] = filtroColunaVazio();
    const ev = document.getElementById(`filtroEvento-${key}`); if (ev) ev.value = '';
    const dd = document.getElementById(`filtroDataDe-${key}`); if (dd) dd.value = '';
    const da = document.getElementById(`filtroDataAte-${key}`); if (da) da.value = '';
    const tt = document.getElementById(`filtroTemTelefone-${key}`); if (tt) tt.checked = false;
    const te = document.getElementById(`filtroTemEmail-${key}`); if (te) te.checked = false;
    const tr = document.getElementById(`filtroTemResumo-${key}`); if (tr) tr.checked = false;
    const rt = document.getElementById(`filtroResumoTexto-${key}`); if (rt) rt.value = '';

    const opcoes = opcoesFiltroColuna[key] || { tags: [] };
    montarChipsTagsAgrupados(`tagsChips-${key}`, opcoes.tags, [], (v) => toggleFiltroColunaChip(key, 'tags', v));
    montarChips(`tagsExcluidasChips-${key}`, opcoes.tags, [], (v) => toggleFiltroColunaChipExcluir(key, v));

    atualizarBadgeFiltroColuna(key);
    aplicarFiltroVisualColuna(key);
}

function atualizarBadgeFiltroColuna(key) {
    const badge = document.getElementById(`filterBadge-${key}`);
    if (!badge) return;
    const filtro = getFiltroColuna(key);
    let n = filtro.tags.length + filtro.tagsExcluidas.length;
    if (filtro.evento) n++;
    if (filtro.dataDe) n++;
    if (filtro.dataAte) n++;
    if (filtro.temTelefone) n++;
    if (filtro.temEmail) n++;
    if (filtro.temResumo) n++;
    if (filtro.resumoTexto) n++;

    if (n > 0) {
        badge.style.display = 'inline-flex';
        badge.innerText = n;
    } else {
        badge.style.display = 'none';
    }
}

// "Filtro Rápido: Ex-Alunos" — aplica a tag em TODAS as colunas de uma vez.
// Restaura qualquer coluna guardada na gaveta ANTES de filtrar — sem isso,
// um lead que bate no filtro mas está numa coluna recolhida (sem elemento
// no DOM) simplesmente não aparece em lugar nenhum, dando a falsa
// impressão de que "não achou nada" (bug real relatado pelo usuário,
// clicando nos KPIs de resgate ou matrícula do Dashboard).
async function quickFilterTag(tag) {
    if (colunasRecolhidas.size > 0) {
        colunasRecolhidas.clear();
        salvarColunasRecolhidasLocal();
        renderizarColunas();
    }
    columnsConfig.forEach(col => {
        const filtro = getFiltroColuna(col.key);
        if (!filtro.tags.includes(tag)) filtro.tags.push(tag);
    });
    registrarUsoFiltroTag(tag);
    await aplicarFiltrosEmTodaBase(getColumnKeys());
}

// ==========================================
// FILTRO RÁPIDO — tags mais usadas recentemente
// ==========================================
// Toda vez que uma tag é ATIVADA num filtro (por qualquer caminho —
// dropdown de coluna ou o próprio botão de filtro rápido), soma 1 pra ela
// aqui. Os botões de filtro rápido mostram sempre as mais usadas,
// persistido por navegador (não é um dado do time todo, só deste usuário).
const CHAVE_STORAGE_USO_FILTROS = 'crm_na_uso_filtros_tags';
const MAX_FILTROS_RAPIDOS = 5;
let usoFiltrosTags = carregarUsoFiltrosLocal();

function carregarUsoFiltrosLocal() {
    try {
        const salvo = localStorage.getItem(CHAVE_STORAGE_USO_FILTROS);
        if (salvo) return JSON.parse(salvo);
    } catch (e) { /* ignora e cai no padrão */ }
    return {};
}
function salvarUsoFiltrosLocal() {
    localStorage.setItem(CHAVE_STORAGE_USO_FILTROS, JSON.stringify(usoFiltrosTags));
}

function registrarUsoFiltroTag(tag) {
    usoFiltrosTags[tag] = (usoFiltrosTags[tag] || 0) + 1;
    salvarUsoFiltrosLocal();
    renderizarFiltrosRapidos();
}

// Enquanto o uso real ainda não preenche as 5 vagas, completa com esse
// ponto de partida — assim que o time realmente usar 5 tags diferentes em
// filtros, essas sugestões somem sozinhas, substituídas pelo uso de verdade.
const FILTROS_RAPIDOS_PADRAO = ['Temperatura: Quente', 'Inativo reaproximando', 'Janela de resgate', 'Não Contatar', 'Indicação de Aluno'];

function renderizarFiltrosRapidos() {
    const container = document.getElementById('filtrosRapidosContainer');
    if (!container) return;

    const usados = Object.entries(usoFiltrosTags)
        .filter(([tag]) => !ehTagHeuristicaLegada(tag))
        .sort((a, b) => b[1] - a[1])
        .map(([tag]) => tag);

    const lista = [...usados];
    FILTROS_RAPIDOS_PADRAO.forEach(tag => {
        if (lista.length < MAX_FILTROS_RAPIDOS && !lista.includes(tag)) lista.push(tag);
    });
    const topTags = lista.slice(0, MAX_FILTROS_RAPIDOS);

    if (topTags.length === 0) {
        container.innerHTML = '';
        return;
    }

    container.innerHTML = topTags.map(tag => {
        const usos = usoFiltrosTags[tag];
        const titulo = usos ? `Usado ${usos}x` : 'Sugestão padrão';
        // Mesma cor do badge da tag (classeVisualTag) em vez de um chip
        // genérico — reconhece pela cor, sem precisar ler o texto toda vez.
        return `<button type="button" class="tag filtro-rapido-btn ${classeVisualTag(tag)}" data-valor="${escapeHTML(tag)}" title="${escapeHTML(titulo)}">${escapeHTML(tag)}</button>`;
    }).join('');
    container.querySelectorAll('.filtro-rapido-btn').forEach(btn => {
        btn.addEventListener('click', () => quickFilterTag(btn.getAttribute('data-valor')));
    });
}

// "Limpar Tudo" — zera o filtro de TODAS as colunas + as buscas de texto
function limparFiltros() {
    getColumnKeys().forEach(key => mostrarEstadoFiltroCompleto(key, '', false));
    filtrosColuna = {};
    document.querySelectorAll('.column-search').forEach(input => { input.value = ''; });
    columnsConfig.forEach(col => {
        const ev = document.getElementById(`filtroEvento-${col.key}`); if (ev) ev.value = '';
        const dd = document.getElementById(`filtroDataDe-${col.key}`); if (dd) dd.value = '';
        const da = document.getElementById(`filtroDataAte-${col.key}`); if (da) da.value = '';
        const tt = document.getElementById(`filtroTemTelefone-${col.key}`); if (tt) tt.checked = false;
        const te = document.getElementById(`filtroTemEmail-${col.key}`); if (te) te.checked = false;
        const tr = document.getElementById(`filtroTemResumo-${col.key}`); if (tr) tr.checked = false;
        const rt = document.getElementById(`filtroResumoTexto-${col.key}`); if (rt) rt.value = '';
    });
    renderizarCards();
}

function parseDataBR(str) {
    if (!str) return null;
    const partes = str.trim().split(' ');
    const dataPartes = (partes[0] || '').split('/');
    if (dataPartes.length !== 3) return null;
    const [d, m, y] = dataPartes.map(Number);
    if (!d || !m || !y) return null;
    return new Date(y, m - 1, d);
}

// Recebe o eventoData cru (string "dd/mm/aaaa | dd/mm/aaaa | ...", vindo do
// atributo data-eventodata do card) em vez do lead inteiro — assim serve
// tanto pro filtro por coluna (que só tem acesso ao DOM) quanto a qualquer
// outro lugar que precise checar datas de evento.
function datasNoIntervalo(eventoDataStr, de, ate) {
    if (!de && !ate) return true;
    const datas = String(eventoDataStr || '').split('|').map(s => parseDataBR(s)).filter(Boolean);
    if (datas.length === 0) return false;
    const deD = de ? new Date(de + 'T00:00:00') : null;
    const ateD = ate ? new Date(ate + 'T23:59:59') : null;
    return datas.some(dt => (!deD || dt >= deD) && (!ateD || dt <= ateD));
}

// ==========================================
// 5. PESQUISA POR COLUNA (rápida, local + banco)
// ==========================================
// Espera a pessoa parar de digitar por um instante antes de buscar —
// sem isso, cada tecla digitada disparava uma varredura completa, o
// que também pesava bastante em colunas com muitos leads.
let timersFiltroColuna = {};
function filtroColunaComDebounce(key) {
    clearTimeout(timersFiltroColuna[key]);
    timersFiltroColuna[key] = setTimeout(() => processarBuscaColuna(key), 220);
}

const LIMITE_BUSCA_BANCO = 300;

// Busca no BANCO INTEIRO (não só nos leads já carregados no navegador).
// Isso é essencial em colunas com muitos milhares de leads (ex: "Frios"),
// onde só uma fração pequena costuma estar carregada localmente a
// qualquer momento.
async function processarBuscaColuna(key) {
    // A busca também participa dos filtros, sem limite silencioso de 300
    // resultados nem exceção para nomes com um caractere. Campo vazio não
    // precisa buscar a escola inteira: só reaplica o que já está na tela.
    const inputTexto = document.querySelector(`.column-search[data-col="col-${key}"]`);
    if (!baseFiltravelCompleta && !(inputTexto && inputTexto.value.trim())) { aplicarFiltroVisualColuna(key); return; }
    await aplicarFiltrosEmTodaBase([key]);
}

// Aplica, na coluna indicada, a busca de texto rápida E o filtro avançado
// completo (tags em E, status, telemarketing, evento, data, telefone/e-mail)
// ao mesmo tempo — tudo via show/hide no DOM, sem precisar re-renderizar
// os cards.
function aplicarFiltroVisualColuna(key) {
    const inputTexto = document.querySelector(`.column-search[data-col="col-${key}"]`);
    const termo = inputTexto ? inputTexto.value.trim().toLowerCase() : '';
    const filtro = getFiltroColuna(key);

    const cards = document.querySelectorAll(`#${CSS.escape('col-' + key)} .lead-card`);
    cards.forEach(card => {
        // Usa o atributo data-search (montado uma vez, quando o card é criado)
        // em vez de card.innerText — .innerText obriga o navegador a recalcular
        // layout (reflow) pra cada card, a cada tecla digitada, o que travava
        // a busca em colunas com muitos milhares de leads.
        const textoBusca = card.getAttribute('data-search') || '';
        const textoOk = !termo || textoBusca.includes(termo);

        const tagsCard = (card.getAttribute('data-tags') || '').split('|').filter(Boolean);
        const tagsOk = filtro.tags.length === 0 || filtro.tags.every(t => tagsCard.includes(t));
        // "Filter out": esconde o card se ele tiver QUALQUER uma das tags
        // marcadas pra excluir, independente do que passou no filtro acima.
        const tagsExcluidasOk = filtro.tagsExcluidas.length === 0 || !filtro.tagsExcluidas.some(t => tagsCard.includes(t));

        const eventoOk = !filtro.evento || (card.getAttribute('data-evento') || '').includes(filtro.evento.toLowerCase());
        const dataOk = datasNoIntervalo(card.getAttribute('data-eventodata') || '', filtro.dataDe, filtro.dataAte);
        const telefoneOk = !filtro.temTelefone || card.getAttribute('data-tem-telefone') === '1';
        const emailOk = !filtro.temEmail || card.getAttribute('data-tem-email') === '1';
        const temResumoOk = !filtro.temResumo || card.getAttribute('data-tem-resumo') === '1';
        const resumoTextoOk = !filtro.resumoTexto || (card.getAttribute('data-resumo') || '').includes(filtro.resumoTexto.toLowerCase());

        card.style.display = (textoOk && tagsOk && tagsExcluidasOk && eventoOk && dataOk && telefoneOk && emailOk && temResumoOk && resumoTextoOk) ? 'block' : 'none';
    });
}

// ==========================================
// BUSCA GLOBAL (todas as colunas de uma vez, banco inteiro da filial atual)
// ==========================================
// Diferente de processarBuscaColuna() (por coluna), esta busca não fica
// presa a nenhuma coluna — mostra um dropdown de resultados soltos, com a
// coluna de cada um, e clicar abre a gaveta direto (carregando o lead do
// banco primeiro, se ele ainda não tiver sido paginado pro navegador).
let timerBuscaGlobal = null;
function buscaGlobalComDebounce() {
    clearTimeout(timerBuscaGlobal);
    const input = document.getElementById('globalSearchInput');
    const termo = input ? input.value.trim() : '';
    if (termo.length < 2) { fecharResultadosBuscaGlobal(); return; }
    timerBuscaGlobal = setTimeout(processarBuscaGlobal, 250);
}

async function processarBuscaGlobal() {
    const input = document.getElementById('globalSearchInput');
    const resultsEl = document.getElementById('globalSearchResults');
    if (!input || !resultsEl) return;
    const termo = input.value.trim();
    if (termo.length < 2) { fecharResultadosBuscaGlobal(); return; }

    resultsEl.innerHTML = '<div class="global-search-loading"><i class="fa-solid fa-circle-notch fa-spin"></i> Buscando...</div>';
    resultsEl.classList.add('open');

    const termoSeguro = termo.replace(/[,()"\\]/g, ' '); // escapa vírgula (separador do .or() do PostgREST)
    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador, pessoaNome, pessoaTelefoneDDD, pessoaTelefoneNumero, pessoaEmail, funil_agencia')
        .eq('filial', filialAtual)
        .is('lixeira_em', null)
        .or(`pessoaNome.ilike.%${termoSeguro}%,pessoaTelefoneNumero.ilike.%${termoSeguro}%,pessoaEmail.ilike.%${termoSeguro}%`)
        .limit(30);

    if (input.value.trim() !== termo) return; // termo já mudou enquanto a busca rodava — descarta

    if (error) {
        resultsEl.innerHTML = '<div class="global-search-empty">Erro na busca — veja o console (F12).</div>';
        console.error('Erro na busca global:', error);
        return;
    }

    if (!data || data.length === 0) {
        resultsEl.innerHTML = '<div class="global-search-empty">Nenhum lead encontrado.</div>';
        return;
    }

    resultsEl.innerHTML = data.map(l => {
        const coluna = columnsConfig.find(c => c.key === l.funil_agencia);
        const nomeColuna = coluna ? coluna.label : (l.funil_agencia || '—');
        const tel = [l.pessoaTelefoneDDD, l.pessoaTelefoneNumero].filter(Boolean).join(' ') || 'Sem telefone';
        return `
            <div class="global-search-result-item" onclick="abrirResultadoBuscaGlobal('${l.pessoaIdentificador}')">
                <div class="global-search-result-name">${escapeHTML(l.pessoaNome || 'Sem nome')}</div>
                <div class="global-search-result-meta">
                    <span class="global-search-result-coluna">${escapeHTML(nomeColuna)}</span>
                    <span><i class="fa-solid fa-phone"></i> ${escapeHTML(tel)}</span>
                </div>
            </div>
        `;
    }).join('');
}

async function abrirResultadoBuscaGlobal(id, templateWhatsapp) {
    fecharResultadosBuscaGlobal();
    const jaCarregado = leadsAtuais.some(l => String(l.pessoaIdentificador) === String(id));
    if (!jaCarregado) {
        const { data, error } = await window.supabaseClient
            .from(NOME_TABELA)
            .select('*')
            .eq('pessoaIdentificador', id)
            .single();
        if (error || !data) { avisar('Não foi possível abrir esse lead — veja o console (F12).'); console.error(error); return; }
        leadsAtuais = [...leadsAtuais, data];
        renderizarCards();
    }
    // Garante que a aba CRM (onde o quadro vive) esteja visível antes de
    // rolar até o card — a busca pode ter vindo de outra aba (Leads a
    // Tratar, Lembretes do Dashboard).
    const abaCrm = document.getElementById('tab-crm');
    if (abaCrm && !abaCrm.classList.contains('active')) {
        switchModule('tab-crm', 'Prospecção Ativa', 'CRM Modularizado VS Code');
    }
    abrirGaveta(id, { templateWhatsapp });
    destacarCardNoQuadro(id);
}

// Rola o quadro até o card do lead e deixa uma borda piscando nele —
// assim, ao fechar a gaveta (ou já ali atrás, com a gaveta aberta), o
// card já está localizado e pronto pra arrastar, sem precisar catar
// visualmente em qual coluna/posição ele está.
let cardDestacadoAtual = null;
function destacarCardNoQuadro(id) {
    limparDestaqueCard();
    const card = document.getElementById(`card-${id}`);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
    card.classList.add('lead-card-destacado');
    cardDestacadoAtual = String(id);
}
function limparDestaqueCard() {
    if (cardDestacadoAtual == null) return;
    const card = document.getElementById(`card-${cardDestacadoAtual}`);
    if (card) card.classList.remove('lead-card-destacado');
    cardDestacadoAtual = null;
}

function fecharResultadosBuscaGlobal() {
    const resultsEl = document.getElementById('globalSearchResults');
    if (resultsEl) { resultsEl.classList.remove('open'); resultsEl.innerHTML = ''; }
}

document.addEventListener('click', (e) => {
    if (!e.target.closest('.global-search-wrapper')) fecharResultadosBuscaGlobal();
});

// ==========================================
// EXPORTAR LEADS PARA CSV
// ==========================================
// Exporta os leads já carregados no navegador (leadsAtuais) — respeita a
// mesma limitação documentada nos KPIs do Dashboard: não é uma extração
// exata do banco inteiro se ainda houver mais páginas por carregar
// ("Carregar Mais" visível na aba CRM).
function csvEscapeCampo(valor) {
    const str = String(valor ?? '');
    if (/[",\n;]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
    return str;
}

// Botão "Painel de Resultados" (aba Relatórios): abre em outra aba o painel dos
// dirigentes com o link guardado em painel_resultados_atalhos.
// Painéis de resultados (resultados.html): o da coordenação (todas as escolas) e um por
// escola, para cada diretor acompanhar só a sua. Os links (com a chave) ficam em
// painel_resultados_atalhos; aqui dá para abrir ou copiar para mandar ao diretor.
async function abrirPainelResultados() {
    const { data, error } = await supabaseClient.from('painel_resultados_atalhos')
        .select('rotulo, url, ordem').order('ordem');
    if (error || !data?.length) {
        alert('Não encontrei os links dos painéis.' + (error ? ' ' + error.message : ''));
        return;
    }
    let caixa = document.getElementById('modalPaineisResultados');
    if (!caixa) {
        caixa = document.createElement('div');
        caixa.id = 'modalPaineisResultados';
        caixa.className = 'paineis-resultados-fundo';
        caixa.addEventListener('click', (e) => { if (e.target === caixa) caixa.remove(); });
        document.body.appendChild(caixa);
    }
    const linhas = data.map((a, i) => `
        <li class="paineis-resultados-item">
            <span>${escapeHTML(a.rotulo)}</span>
            <span class="paineis-resultados-acoes">
                <button type="button" class="btn-secondary" data-abrir="${i}"><i class="fa-solid fa-arrow-up-right-from-square"></i> Abrir</button>
                <button type="button" class="btn-secondary" data-copiar="${i}"><i class="fa-regular fa-copy"></i> Copiar link</button>
            </span>
        </li>`).join('');
    caixa.innerHTML = `
        <div class="paineis-resultados-caixa" role="dialog" aria-label="Painéis de resultados">
            <div class="paineis-resultados-topo">
                <h3><i class="fa-solid fa-chart-line"></i> Painéis de resultados</h3>
                <button type="button" class="btn-secondary" data-fechar>Fechar</button>
            </div>
            <p>Cada escola tem o seu painel: copie o link e mande ao diretor. Ele abre no celular ou no computador, sem senha, e vê só a escola dele. O link funciona como uma chave: compartilhe apenas com o responsável.</p>
            <ul>${linhas}</ul>
        </div>`;
    caixa.querySelector('[data-fechar]').onclick = () => caixa.remove();
    caixa.querySelectorAll('[data-abrir]').forEach((b) => b.onclick = () => window.open(data[+b.dataset.abrir].url, '_blank', 'noopener'));
    caixa.querySelectorAll('[data-copiar]').forEach((b) => b.onclick = async () => {
        const url = data[+b.dataset.copiar].url;
        try { await navigator.clipboard.writeText(url); b.innerHTML = '<i class="fa-solid fa-check"></i> Copiado'; }
        catch { prompt('Copie o link:', url); }
    });
}

function exportarLeadsCSV() {
    if (leadsAtuais.length === 0) {
        avisar('Nenhum lead carregado para exportar. Abra a aba CRM e deixe os leads carregarem primeiro.');
        return;
    }

    const validKeys = getColumnKeys();
    const primeiraColuna = validKeys[0];
    const colunaDoLead = (lead) => {
        const chave = validKeys.includes(lead.funil_agencia) ? lead.funil_agencia : primeiraColuna;
        const col = columnsConfig.find(c => c.key === chave);
        return col ? col.label : chave;
    };

    const cabecalho = ['Nome', 'DDD', 'Telefone', 'E-mail', 'Coluna do Funil', 'Tags', 'Status', 'Filial'];
    const linhas = leadsAtuais.map(lead => [
        lead.pessoaNome || '',
        lead.pessoaTelefoneDDD || '',
        lead.pessoaTelefoneNumero || '',
        lead.pessoaEmail || '',
        colunaDoLead(lead),
        parseTags(lead.tags).map(t => t.trim()).filter(Boolean).join('; '),
        lead.pessoaStatus || '',
        lead.filial || ''
    ]);

    const csv = [cabecalho, ...linhas].map(linha => linha.map(csvEscapeCampo).join(',')).join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' }); // BOM pro Excel abrir acentuação certa
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `leads_${(filialAtual || 'filial').replace(/[^a-zA-Z0-9]+/g, '_')}_${hojeISOBrasilia()}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// ==========================================
// 6. ESTATÍSTICAS
// ==========================================
function atualizarStatsCarregando() {
    const el = document.getElementById('statsBar');
    if (el) el.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Carregando leads do Supabase...';
}

function atualizarStats(exibidos, totalCarregado) {
    const el = document.getElementById('statsBar');
    if (!el) return;
    const sufixoPaginacao = podeCarregarMais ? ' (ainda há mais no banco — use "Carregar Mais")' : '';
    el.innerHTML = `Exibindo <strong>${exibidos}</strong> de <strong>${totalCarregado}</strong> leads carregados${sufixoPaginacao}`;
}

function atualizarContadores() {
    columnsConfig.forEach(col => {
        const el = document.getElementById(`count-${col.key}`);
        if (el) el.innerText = document.querySelectorAll(`#${CSS.escape('col-' + col.key)} .lead-card`).length;
    });
}

// ==========================================
// DRAG AND DROP (ARRASTAR E SOLTAR)
// ==========================================
function arrastar(event, leadId) {
    event.dataTransfer.setData("leadId", leadId);
    event.dataTransfer.setData("cardElementId", event.target.id);
    event.target.style.opacity = "0.5";
}
function permitirDrop(event) {
    event.preventDefault();
    event.currentTarget.classList.add('drag-over');
}

async function soltar(event, novaColuna) {
    event.preventDefault();
    event.currentTarget.classList.remove('drag-over');

    const leadId = event.dataTransfer.getData("leadId");
    const card = document.getElementById(event.dataTransfer.getData("cardElementId"));
    if (card) card.style.opacity = "1";
    if (!leadId) return;

    // Se o card arrastado faz parte de uma seleção com mais de 1 lead, a
    // seleção inteira vai junto — arrastar 1 card já move todos, sem
    // precisar clicar em nada. Arrastar um card que NÃO está selecionado
    // move só ele, mesmo com outros selecionados (não mexe na seleção).
    const idsSelecionados = (cardsSelecionados.has(String(leadId)) && cardsSelecionados.size > 1)
        ? Array.from(cardsSelecionados)
        : [String(leadId)];
    // Soltar o card na própria coluna não é movimento: antes zerava o prazo
    // da coluna fria, gravava um movimento falso no log e mostrava "Desfazer".
    const colunaAtualDe = (id) => { const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === String(id)); return l ? l.funil_agencia : null; };
    const idsParaMover = idsSelecionados.filter(id => colunaAtualDe(id) !== novaColuna);
    if (idsParaMover.length === 0) return;

    if (idsParaMover.length > 1) limparSelecao();
    await moverLeadsParaColuna(idsParaMover, novaColuna);
}

// ==========================================
// SELEÇÃO EM MASSA E MOVIMENTAÇÃO ENTRE COLUNAS
// ==========================================
// Duas ações separadas, como pedido: primeiro seleciona os cards (um a um
// ou "Selecionar visíveis" numa coluna já filtrada — ex: filtrar por
// "WhatsApp Inválido" e selecionar todos), depois escolhe a coluna de
// destino e confirma o movimento numa barra separada. A seleção pode
// juntar cards de colunas diferentes antes de mover.
let cardsSelecionados = new Set();

function toggleSelecaoCard(id, marcado) {
    if (marcado) cardsSelecionados.add(String(id));
    else cardsSelecionados.delete(String(id));
    atualizarBarraSelecao();
}

// Alterna: se nem todos os cards VISÍVEIS da coluna (respeitando o filtro
// atual) estão selecionados, seleciona todos; se já estão todos, desmarca.
function toggleSelecionarTodosColuna(key) {
    const cards = [...document.querySelectorAll(`#${CSS.escape('col-' + key)} .lead-card`)].filter(c => c.style.display !== 'none');
    if (cards.length === 0) return;

    const idsVisiveis = cards.map(c => c.id.replace('card-', ''));
    const todosJaSelecionados = idsVisiveis.every(id => cardsSelecionados.has(id));

    idsVisiveis.forEach(id => {
        if (todosJaSelecionados) cardsSelecionados.delete(id);
        else cardsSelecionados.add(id);
    });

    cards.forEach(card => {
        const cb = card.querySelector('.lead-select input[type="checkbox"]');
        if (cb) cb.checked = !todosJaSelecionados;
    });

    atualizarBarraSelecao();
}

function limparSelecao() {
    cardsSelecionados.clear();
    document.querySelectorAll('.lead-select input[type="checkbox"]').forEach(cb => { cb.checked = false; });
    atualizarBarraSelecao();
}

function atualizarBarraSelecao() {
    const bar = document.getElementById('bulkActionBar');
    const contador = document.getElementById('bulkActionCount');
    if (!bar || !contador) return;
    const n = cardsSelecionados.size;
    if (n === 0) {
        bar.style.display = 'none';
        return;
    }
    bar.style.display = 'flex';
    contador.innerText = `${n} lead${n > 1 ? 's' : ''} selecionado${n > 1 ? 's' : ''}`;
}

// Repopula o <select> "mover para..." com as colunas atuais — chamado por
// renderizarColunas() sempre que o Kanban é (re)montado.
function montarSelectBulkAction() {
    const select = document.getElementById('bulkActionColuna');
    if (!select) return;
    select.innerHTML = columnsConfig.map(c => `<option value="${escapeHTML(c.key)}">${escapeHTML(c.label)}</option>`).join('');
}

function moverSelecionadosParaColuna() {
    const select = document.getElementById('bulkActionColuna');
    if (!select || cardsSelecionados.size === 0) return;
    const novaColuna = select.value;
    if (!novaColuna) return;

    const ids = Array.from(cardsSelecionados);
    limparSelecao();
    moverLeadsParaColuna(ids, novaColuna);
}

// ==========================================
// NOVO LEAD MANUAL (cadastro direto no CRM, sem vir do Mercúrio/Ulisses)
// ==========================================
// Pedido do usuário (2026-09-10): dar um jeito de cadastrar alguém que não
// veio de planilha/scraper nenhum (ex: quem ligou direto pra escola).
// Ganha a tag de sistema PERMANENTE "CRM" (TAG_LEAD_MANUAL, ver topo do
// arquivo) — diferente das outras tags, esta é bloqueada explicitamente em
// removerTag() (só some se o lead inteiro for apagado). ID sintético numa
// faixa própria (BASE_ID_LEAD_MANUAL), sorteado e checado contra os ids já
// carregados (mesmo padrão de dedup usado em js/matricula-importar.js).
function abrirNovoLeadManual() {
    document.getElementById('novoLeadManualNome').value = '';
    document.getElementById('novoLeadManualDDD').value = '';
    document.getElementById('novoLeadManualTelefone').value = '';
    document.getElementById('novoLeadManualEmail').value = '';
    // Pedido do usuário (2026-09-11): escolher a coluna inicial em vez de
    // sempre cair na primeira — populado a partir de columnsConfig, com a
    // primeira coluna pré-selecionada (comportamento de antes, agora só
    // editável).
    const selectColuna = document.getElementById('novoLeadManualColuna');
    selectColuna.innerHTML = columnsConfig.map(c => `<option value="${escapeHTML(c.key)}">${escapeHTML(c.label)}</option>`).join('');
    document.getElementById('modalNovoLeadManual').classList.add('open');
    document.getElementById('overlayModalNovoLeadManual').classList.add('active');
}
function fecharNovoLeadManual() {
    document.getElementById('modalNovoLeadManual').classList.remove('open');
    document.getElementById('overlayModalNovoLeadManual').classList.remove('active');
}

async function confirmarNovoLeadManual() {
    const nome = document.getElementById('novoLeadManualNome').value.trim();
    if (!nome) { avisar('Informe o nome do lead.'); return; }
    const ddd = document.getElementById('novoLeadManualDDD').value.trim();
    const telefone = document.getElementById('novoLeadManualTelefone').value.trim();
    const email = document.getElementById('novoLeadManualEmail').value.trim();
    const colunaEscolhida = document.getElementById('novoLeadManualColuna').value;

    const idsExistentes = new Set(leadsAtuais.map(l => String(l.pessoaIdentificador)));
    let novoId;
    do { novoId = String(BASE_ID_LEAD_MANUAL + Math.floor(Math.random() * 4900000)); } while (idsExistentes.has(novoId));

    const tags = [TAG_LEAD_MANUAL];
    if (!telefone) tags.push('Sem Telefone');
    if (!email) tags.push('Sem E-mail');

    const registro = {
        pessoaIdentificador: novoId,
        pessoaNome: nome,
        pessoaTelefoneDDD: ddd,
        pessoaTelefoneNumero: telefone,
        pessoaEmail: email,
        pessoaStatus: '',
        telemarketingStatus: '',
        eventoNome: '',
        eventoData: '',
        historico_eventos: [],
        tags: JSON.stringify(tags),
        funil_agencia: colunaEscolhida || (columnsConfig[0] ? columnsConfig[0].key : ''),
        filial: filialAtual,
    };

    const { error } = await window.supabaseClient.from(NOME_TABELA).insert(registro);
    if (error) { avisar('Erro ao criar o lead: ' + error.message); return; }

    fecharNovoLeadManual();
    registrarLogAtividade('criar_lead_manual', { pessoaIds: [novoId], detalhes: { nome } });
    await carregarLeads(filialAtual, true);
}

// ==========================================
// LIXEIRA DE LEADS (soft-delete com expiração automática em 30 dias)
// ==========================================
// Pedido do usuário (2026-09-10): jogar um lead fora sem apagar na hora —
// fica "na lixeira" (coluna `lixeira_em` preenchida,
// migracao_lixeira_lead.sql) por 30 dias, sumindo do Kanban/buscas normais,
// mas restaurável até lá. Depois de 30 dias, um cron job DENTRO do
// Postgres apaga de vez (limpar_lixeira_leads_vencidos(), mesmo padrão de
// pg_cron já usado pro disparo diário do Mercúrio) — não depende de
// ninguém abrir o CRM pra isso acontecer.
//
// Limitação conhecida: só a listagem principal do Kanban
// (carregarLeads()/carregarColunasSecundariasSemPaginacao()) e as buscas
// (global/por coluna) excluem lead na lixeira — alguns relatórios que
// consultam o banco DIRETO (RPCs da Agenda do Dia, Matrículas por Mês,
// Leads a Tratar) ainda podem contar um lead recém-jogado na lixeira até
// ele ser apagado de vez; aceitável por ora, mesmo nível de precisão
// "proxy" já documentado no resto do app.
async function moverParaLixeira(ids) {
    if (!ids || ids.length === 0) return;
    const n = ids.length;
    if (!confirm(`Mover ${n} lead${n > 1 ? 's' : ''} pra lixeira? Fica lá por 30 dias (dá pra restaurar até lá) e depois é apagado definitivamente.`)) return;

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ lixeira_em: new Date().toISOString() })
        .in('pessoaIdentificador', ids);
    if (error) { avisar('Erro ao mover pra lixeira: ' + error.message); return; }

    leadsAtuais = leadsAtuais.filter(l => !ids.includes(String(l.pessoaIdentificador)));
    limparSelecao();
    fecharGaveta();
    renderizarCards();
    atualizarContagemLixeira();
    registrarLogAtividade('mover_lixeira', { pessoaIds: ids.map(String) });
}

function moverSelecionadosParaLixeira() {
    if (cardsSelecionados.size === 0) return;
    moverParaLixeira(Array.from(cardsSelecionados));
}

function moverLeadAtualParaLixeira() {
    if (!currentLeadId) return;
    moverParaLixeira([String(currentLeadId)]);
}

async function atualizarContagemLixeira() {
    const badge = document.getElementById('lixeiraContagemBadge');
    if (!badge || !filialAtual) return;
    const { count, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador', { count: 'exact', head: true })
        .eq('filial', filialAtual)
        .not('lixeira_em', 'is', null);
    if (error) return;
    badge.textContent = count > 0 ? ` (${count})` : '';
}

async function abrirLixeira() {
    const lista = document.getElementById('lixeiraLista');
    lista.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Carregando...</p>';
    document.getElementById('modalLixeira').classList.add('open');
    document.getElementById('overlayModalLixeira').classList.add('active');

    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador, pessoaNome, lixeira_em')
        .eq('filial', filialAtual)
        .not('lixeira_em', 'is', null)
        .order('lixeira_em', { ascending: false });
    if (error) { lista.innerHTML = `<p style="font-size:12px; color:var(--na-red, #b91c1c);">Erro ao carregar a lixeira: ${escapeHTML(error.message)}</p>`; return; }

    if (!data || data.length === 0) {
        lista.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Lixeira vazia nesta filial.</p>';
        return;
    }

    lista.innerHTML = data.map(l => {
        const diasRestantes = Math.max(0, 30 - Math.floor((Date.now() - new Date(l.lixeira_em).getTime()) / 86400000));
        return `
            <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid #e2e8f0;">
                <div>
                    <strong style="font-size:13px;">${escapeHTML(l.pessoaNome || 'Sem nome')}</strong>
                    <div style="font-size:11px; color:var(--text-muted);">Some definitivamente em ${diasRestantes} dia${diasRestantes !== 1 ? 's' : ''}</div>
                </div>
                <div style="display:flex; gap:6px; flex-shrink:0;">
                    <button class="btn-secondary" onclick="restaurarDaLixeira('${l.pessoaIdentificador}')"><i class="fa-solid fa-rotate-left"></i> Restaurar</button>
                    <button class="btn-add-tag" onclick="excluirDefinitivoDaLixeira('${l.pessoaIdentificador}', ${argJs(l.pessoaNome || 'Sem nome')})"><i class="fa-solid fa-trash"></i> Excluir Agora</button>
                </div>
            </div>`;
    }).join('');
}
function fecharLixeira() {
    document.getElementById('modalLixeira').classList.remove('open');
    document.getElementById('overlayModalLixeira').classList.remove('active');
}
async function restaurarDaLixeira(id) {
    const { error } = await window.supabaseClient.from(NOME_TABELA).update({ lixeira_em: null }).eq('pessoaIdentificador', id);
    if (error) { avisar('Erro ao restaurar: ' + error.message); return; }
    registrarLogAtividade('restaurar_lixeira', { pessoaIds: [String(id)] });
    await abrirLixeira();
    await atualizarContagemLixeira();
    await carregarLeads(filialAtual, true);
}
async function excluirDefinitivoDaLixeira(id, nome) {
    if (!confirm(`Excluir "${nome}" DEFINITIVAMENTE? Não tem volta.`)) return;
    const { error } = await window.supabaseClient.from(NOME_TABELA).delete().eq('pessoaIdentificador', id);
    if (error) { avisar('Erro ao excluir: ' + error.message); return; }
    registrarLogAtividade('excluir_lixeira_definitivo', { pessoaIds: [String(id)], detalhes: { nome } });
    await abrirLixeira();
    await atualizarContagemLixeira();
}

// ==========================================
// REMOÇÃO A PEDIDO DO LEAD (LGPD) — pedido do usuário (2026-09-17)
// ==========================================
// Diferente da Lixeira (reversível por 30 dias) e da Zona de Perigo (apaga
// a filial inteira), isto é um "direito ao esquecimento" pontual: a
// própria pessoa pediu pra sair do cadastro. Faz 3 coisas, nesta ordem:
//   1. Grava em `contatos_removidos_lgpd` (nome/telefone/e-mail
//      normalizados) — consultada por confirmarEnviarImportacao()
//      (js/importador.js) ANTES de enviar qualquer lead ao Supabase, pra
//      nunca recriar essa pessoa numa reimportação futura do Ulisses/
//      Mercúrio.
//   2. Enfileira em `fila_desativacao_ulisses` (status 'pendente') — o
//      Ulisses tem sua PRÓPRIA ação "Desativar contato" (tela
//      #/telemarketing, liga contato.desativado + motivo='Não Pertube'),
//      só que só dá pra automatizar em modo ASSISTIDO (mesma limitação de
//      sempre — Cloudflare barra acesso 100% automático). Em vez de abrir
//      um Chromium na hora, a tarefa fica pendente e é processada sozinha
//      na PRÓXIMA rodada semanal de `ulisses-local.js` daquela filial
//      (ver processarFilaDesativacaoUlisses(), scraper/ulisses.js).
//   3. Apaga a linha de `leads_inscricoes` de vez (sem Lixeira — é
//      definitivo, por isso o confirm() é bem explícito).
async function abrirRemoverLeadLgpd() {
    if (!currentLeadId) return;
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (!lead) return;

    if (!confirm(`Remover "${lead.pessoaNome}" do cadastro A PEDIDO DELA?\n\nIsso vai:\n- apagar o cadastro DEFINITIVAMENTE do CRM (diferente da Lixeira, não tem como restaurar);\n- impedir que ela volte numa reimportação futura do Ulisses/Mercúrio;\n- desativar o contato no Ulisses (Não Perturbe), em até 10 minutos.`)) return;

    const telefoneBusca = [lead.pessoaTelefoneDDD, lead.pessoaTelefoneNumero].filter(Boolean).join('') || null;
    const nomeNormalizado = typeof normalizarNomeImport === 'function'
        ? normalizarNomeImport(lead.pessoaNome || '')
        : String(lead.pessoaNome || '').toUpperCase().trim();
    const telefoneNormalizado = typeof normalizarTelefoneParaChave === 'function'
        ? normalizarTelefoneParaChave(lead.pessoaTelefoneDDD, lead.pessoaTelefoneNumero)
        : null;
    const emailNormalizado = (lead.pessoaEmail || '').trim().toLowerCase() || null;
    const atendente = typeof obterNomeAtendente === 'function' ? obterNomeAtendente() : null;

    const { error: erroSupressao } = await window.supabaseClient.from('contatos_removidos_lgpd').insert({
        filial: filialAtual,
        nome: lead.pessoaNome,
        nome_normalizado: nomeNormalizado,
        telefone_normalizado: telefoneNormalizado,
        email_normalizado: emailNormalizado,
        motivo: 'Pedido do lead',
        removido_por: atendente,
    });
    if (erroSupressao) {
        avisar('Erro ao registrar a remoção (rode migracao_lgpd_remocao_contato.sql se ainda não rodou): ' + erroSupressao.message);
        return;
    }

    // Código do contato no Ulisses = pessoaIdentificador real (abaixo de 900000000; acima são ids criados pelo CRM).
    // Com ele, a Edge Function ulisses-nao-perturbe desativa o contato pela API em até 10 minutos (cron).
    const codigoUlisses = /^\d+$/.test(String(currentLeadId)) && Number(currentLeadId) < 900000000 ? Number(currentLeadId) : null;
    const { error: erroFila } = await window.supabaseClient.from('fila_desativacao_ulisses').insert({
        filial: filialAtual,
        nome: lead.pessoaNome,
        telefone_busca: telefoneBusca,
        ulisses_email_id: codigoUlisses,
        status: codigoUlisses ? 'pendente' : 'nao_encontrado',
        observacao: codigoUlisses ? null : 'Cadastro sem código do Ulisses (veio só do Mercúrio ou foi criado no CRM): desativar à mão no Ulisses, se existir lá.',
    });
    if (erroFila) console.warn('Não foi possível enfileirar a desativação no Ulisses (a remoção no CRM já foi salva):', erroFila.message);

    if (typeof registrarLogAtividade === 'function') {
        registrarLogAtividade('remocao_lgpd', {
            pessoaIds: [String(currentLeadId)],
            detalhes: { nome: lead.pessoaNome, telefone: telefoneBusca, email: emailNormalizado },
        });
    }

    const idParaApagar = currentLeadId;
    const nomeParaApagar = lead.pessoaNome;
    fecharGaveta();
    const { error: erroDelete } = await window.supabaseClient.from(NOME_TABELA).delete().eq('pessoaIdentificador', idParaApagar);
    if (erroDelete) {
        avisar('O registro de remoção/fila foi salvo, mas apagar o lead do CRM falhou: ' + erroDelete.message + ' — tente excluir manualmente pela Lixeira.');
        return;
    }

    leadsAtuais = leadsAtuais.filter(l => String(l.pessoaIdentificador) !== String(idParaApagar));
    renderizarCards();
    avisar(`"${nomeParaApagar}" removido(a) do CRM.${codigoUlisses ? ' No Ulisses, o contato é desativado (Não Perturbe) em até 10 minutos.' : ' Este cadastro não tem código do Ulisses: se a pessoa existir lá, desative à mão.'}`);
}

// ==========================================
// EDIÇÃO DE TAGS EM MASSA
// ==========================================
// Reaproveita a mesma seleção da barra de ação em massa. Diferente de
// moverLeadsParaColuna() (mesmo payload pra todo mundo), cada lead pode já
// ter um conjunto de tags diferente — precisa calcular o array de cada um
// individualmente e mandar um update por lead (em paralelo).
// Grava uma mudança de etiquetas sem atropelar o que o servidor gravou depois que a
// tela carregou ("Não Contatar", "Contato Recente", "Campanha: …"): relê as etiquetas
// do banco, aplica só a mudança pedida e grava. Devolve { tags } ou { error }.
async function gravarMudancaTags(pessoaId, mudar) {
    const { data, error: erroLeitura } = await window.supabaseClient.from(NOME_TABELA).select('tags').eq('pessoaIdentificador', String(pessoaId)).maybeSingle();
    if (erroLeitura) return { error: erroLeitura };
    const novas = mudar(parseTags(data?.tags).map(t => t.trim()).filter(Boolean));
    const tags = JSON.stringify(novas);
    const { error } = await window.supabaseClient.from(NOME_TABELA).update({ tags }).eq('pessoaIdentificador', String(pessoaId));
    return error ? { error } : { tags };
}

async function aplicarTagEmMassa(modo) {
    const input = document.getElementById('bulkActionTagInput');
    if (!input || cardsSelecionados.size === 0) return;
    const tag = input.value.trim();
    if (!tag) { avisar('Digite o nome da tag antes de aplicar.'); return; }

    const ids = Array.from(cardsSelecionados);
    const atualizacoes = [];

    ids.forEach(id => {
        const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
        if (!lead) return;
        let tagsArray = parseTags(lead.tags).map(t => t.trim()).filter(Boolean);
        const jaTem = tagsArray.includes(tag);
        if (modo === 'add' && !jaTem) tagsArray = [...tagsArray, tag];
        else if (modo === 'remove' && jaTem) tagsArray = tagsArray.filter(t => t !== tag);
        else return; // nada a fazer nesse lead (add já tinha / remove não tinha)

        lead.tags = JSON.stringify(tagsArray);
        atualizacoes.push({ pessoaIdentificador: String(id), tags: lead.tags });
    });

    if (atualizacoes.length === 0) {
        avisar(modo === 'add' ? 'Todos os selecionados já tinham essa tag.' : 'Nenhum dos selecionados tinha essa tag.');
        return;
    }

    input.value = '';
    renderizarCards(); // atualização otimista, igual moverLeadsParaColuna()

    const resultados = await Promise.all(atualizacoes.map(async ({ pessoaIdentificador }) => {
        const r = await gravarMudancaTags(pessoaIdentificador, (t) => modo === 'add' ? (t.includes(tag) ? t : [...t, tag]) : t.filter(x => x !== tag));
        const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === pessoaIdentificador);
        if (l && r.tags) l.tags = r.tags;
        return r;
    }));
    const comErro = resultados.filter(r => r.error);
    if (comErro.length > 0) {
        console.error('Erros ao aplicar tag em massa:', comErro.map(r => r.error));
        avisar(`Erro ao salvar a tag em ${comErro.length} lead(s) — recarregue a página e confira. Veja o console (F12) para detalhes.`);
    } else {
        registrarLogAtividade('tag_massa', { pessoaIds: atualizacoes.map(a => a.pessoaIdentificador), detalhes: { modo, tag } });
        limparSelecao();
    }
}

// Função única de movimentação, usada tanto pelo botão "Mover" (seleção em
// massa) quanto pelo soltar() do arrastar-e-soltar. Atualização OTIMISTA:
// já reflete em leadsAtuais + re-renderiza antes de esperar o Supabase
// confirmar (senão o arrastar de vários cards ficaria com uma pausa
// perceptível); se o servidor falhar, reverte local e avisa. Sempre mostra
// a barra de desfazer por 5s, com o estado anterior de cada lead.
//
// Portão de "Motivos de Perda": se o destino for uma coluna "Perdido"/
// "Lixeira" (ehColunaPerdido()), a movimentação de verdade só acontece
// depois que o modal de motivo for confirmado (confirmarMotivoPerda()) —
// sem isso, "por que perdemos matrículas" ficaria impossível de responder
// depois. O card simplesmente não se move enquanto o modal não é
// respondido (sem atualização otimista até esse ponto).
async function moverLeadsParaColuna(ids, novaColuna) {
    if (!ids || ids.length === 0) return;
    if (ehColunaPerdido(novaColuna)) { abrirModalMotivoPerda(ids, novaColuna); return; }
    await executarMovimentoParaColuna(ids, novaColuna);
}

async function executarMovimentoParaColuna(ids, novaColuna) {
    const agora = new Date().toISOString();
    const anteriores = ids.map(id => {
        const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
        return { id: String(id), funilAnterior: lead ? lead.funil_agencia : null, atualizadoAnterior: lead ? lead.funil_agencia_atualizado_em : null };
    });

    ids.forEach(id => {
        const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
        if (lead) { lead.funil_agencia = novaColuna; lead.funil_agencia_atualizado_em = agora; }
    });

    // Pedido do usuário (2026-09-15): ao mover pra outra coluna, some com
    // a seleção desses leads — aqui (não só no botão "Mover") cobre
    // TODOS os caminhos de movimentação de uma vez só (arrastar-e-soltar,
    // "Convidar (Link)" movendo pra Abordagem, motivo de perda), já que
    // executarMovimentoParaColuna() é o único ponto que todos passam.
    if (typeof cardsSelecionados !== 'undefined') {
        ids.forEach(id => cardsSelecionados.delete(String(id)));
        if (typeof atualizarBarraSelecao === 'function') atualizarBarraSelecao();
    }

    renderizarCards();
    mostrarUndoMovimento(anteriores, novaColuna);

    // funil_agencia_atualizado_em alimenta o SLA visual (renderizarCards())
    // — marca "desde quando" o lead está nesta coluna, pra saber se esfriou.
    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ funil_agencia: novaColuna, funil_agencia_atualizado_em: agora })
        .in('pessoaIdentificador', ids);

    if (error) {
        console.error('Erro ao mover leads:', error);
        avisar('Erro ao salvar no servidor — desfazendo a movimentação local.');
        anteriores.forEach(({ id, funilAnterior, atualizadoAnterior }) => {
            const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
            if (lead) { lead.funil_agencia = funilAnterior; lead.funil_agencia_atualizado_em = atualizadoAnterior; }
        });
        esconderUndoMovimento();
        renderizarCards();
        return;
    }

    registrarLogAtividade('mover_lead', {
        pessoaIds: ids.map(String),
        detalhes: { novaColuna, colunasAnteriores: [...new Set(anteriores.map(a => a.funilAnterior))] }
    });

    // Tarefas (js/tarefas.js) — mover um lead pra uma coluna que é
    // "gatilho de conclusão" de algum item de tarefa dele marca esse item
    // como concluído sozinho (pedido do usuário: "status pode mudar...
    // automaticamente quando mudamos o lead de coluna"). Best-effort,
    // nunca impede a movimentação em si.
    if (typeof sincronizarTarefasAoMoverColuna === 'function') {
        sincronizarTarefasAoMoverColuna(ids, novaColuna).catch(e => console.warn('Erro ao sincronizar tarefas com a movimentação de coluna:', e.message));
    }
}

// ==========================================
// MOTIVOS DE PERDA (Loss Reasons)
// ==========================================
// Qualquer coluna com "perdid" ou "lixeira" no nome/chave — mesma
// heurística por substring já usada pra achar Matriculados/Ativos/
// Recontato (js/eventos.js, js/matricula-importar.js), nunca cria a
// coluna sozinho. Mover um lead pra lá SEMPRE passa pelo modal de motivo
// primeiro (ver moverLeadsParaColuna() acima) — sem isso, o relatório de
// "por que perdemos matrículas" (aba Relatórios) ficaria impossível de
// montar depois.
const MOTIVOS_PERDA = ['Preço', 'Horário', 'Distância', 'Sem Retorno', 'Não se Interessou Mais', 'Já Matriculado em Outro Lugar', 'Outro'];
let idsPendentesPerda = [];
let colunaPendentePerda = null;

function ehColunaPerdido(chaveColuna) {
    const col = columnsConfig.find(c => c.key === chaveColuna);
    const texto = `${col ? col.label : ''} ${chaveColuna}`.toLowerCase();
    return /perdid|lixeira/.test(texto);
}

function abrirModalMotivoPerda(ids, novaColuna) {
    idsPendentesPerda = ids;
    colunaPendentePerda = novaColuna;
    const select = document.getElementById('motivoPerdaSelect');
    if (select) select.innerHTML = MOTIVOS_PERDA.map(m => `<option value="${escapeHTML(m)}">${escapeHTML(m)}</option>`).join('');
    const nota = document.getElementById('motivoPerdaNota');
    if (nota) nota.value = '';
    document.getElementById('modalMotivoPerda').classList.add('open');
    document.getElementById('overlayModalMotivoPerda').classList.add('active');
}
function fecharModalMotivoPerda() {
    document.getElementById('modalMotivoPerda').classList.remove('open');
    document.getElementById('overlayModalMotivoPerda').classList.remove('active');
    // Nada foi movido — o card simplesmente fica onde já estava.
    idsPendentesPerda = [];
    colunaPendentePerda = null;
}
async function confirmarMotivoPerda() {
    const select = document.getElementById('motivoPerdaSelect');
    const nota = document.getElementById('motivoPerdaNota');
    const motivo = select ? select.value : 'Outro';
    const notaTexto = nota ? nota.value.trim() : '';
    const motivoFinal = notaTexto ? `${motivo} — ${notaTexto}` : motivo;

    const ids = idsPendentesPerda;
    const novaColuna = colunaPendentePerda;
    fecharModalMotivoPerda();

    await executarMovimentoParaColuna(ids, novaColuna);
    await registrarMotivoPerda(ids, motivoFinal);
}

// Grava motivo_perda/data_perda + tag "Perdido" em cada lead — 1 update
// por lead (Promise.all), já que `tags` difere de lead pra lead (mesmo
// padrão de aplicarTagEmMassa() acima).
async function registrarMotivoPerda(ids, motivo) {
    const hojeISO = hojeISOBrasilia();
    const atualizacoes = ids.map(id => {
        const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
        if (!lead) return null;
        let tagsArray = parseTags(lead.tags).map(t => t.trim()).filter(Boolean);
        if (!tagsArray.includes('Perdido')) tagsArray = [...tagsArray, 'Perdido'];
        lead.tags = JSON.stringify(tagsArray);
        lead.motivo_perda = motivo;
        lead.data_perda = hojeISO;
        return { pessoaIdentificador: String(id), tags: lead.tags };
    }).filter(Boolean);

    renderizarCards();

    const resultados = await Promise.all(atualizacoes.map(a =>
        window.supabaseClient.from(NOME_TABELA)
            .update({ tags: a.tags, motivo_perda: motivo, data_perda: hojeISO })
            .eq('pessoaIdentificador', a.pessoaIdentificador)
    ));
    const erro = resultados.find(r => r.error);
    if (erro) {
        console.error('Erro ao salvar motivo de perda:', erro.error);
        avisar('O lead foi movido, mas houve um erro ao salvar o motivo — confira manualmente na ficha. Veja o console (F12) para detalhes.');
        return;
    }

    registrarLogAtividade('motivo_perda', { pessoaIds: atualizacoes.map(a => a.pessoaIdentificador), detalhes: { motivo } });
}

// ==========================================
// DESFAZER MOVIMENTAÇÃO (barra por 5s)
// ==========================================
let ultimoMovimento = null; // { anteriores: [{id, funilAnterior}], timeoutId }

function nomeColunaPorChave(key) {
    const col = columnsConfig.find(c => c.key === key);
    return col ? col.label : key;
}

function mostrarUndoMovimento(anteriores, novaColuna) {
    if (ultimoMovimento && ultimoMovimento.timeoutId) clearTimeout(ultimoMovimento.timeoutId);
    ultimoMovimento = { anteriores };

    const bar = document.getElementById('undoBar');
    const texto = document.getElementById('undoTexto');
    if (!bar || !texto) return;

    const n = anteriores.length;
    texto.innerText = `${n} lead${n > 1 ? 's' : ''} movido${n > 1 ? 's' : ''} para "${nomeColunaPorChave(novaColuna)}".`;
    bar.style.display = 'flex';
    ultimoMovimento.timeoutId = setTimeout(esconderUndoMovimento, 5000);
}

function esconderUndoMovimento() {
    const bar = document.getElementById('undoBar');
    if (bar) bar.style.display = 'none';
    ultimoMovimento = null;
}

async function desfazerUltimoMovimento() {
    if (!ultimoMovimento) return;
    const { anteriores } = ultimoMovimento;
    if (ultimoMovimento.timeoutId) clearTimeout(ultimoMovimento.timeoutId);
    esconderUndoMovimento();

    // Agrupa por coluna de origem (cada lead pode ter vindo de uma coluna
    // diferente) pra fazer poucos updates em vez de 1 por lead. Não
    // restaura o funil_agencia_atualizado_em exato de antes do movimento
    // (não vale a complexidade pra uma janela de desfazer de 5s) — grava
    // "agora" de novo, mesmo espírito de "acabou de entrar" na coluna.
    const agora = new Date().toISOString();
    const falhasDesfazer = [];
    const porColunaOrigem = new Map();
    anteriores.forEach(({ id, funilAnterior }) => {
        if (!porColunaOrigem.has(funilAnterior)) porColunaOrigem.set(funilAnterior, []);
        porColunaOrigem.get(funilAnterior).push(id);
    });

    for (const [coluna, ids] of porColunaOrigem) {
        ids.forEach(id => {
            const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
            if (lead) { lead.funil_agencia = coluna; lead.funil_agencia_atualizado_em = agora; }
        });
        const { error } = await window.supabaseClient.from(NOME_TABELA).update({ funil_agencia: coluna, funil_agencia_atualizado_em: agora }).in('pessoaIdentificador', ids);
        if (error) falhasDesfazer.push(error.message);
    }

    renderizarCards();
    if (falhasDesfazer.length) avisar('Não foi possível desfazer no banco: ' + falhasDesfazer[0] + '\nRecarregue a página para ver a coluna real.', 'erro');
}

// ==========================================
// DRAG-AND-DROP GENÉRICO PRA LISTAS REORDENÁVEIS
// ==========================================
// Reordenar QUALQUER lista de "Gerenciar X" (Colunas, Filiais, Tipos de
// Evento, Tags) arrastando a linha inteira — pedido do usuário: toda
// movimentação de item no CRM deve ser por arrastar-e-soltar, mesmo padrão
// já usado nos cards do Kanban acima (dataTransfer, sem addEventListener).
// Cada tela registra sua própria função de persistência/render em
// REORDENADORES_LISTA[contexto] — quem chama soltarNaLista() não sabe (nem
// precisa saber) se aquela lista é localStorage (colunas) ou uma tabela no
// Supabase (filiais/tipos_evento/tags_sugeridas).
const REORDENADORES_LISTA = {};
function iniciarArrastoLista(event, id) {
    event.dataTransfer.setData('itemListaId', String(id));
    event.target.style.opacity = '0.5';
}
function soltarNaLista(event, contexto, idDestino) {
    event.preventDefault();
    const idOrigem = event.dataTransfer.getData('itemListaId');
    if (!idOrigem || String(idOrigem) === String(idDestino)) return;
    const fn = REORDENADORES_LISTA[contexto];
    if (fn) fn(idOrigem, idDestino);
}

// Reordena um array de itens de uma tabela do Supabase (cada um com
// {id, ordem}) depois de um drag-and-drop: tira o item de origem, insere
// na posição do destino, e regrava `ordem` sequencial (0..N) pra TODOS os
// itens de uma vez (1 update por item, em paralelo) — mais robusto que só
// trocar 2 valores adjacentes (jeito antigo dos botões de mover), já que
// arrastar pode soltar bem longe da posição original. Usado por Filiais,
// Tipos de Evento (js/eventos.js) e Tags.
async function reordenarESalvarOrdem(tabela, cache, idOrigem, idDestino, aoTerminar) {
    const iOrigem = cache.findIndex(item => String(item.id) === String(idOrigem));
    const iDestino = cache.findIndex(item => String(item.id) === String(idDestino));
    if (iOrigem === -1 || iDestino === -1) return;

    const [movido] = cache.splice(iOrigem, 1);
    cache.splice(iDestino, 0, movido);

    const resultados = await Promise.all(
        cache.map((item, i) => window.supabaseClient.from(tabela).update({ ordem: i }).eq('id', item.id))
    );
    const erro = resultados.find(r => r.error);
    if (erro) { avisar('Erro ao reordenar: ' + erro.error.message); return; }
    if (aoTerminar) aoTerminar();
}

// ==========================================
// GERENCIAR COLUNAS DO FUNIL
// ==========================================
function abrirGerenciarColunas() {
    renderizarListaColunasModal();
    document.getElementById('modalColunas').classList.add('open');
    document.getElementById('overlayModal').classList.add('active');
}
function fecharGerenciarColunas() {
    document.getElementById('modalColunas').classList.remove('open');
    document.getElementById('overlayModal').classList.remove('active');
    // Garante que tudo que foi editado esteja refletido no quadro
    salvarColunasLocal();
    renderizarColunas();
    renderizarCards();
}

function renderizarListaColunasModal() {
    const container = document.getElementById('colunasList');
    container.innerHTML = columnsConfig.map((col, i) => `
        <div class="coluna-row" draggable="true" ondragstart="iniciarArrastoLista(event, '${col.key}')" ondragend="this.style.opacity='1'" ondragover="event.preventDefault()" ondrop="soltarNaLista(event, 'colunas', '${col.key}')">
            <i class="fa-solid fa-grip-vertical" style="color:var(--text-muted); cursor:grab;" title="Arraste pra reordenar"></i>
            <input type="color" value="${col.color}" onchange="atualizarCorColuna(${i}, this.value)">
            <input type="text" value="${escapeHTML(col.label)}" onchange="atualizarLabelColuna(${i}, this.value)">
            <button class="icon-btn danger" title="Remover coluna" onclick="removerColuna('${col.key}')"><i class="fa-solid fa-trash"></i></button>
        </div>
    `).join('');
}

function atualizarLabelColuna(i, novoLabel) {
    if (!columnsConfig[i]) return;
    columnsConfig[i].label = novoLabel.trim() || columnsConfig[i].label;
    salvarColunasLocal();
}
function atualizarCorColuna(i, novaCor) {
    if (!columnsConfig[i]) return;
    columnsConfig[i].color = novaCor;
    salvarColunasLocal();
}
REORDENADORES_LISTA['colunas'] = function reordenarColunasDrag(chaveOrigem, chaveDestino) {
    const iOrigem = columnsConfig.findIndex(c => c.key === chaveOrigem);
    const iDestino = columnsConfig.findIndex(c => c.key === chaveDestino);
    if (iOrigem === -1 || iDestino === -1) return;
    const [movido] = columnsConfig.splice(iOrigem, 1);
    columnsConfig.splice(iDestino, 0, movido);
    salvarColunasLocal();
    renderizarListaColunasModal();
};

function gerarChaveColuna(label) {
    let base = (label || 'COL').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!base) base = 'COL';
    let chave = base;
    let i = 1;
    const existentes = getColumnKeys();
    while (existentes.includes(chave)) { chave = `${base}_${i++}`; }
    return chave;
}

function adicionarColuna() {
    const label = prompt('Nome da nova coluna (etapa do funil):');
    if (!label || label.trim() === '') return;
    const key = gerarChaveColuna(label);
    columnsConfig.push({ key, label: label.trim(), color: '#0ea5e9' });
    salvarColunasLocal();
    renderizarListaColunasModal();
}

async function removerColuna(key) {
    if (columnsConfig.length <= 1) {
        avisar('É preciso manter pelo menos uma coluna no funil.');
        return;
    }
    const colunaAlvo = columnsConfig.find(c => c.key === key);
    const nomeColuna = colunaAlvo ? colunaAlvo.label : key;
    const fallback = columnsConfig.find(c => c.key !== key);
    if (!confirm(`Remover a coluna "${nomeColuna}"? Os leads nela serão movidos para "${fallback.label}".`)) return;

    columnsConfig = columnsConfig.filter(c => c.key !== key);
    salvarColunasLocal();
    renderizarListaColunasModal();

    const afetados = leadsAtuais.filter(l => l.funil_agencia === key);
    afetados.forEach(l => { l.funil_agencia = fallback.key; });

    renderizarColunas();
    renderizarCards();

    // Atualiza no Supabase em segundo plano (não trava a interface)
    for (const lead of afetados) {
        await window.supabaseClient
            .from(NOME_TABELA)
            .update({ funil_agencia: fallback.key })
            .eq('pessoaIdentificador', lead.pessoaIdentificador);
    }
}

// ==========================================
// GERENCIAR FILIAIS
// ==========================================
// Diferente de "Gerenciar Colunas" (só localStorage), filiais são uma
// tabela compartilhada no Supabase — cada edição já grava direto no banco,
// não só localmente. "Remover" = desativar (ativo=false): tira a filial do
// seletor principal sem apagar nenhum lead dela, mesmo padrão de retenção
// que "Ativo" já usa no Kanban.
let filiaisModalCache = []; // todas (ativas + inativas), carregadas ao abrir o modal

async function abrirGerenciarFiliais() {
    filiaisAbertasModal = new Set();
    await renderizarListaFiliaisModal();
    carregarStatusPinPaineis();
    if (typeof carregarStatusWhatsappOficial === 'function') carregarStatusWhatsappOficial();
    document.getElementById('modalFiliais').classList.add('open');
    document.getElementById('overlayModalFiliais').classList.add('active');
}
function fecharGerenciarFiliais() {
    document.getElementById('modalFiliais').classList.remove('open');
    document.getElementById('overlayModalFiliais').classList.remove('active');
    // Repopula os seletores que dependem da lista de filiais
    carregarFiliais();
    if (typeof popularFilialImportacao === 'function') popularFilialImportacao();
}

async function renderizarListaFiliaisModal() {
    const container = document.getElementById('filiaisList');
    if (!container) return;
    container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Carregando...</p>';

    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA_FILIAIS)
        .select('*')
        .order('ordem', { ascending: true });

    if (error) {
        container.innerHTML = `<p style="font-size:12px; color:#dc2626;">Erro ao carregar filiais: ${escapeHTML(error.message)}</p>`;
        return;
    }

    filiaisModalCache = data || [];
    const htmlFilial = (f) => {
        const campo = (rotulo, ajuda, controle, largo = false) => `
            <label class="filial-campo${largo ? ' largo' : ''}">
                <span class="filial-campo-rotulo">${rotulo}</span>
                ${controle}
                ${ajuda ? `<span class="filial-campo-ajuda">${ajuda}</span>` : ''}
            </label>`;
        const membrosMercurio = f.membros_mercurio != null ? `Em branco, usa o Mercúrio (hoje: ${f.membros_mercurio}).` : 'Em branco, usa a contagem do Mercúrio.';
        return `
        <details class="filial-bloco" data-filial-id="${f.id}" ${filiaisAbertasModal.has(String(f.id)) ? 'open' : ''}
            ontoggle="alternarFilialAbertaModal(this)" ondragover="event.preventDefault()" ondrop="soltarNaLista(event, 'filiais', '${f.id}')">
            <summary class="filial-cabecalho" draggable="true" ondragstart="iniciarArrastoLista(event, '${f.id}')" ondragend="this.style.opacity='1'">
                <i class="fa-solid fa-grip-vertical filial-alca" title="Arraste para reordenar" aria-hidden="true"></i>
                <span class="filial-nome">${escapeHTML(f.nome)}</span>
                <span class="filial-resumo">${resumoFilialModal(f)}</span>
                <i class="fa-solid fa-chevron-down filial-seta" aria-hidden="true"></i>
            </summary>
            <div class="filial-corpo">
                <div class="filial-opcoes">
                    <label class="filial-opcao"><input type="checkbox" data-campo="ativo" ${f.ativo ? 'checked' : ''} onchange="atualizarAtivoFilial(${f.id}, this.checked); atualizarResumoFilialModal(this)"> Ativa</label>
                    <label class="filial-opcao" title="Padrão desta filial no WhatsApp Unificado. Cada conversa pode desligar individualmente."><input type="checkbox" ${f.ia_sugestao_resposta_habilitada !== false ? 'checked' : ''} onchange="atualizarIaSugestaoFilial(${f.id}, this.checked)"> Sugestão de IA</label>
                    <label class="filial-opcao" title="Desligado: a filial continua no relatório, mas sai do total a cobrar (ex: Barra do Garças/MT)."><input type="checkbox" data-campo="modulo2" ${f.modulo2_contratado !== false ? 'checked' : ''} onchange="atualizarModulo2ContratadoFilial(${f.id}, this.checked); atualizarResumoFilialModal(this)"> Módulo 2 (SDR) cobrado</label>
                </div>
                <h4 class="filial-grupo">Identificação</h4>
                <div class="filial-grade">
                    ${campo('Nome', '', `<input type="text" data-campo="nome" value="${escapeHTML(f.nome)}" onchange="atualizarNomeFilial(${f.id}, this.value); atualizarResumoFilialModal(this)">`)}
                    ${campo('Nome na frase', 'Usado nas mensagens: "da Nova Acrópole do Jardim América".', `<input type="text" value="${escapeHTML(f.nome_com_preposicao || '')}" placeholder="do Jardim América" onchange="atualizarPreposicaoFilial(${f.id}, this.value)">`)}
                    ${campo('Endereço', 'Aparece na ficha de todo lead desta filial.', `<input type="text" value="${escapeHTML(f.endereco || '')}" onchange="atualizarEnderecoFilial(${f.id}, this.value)">`, true)}
                    ${campo('Horário das aulas do curso', 'O robô usa quando perguntam dias e horários. Ex.: "durante a semana, à noite, das 20h às 22h".', `<input type="text" value="${escapeHTML(f.horario_aulas || '')}" placeholder="durante a semana, à noite, das 20h às 22h" onchange="atualizarHorarioAulasFilial(${f.id}, this.value)">`, true)}
                    ${campo('Contato direto da escola', f.somente_responder ? 'Esta escola só responde: nada é enviado por iniciativa nossa, e o robô indica este contato em toda resposta.' : 'Telefone ou WhatsApp da escola, para o robô indicar quando preciso.', `<input type="text" value="${escapeHTML(f.contato_escola || '')}" placeholder="(62) 9 9999-9999" onchange="atualizarContatoEscolaFilial(${f.id}, this.value)">`, true)}
                    ${campo('WhatsApp do chefe da filial', 'Só números, com 55 e DDD. Recebe aviso de aniversário e resumo de lead.', `<input type="text" inputmode="numeric" value="${escapeHTML(f.whatsapp_chefe_numero || '')}" placeholder="5562991234567" onchange="atualizarWhatsappChefeFilial(${f.id}, this.value)">`, true)}
                    ${campo('WhatsApp do secretário de economia', 'Recebe a cobrança mensal e os lembretes de pagamento. Em branco, vai para o chefe da filial.', `<input type="text" inputmode="numeric" value="${escapeHTML(f.whatsapp_economia || '')}" placeholder="5562991234567" onchange="atualizarWhatsappFuncaoFilial(${f.id}, 'whatsapp_economia', this.value)">`, true)}
                    ${campo('WhatsApp do secretário de abertura de turma', 'Contato da escola para inscrições e assuntos da abertura de turma.', `<input type="text" inputmode="numeric" value="${escapeHTML(f.whatsapp_abertura_turma || '')}" placeholder="5562991234567" onchange="atualizarWhatsappFuncaoFilial(${f.id}, 'whatsapp_abertura_turma', this.value)">`, true)}
                    ${campo('PIN do painel do diretor', 'Com o PIN, o diretor vê nomes e telefones completos no painel da escola e pode agir (não contatar, observação, vagas da turma).', `<button type="button" class="btn-secondary" onclick="definirPinPainelFilial(${JSON.stringify(f.nome).replace(/"/g, '&quot;')})">Definir / redefinir PIN</button> <span class="pin-status" data-filial="${escapeHTML(f.nome)}" style="font-size:12px;color:var(--text-muted);"></span>`, true)}
                </div>
                <h4 class="filial-grupo">Respostas do robô</h4>
                <p class="filial-campo-ajuda">O que estiver preenchido aqui o robô responde sozinho. Em branco, ele diz que vai ver e passa a conversa para a equipe.</p>
                <div class="filial-grade">
                    ${campo('Primeira aula sem custo', 'Para quem não pode ir à aula experimental.', `<select onchange="atualizarFichaRoboFilial(${f.id}, 'primeira_aula', this.value)">
                        <option value="" ${!(f.ficha_robo || {}).primeira_aula ? 'selected' : ''}>Não definido (robô consulta a equipe)</option>
                        <option value="sim" ${(f.ficha_robo || {}).primeira_aula === 'sim' ? 'selected' : ''}>Pode assistir à primeira aula sem custo</option>
                        <option value="nao" ${(f.ficha_robo || {}).primeira_aula === 'nao' ? 'selected' : ''}>Não pode: só a aula experimental é gratuita</option>
                    </select>`, true)}
                    ${CAMPOS_FICHA_ROBO.map(c => campo(c.rotulo, c.ajuda, `<textarea rows="2" placeholder="${escapeHTML(c.exemplo)}" onchange="atualizarFichaRoboFilial(${f.id}, '${c.chave}', this.value)">${escapeHTML((f.ficha_robo || {})[c.chave] || '')}</textarea>`, true)).join('')}
                </div>
                ${((f.ficha_robo || {}).aprendido || []).length ? `<details class="ficha-robo-aprendido"><summary>Respostas guardadas pela equipe (${f.ficha_robo.aprendido.length})</summary>
                    ${f.ficha_robo.aprendido.map((a, i) => `<div class="ficha-robo-item"><div><strong>${escapeHTML(a.p || '')}</strong><br>${escapeHTML(a.r || '')}<br><span class="filial-campo-ajuda">${escapeHTML(a.por || '')}${a.em ? ' · ' + escapeHTML(String(a.em).slice(0, 10).split('-').reverse().join('/')) : ''}</span></div><button type="button" class="icon-btn danger" title="Apagar esta resposta" onclick="removerAprendidoFichaRobo(${f.id}, ${i})"><i class="fa-solid fa-trash"></i></button></div>`).join('')}
                </details>` : ''}
                <h4 class="filial-grupo">WhatsApp oficial da escola</h4>
                <p class="filial-campo-ajuda">Conecta o número da própria escola ao CRM sem tirá-lo do app WhatsApp Business do celular.</p>
                <div class="wpp-oficial" data-filial="${escapeHTML(f.nome)}"><span class="filial-campo-ajuda">Carregando...</span></div>
                <h4 class="filial-grupo">Mercúrio e cobrança</h4>
                <div class="filial-grade">
                    ${campo('Código no Mercúrio', 'Liga a sincronização diária com o banco do Mercúrio.', `<input type="text" data-campo="unidade" maxlength="3" value="${escapeHTML(f.mercurio_unidade || '')}" placeholder="JAM" onchange="atualizarMercurioUnidadeFilial(${f.id}, this.value); atualizarResumoFilialModal(this)">`)}
                    ${campo('Mensalidade do aluno (R$)', 'Base da comissão de 30%.', `<input type="number" step="0.01" min="0" value="${f.valor_mensalidade != null ? f.valor_mensalidade : ''}" onchange="atualizarValorMensalidadeFilial(${f.id}, this.value)">`)}
                    ${campo('Membros', `${membrosMercurio} Fixo: R$ 4,96 por membro/mês.`, `<input type="number" step="1" min="0" data-campo="membros" data-membros-mercurio="${f.membros_mercurio ?? ''}" value="${f.membros != null ? f.membros : ''}" onchange="atualizarMembrosFilial(${f.id}, this.value); atualizarResumoFilialModal(this)">`)}
                    ${campo('Valor fixo manual (R$)', 'Se preenchido, substitui membros × R$ 4,96.', `<input type="number" step="0.01" min="0" value="${f.valor_fixo_mensal_agencia != null ? f.valor_fixo_mensal_agencia : ''}" onchange="atualizarValorFixoFilial(${f.id}, this.value)">`)}
                    ${campo('CNPJ para cobrança', 'De quem paga o boleto da Cora (só números).', `<input type="text" inputmode="numeric" maxlength="18" value="${escapeHTML(f.cnpj_cobranca || '')}" placeholder="00.000.000/0001-00" onchange="atualizarCnpjCobrancaFilial(${f.id}, this.value)">`)}
                </div>
            </div>
        </details>`;
    };
    // Inativas ficam numa gaveta fechada no fim da lista (pedido do usuário, 06/11).
    const ativas = filiaisModalCache.filter(f => f.ativo);
    const inativas = filiaisModalCache.filter(f => !f.ativo);
    container.innerHTML = ativas.map(htmlFilial).join('') + (inativas.length ? `
        <details class="filiais-inativas" ${gavetaFiliaisInativasAberta ? 'open' : ''} ontoggle="gavetaFiliaisInativasAberta = this.open">
            <summary class="filiais-inativas-cabecalho"><i class="fa-solid fa-chevron-right filiais-inativas-seta" aria-hidden="true"></i> Filiais inativas <span class="filial-chip">${inativas.length}</span></summary>
            <div class="filiais-inativas-lista">${inativas.map(htmlFilial).join('')}</div>
        </details>` : '');
}
let gavetaFiliaisInativasAberta = false;

// Cada filial abre e fecha; todas começam fechadas ao abrir o modal. O Set
// só guarda quais o usuário abriu, pra reordenar (que redesenha a lista)
// não fechar o que ele estava editando.
let filiaisAbertasModal = new Set();
function alternarFilialAbertaModal(details) {
    const id = details.dataset.filialId;
    if (details.open) filiaisAbertasModal.add(id); else filiaisAbertasModal.delete(id);
}

// Resumo do cabeçalho fechado: o que mais se confere sem abrir a filial.
function resumoFilialModal({ ativo, modulo2_contratado, mercurio_unidade, membros, membros_mercurio }) {
    const chips = [];
    if (!ativo) chips.push('<span class="filial-chip filial-chip-alerta">Inativa</span>');
    chips.push(modulo2_contratado !== false
        ? '<span class="filial-chip filial-chip-ok">Módulo 2</span>'
        : '<span class="filial-chip">Sem cobrança</span>');
    if (mercurio_unidade) chips.push(`<span class="filial-chip">${escapeHTML(mercurio_unidade)}</span>`);
    const qtd = membros != null ? membros : membros_mercurio;
    if (qtd != null) chips.push(`<span class="filial-chip">${qtd} membros</span>`);
    return chips.join('');
}
function atualizarResumoFilialModal(el) {
    const bloco = el.closest('.filial-bloco');
    if (!bloco) return;
    const ler = campo => bloco.querySelector(`[data-campo="${campo}"]`);
    const membros = ler('membros');
    const valorMembros = membros.value.trim();
    bloco.querySelector('.filial-nome').textContent = ler('nome').value.trim();
    bloco.querySelector('.filial-resumo').innerHTML = resumoFilialModal({
        ativo: ler('ativo').checked,
        modulo2_contratado: ler('modulo2').checked,
        mercurio_unidade: ler('unidade').value.trim().toUpperCase(),
        membros: valorMembros === '' ? null : Number(valorMembros),
        membros_mercurio: membros.dataset.membrosMercurio === '' ? null : Number(membros.dataset.membrosMercurio),
    });
}
REORDENADORES_LISTA['filiais'] = (idOrigem, idDestino) =>
    reordenarESalvarOrdem(NOME_TABELA_FILIAIS, filiaisModalCache, idOrigem, idDestino, renderizarListaFiliaisModal);

async function atualizarNomeFilial(id, novoNome) {
    novoNome = novoNome.trim();
    if (!novoNome) return;
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ nome: novoNome }).eq('id', id);
    if (error) avisar('Erro ao salvar nome: ' + error.message);
}

async function atualizarAtivoFilial(id, ativo) {
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ ativo }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Pedido do usuário (2026-09-29): "permita habilitar ou desabilitar essa
// função [sugestão de resposta por IA] por conversa, e também por
// filial" — este é o padrão DA FILIAL; cada lead pode sobrescrever na
// própria conversa do WhatsApp Unificado (leads_inscricoes.ia_sugestao_resposta,
// null = segue este padrão — ver renderizarTagsWpp()/toggle de IA em
// js/whatsapp.js e a RPC mensagens_candidatas_sugestao_resposta()).
async function atualizarIaSugestaoFilial(id, habilitada) {
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ ia_sugestao_resposta_habilitada: habilitada }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// "do Jardim América" / "de Barra do Garças" — usado pra pré-preencher a
// variável "filial" nos modelos de WhatsApp (js/whatsapp.js), sem
// precisar digitar toda vez. Propriedade da FILIAL (igual pra qualquer
// atendente), não uma preferência pessoal — por isso fica aqui, não em
// localStorage.
async function atualizarPreposicaoFilial(id, novoValor) {
    novoValor = novoValor.trim();
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ nome_com_preposicao: novoValor || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Número de WhatsApp do chefe de filial/professor responsável — só
// dígitos (E.164 sem "+"), destinatário do aviso de aniversário de aluno
// Ativo (job diário do Mercúrio) e do resumo de lead sob demanda (gaveta
// do lead). Ver migracao_filial_whatsapp_chefe.sql.
// PIN do painel do diretor (painel_resultados_links.pin_hash): definido pelo admin,
// conferindo a senha do CRM de novo (a chave publishable não prova nada sozinha).
async function definirPinPainelFilial(nomeFilial) {
    const usuario = typeof usuarioLogado === 'function' ? usuarioLogado() : null;
    if (!usuario || !usuario.ehAdmin) { avisar('Só um administrador define o PIN.'); return; }
    const pin = prompt(`Novo PIN de 6 números para o painel de "${nomeFilial}":`);
    if (pin == null) return;
    if (!/^\d{6}$/.test(pin.trim())) { avisar('O PIN precisa ter exatamente 6 números.'); return; }
    const senha = prompt('Confirme com a sua senha do CRM:');
    if (senha == null) return;
    const { data, error } = await window.supabaseClient.rpc('painel_definir_pin', { p_filial: nomeFilial, p_pin: pin.trim(), p_usuario: usuario.nome, p_senha_hash: await calcularHashSenha(senha) });
    if (error || !data?.ok) { avisar('Não foi possível definir o PIN: ' + (error?.message || data?.erro || 'erro')); return; }
    avisar(`PIN definido. Mande ao diretor por um canal diferente do link. Sessões antigas do painel foram encerradas.`);
    carregarStatusPinPaineis();
}
async function carregarStatusPinPaineis() {
    const spans = document.querySelectorAll('.pin-status');
    if (!spans.length) return;
    const { data } = await window.supabaseClient.rpc('painel_pin_status');
    const por = new Map((data || []).map(r => [r.filial, r]));
    spans.forEach(sp => {
        const r = por.get(sp.dataset.filial);
        sp.textContent = !r ? 'Esta escola ainda não tem painel.' : r.pin_definido_em ? 'PIN definido em ' + new Date(r.pin_definido_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + (r.bloqueado_ate && new Date(r.bloqueado_ate) > new Date() ? ' · bloqueado por tentativas erradas' : '') : 'Sem PIN: o painel mostra nomes e telefones resumidos.';
    });
}
// WhatsApp por função na escola (16/11/2026): secretário de economia (cobrança) e de abertura de turma.
async function atualizarWhatsappFuncaoFilial(id, coluna, novoValor) {
    if (!['whatsapp_economia', 'whatsapp_abertura_turma'].includes(coluna)) return;
    const numero = String(novoValor || '').replace(/\D/g, '');
    if (numero && !/^55\d{10,11}$/.test(numero)) { avisar('Use só números, com 55 e DDD (ex.: 5562991234567).'); return; }
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ [coluna]: numero || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

async function atualizarWhatsappChefeFilial(id, novoValor) {
    novoValor = novoValor.replace(/\D/g, '');
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ whatsapp_chefe_numero: novoValor || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Valor da mensalidade/contribuição da filial — base do cálculo de
// receita e comissão de SDR no relatório "Matrículas por Mês" (aba
// Relatórios). Ver migracao_filial_valor_mensalidade.sql.
async function atualizarValorMensalidadeFilial(id, novoValor) {
    const numero = novoValor.trim() === '' ? null : parseFloat(novoValor.replace(',', '.'));
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ valor_mensalidade: (numero === null || isNaN(numero)) ? null : numero }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// CNPJ de quem paga o boleto da Cora (cobranca-cora.js), 16/11/2026.
async function atualizarCnpjCobrancaFilial(id, valor) {
    const dig = String(valor || '').replace(/\D/g, '');
    if (dig && dig.length !== 14 && dig.length !== 11) { avisar('CNPJ precisa ter 14 números (ou CPF, 11).'); return; }
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ cnpj_cobranca: dig || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Taxa FIXA mensal que a agência cobra da escola (independente de
// matrícula nova) — diferente de valor_mensalidade (do aluno). Somada à
// comissão de 30% no total a cobrar da tela "Comissão do SDR — Todas as
// Filiais". Ver migracao_filial_cobranca.sql.
async function atualizarValorFixoFilial(id, novoValor) {
    const numero = novoValor.trim() === '' ? null : parseFloat(novoValor.replace(',', '.'));
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ valor_fixo_mensal_agencia: (numero === null || isNaN(numero)) ? null : numero }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Módulo 2 (Máquina/SDR) contratado? — filial em teste/trabalho que
// ainda não entra na cobrança oficial (ex: Barra do Garças/MT). Desligar
// NUNCA some com o dado do relatório (matrículas/receita continuam
// calculados), só tira a filial do TOTAL a cobrar e do Fixo/Sucesso.
// Ver migracao_filial_pricing_proposta.sql (renomeado de cobra_comissao).
async function atualizarModulo2ContratadoFilial(id, contratado) {
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ modulo2_contratado: contratado }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Quantidade de MEMBROS — categoria própria do Mercúrio (menu "Membros",
// NÃO é o mesmo que a tag "Ativo" nem "Ativo+Membro" do CRM). O campo
// manual da filial vence; em branco, usa a contagem automática do Mercúrio.
async function atualizarMercurioUnidadeFilial(id, novoValor) {
    const codigo = String(novoValor || '').trim().toUpperCase() || null;
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ mercurio_unidade: codigo }).eq('id', id);
    if (error) { avisar('Erro ao salvar o código do Mercúrio: ' + error.message); return; }
    const f = (filiaisDisponiveis || []).find(x => x.id === id);
    if (f) f.mercurio_unidade = codigo;
}

async function atualizarMembrosFilial(id, novoValor) {
    const numero = novoValor.trim() === '' ? null : Number(novoValor);
    if (numero !== null && (!Number.isSafeInteger(numero) || numero < 0)) {
        avisar('A quantidade de membros precisa ser um número inteiro igual ou maior que zero.');
        return;
    }
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ membros: numero }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

// Endereço completo da filial — só pra exibição na gaveta do lead (bloco
// "Filial"), responder "onde fica?"/"qual o valor?" sem trocar de aba.
// Ver migracao_filial_endereco.sql.
async function atualizarEnderecoFilial(id, novoValor) {
    novoValor = novoValor.trim();
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ endereco: novoValor || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}


// Ficha de respostas do robô (filiais.ficha_robo, 18/12/2026): o que a escola responde sobre as
// perguntas que mais faziam o robô passar a conversa para a equipe.
const CAMPOS_FICHA_ROBO = [
    { chave: 'curso_online', rotulo: 'Curso on-line', ajuda: 'Existe? Como funciona?', exemplo: 'Não temos curso on-line; as aulas são presenciais.' },
    { chave: 'outros_horarios', rotulo: 'Outros dias e horários de aula', ajuda: 'Turmas em outro dia, à tarde, aos sábados.', exemplo: 'Além da turma de quarta às 20h, temos turma aos sábados às 9h.' },
    { chave: 'proxima_turma', rotulo: 'Próxima turma', ajuda: 'Quando abre a próxima, e o início dos níveis seguintes.', exemplo: 'A próxima turma abre em março de 2027.' },
    { chave: 'pagamento', rotulo: 'Formas de pagamento', ajuda: '', exemplo: 'Pix, cartão de crédito ou dinheiro, na secretaria.' },
    { chave: 'outros_cursos', rotulo: 'Outros cursos e atividades', ajuda: 'Oratória, clube de leitura, voluntariado.', exemplo: 'O curso de oratória acontece no primeiro semestre. Clube de leitura toda última sexta do mês.' },
    { chave: 'videos', rotulo: 'Vídeos e palestras gravadas', ajuda: 'Link do canal ou de palestras.', exemplo: 'https://www.youtube.com/@novaacropole' },
    { chave: 'estacionamento', rotulo: 'Estacionamento e acesso', ajuda: '', exemplo: 'Há vagas na rua em frente à escola.' },
    { chave: 'outras', rotulo: 'Outras informações', ajuda: 'Qualquer outra resposta que o robô possa dar.', exemplo: '' },
];

async function gravarFichaRoboFilial(id, alterar) {
    // Relê do banco antes de gravar: a equipe pode ter guardado uma resposta pelo WhatsApp neste meio-tempo.
    const { data, error: e1 } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).select('ficha_robo').eq('id', id).maybeSingle();
    if (e1) { avisar('Erro ao ler a ficha: ' + e1.message); return null; }
    const ficha = { ...((data && data.ficha_robo) || {}) };
    alterar(ficha);
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ ficha_robo: ficha }).eq('id', id);
    if (error) { avisar('Erro ao salvar: ' + error.message); return null; }
    const emCache = (typeof filiaisModalCache !== 'undefined' ? filiaisModalCache : []).find(x => x.id === id);
    if (emCache) emCache.ficha_robo = ficha;
    return ficha;
}

async function atualizarFichaRoboFilial(id, chave, valor) {
    valor = String(valor || '').trim();
    await gravarFichaRoboFilial(id, (ficha) => { if (valor) ficha[chave] = valor; else delete ficha[chave]; });
}

async function removerAprendidoFichaRobo(id, indice) {
    if (!confirm('Apagar esta resposta? O robô deixa de usá-la.')) return;
    const ficha = await gravarFichaRoboFilial(id, (f) => { f.aprendido = (f.aprendido || []).filter((_, i) => i !== indice); });
    if (ficha && typeof abrirGerenciarFiliais === 'function') abrirGerenciarFiliais();
}

async function atualizarHorarioAulasFilial(id, novoValor) {
    novoValor = novoValor.trim();
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ horario_aulas: novoValor || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

async function atualizarContatoEscolaFilial(id, novoValor) {
    novoValor = novoValor.trim();
    const { error } = await window.supabaseClient.from(NOME_TABELA_FILIAIS).update({ contato_escola: novoValor || null }).eq('id', id);
    if (error) avisar('Erro ao salvar: ' + error.message);
}

async function adicionarFilial() {
    const nome = prompt('Nome da nova filial:');
    if (!nome || !nome.trim()) return;

    const proximaOrdem = filiaisModalCache.length > 0
        ? Math.max(...filiaisModalCache.map(f => f.ordem || 0)) + 1
        : 0;

    const { error } = await window.supabaseClient
        .from(NOME_TABELA_FILIAIS)
        .insert({ nome: nome.trim(), ativo: true, ordem: proximaOrdem });

    if (error) { avisar('Erro ao criar filial: ' + error.message); return; }
    renderizarListaFiliaisModal();
}

// ==========================================
// NAVEGAÇÃO MULTI-ABAS (SIDEBAR)
// ==========================================
const ICONES_MODULO = {
    'tab-dashboard': 'fa-solid fa-chart-line',
    'tab-crm': 'fa-solid fa-users-viewfinder',
    'tab-agenda': 'fa-solid fa-calendar-days',
    'tab-whatsapp': 'fa-brands fa-whatsapp',
    'tab-relatorios': 'fa-solid fa-chart-simple',
    'tab-leads-tratar': 'fa-solid fa-clone',
    'tab-importar': 'fa-solid fa-file-import',
    'tab-tarefas': 'fa-solid fa-list-check'
};

function switchModule(tabId, title, subtitle) {
    // Alterna qual .tab-pane está visível
    document.querySelectorAll('.tab-pane').forEach(pane => pane.classList.remove('active'));
    const paneAlvo = document.getElementById(tabId);
    if (paneAlvo) paneAlvo.classList.add('active');

    // Alterna qual ícone da sidebar fica "aceso"
    document.querySelectorAll('.sidebar-icon').forEach(icon => icon.classList.remove('active'));
    const iconeAlvo = document.querySelector(`.sidebar-icon[data-tab="${tabId}"]`);
    if (iconeAlvo) iconeAlvo.classList.add('active');

    // Atualiza título/subtítulo/ícone da topbar
    const topbarIcon = document.getElementById('topbar-icon');
    if (topbarIcon) topbarIcon.className = ICONES_MODULO[tabId] || 'fa-solid fa-circle';
    const topbarTitle = document.getElementById('topbar-title-text');
    if (topbarTitle) topbarTitle.innerText = title;
    const topbarSubtitle = document.getElementById('topbar-subtitle');
    if (topbarSubtitle) topbarSubtitle.innerText = subtitle;

    // Atualiza o conteúdo da aba que acabou de ficar visível
    if (tabId === 'tab-dashboard') {
        atualizarDashboard();
        if (typeof atualizarAgendaGeral === 'function') atualizarAgendaGeral();
    }
    if (tabId === 'tab-relatorios') atualizarRelatorios();
    if (tabId === 'tab-agenda' && typeof carregarEventos === 'function') carregarEventos();
    if (tabId === 'tab-leads-tratar' && typeof carregarLeadsATratar === 'function') carregarLeadsATratar();
    if (tabId === 'tab-leads-tratar' && typeof carregarConversasImportadasATratar === 'function') carregarConversasImportadasATratar();
    if (tabId === 'tab-whatsapp') {
        const wppSearchEl = document.getElementById('wppSearch');
        renderizarContatosWpp(wppSearchEl ? wppSearchEl.value : '');
    }
    if (tabId === 'tab-importar' && typeof popularFilialImportacao === 'function') {
        popularFilialImportacao();
    }
    if (tabId === 'tab-tarefas' && typeof carregarTarefas === 'function') carregarTarefas();
}

// ==========================================
// ZONA DE PERIGO — apagar todos os leads de uma filial
// ==========================================
// Usado antes de reimportar do zero (ex: quando os dados atuais vieram de
// um processo externo, fora do importador do próprio CRM). Confirmação =
// digitar o nome exato da filial, mais um confirm() nativo como rede de
// segurança extra — não tem senha nem login no app.
async function atualizarContagemExclusao() {
    const select = document.getElementById('importFilialSelect');
    const container = document.getElementById('importDangerContagem');
    if (!select || !container) return;

    const filial = select.value;
    if (!filial) {
        container.innerText = 'Selecione uma filial para ver quantos leads seriam apagados.';
        return;
    }

    container.innerText = 'Contando leads...';
    const { count, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('*', { count: 'exact', head: true })
        .eq('filial', filial);

    if (error) {
        container.innerText = 'Erro ao contar leads: ' + error.message;
        return;
    }

    container.innerHTML = `Isso vai apagar <strong>${(count || 0).toLocaleString('pt-BR')}</strong> lead(s) da filial <strong>${escapeHTML(filial)}</strong>. Essa ação não pode ser desfeita.`;
    verificarTextoConfirmacaoExclusao();
}

function verificarTextoConfirmacaoExclusao() {
    const select = document.getElementById('importFilialSelect');
    const input = document.getElementById('importDangerConfirmInput');
    const botao = document.getElementById('btnExcluirLeadsFilial');
    if (!select || !input || !botao) return;
    botao.disabled = !select.value || input.value.trim() !== select.value.trim();
}

async function excluirLeadsDaFilial() {
    const select = document.getElementById('importFilialSelect');
    const input = document.getElementById('importDangerConfirmInput');
    if (!select || !input) return;

    const filial = select.value;
    if (!filial || input.value.trim() !== filial.trim()) return;

    if (!confirm(`Tem certeza? Isso vai apagar PERMANENTEMENTE todos os leads da filial "${filial}". Essa ação não pode ser desfeita.`)) return;

    const botao = document.getElementById('btnExcluirLeadsFilial');
    if (botao) {
        botao.disabled = true;
        botao.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Apagando...';
    }

    // Contagem ANTES de apagar — só pra registrar no log de atividade
    // quantos leads foram perdidos nesta ação (a ação mais destrutiva do
    // app, por isso o registro mais importante de todos).
    const { count: totalAntes } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador', { count: 'exact', head: true })
        .eq('filial', filial);

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .delete()
        .eq('filial', filial);

    if (botao) botao.innerHTML = '<i class="fa-solid fa-trash-can"></i> Apagar todos os leads desta filial';

    if (error) {
        avisar('Erro ao apagar leads: ' + error.message);
        verificarTextoConfirmacaoExclusao();
        return;
    }

    registrarLogAtividade('excluir_leads_filial', { filial, detalhes: { quantidade: totalAntes ?? null } });

    input.value = '';
    if (botao) botao.disabled = true;
    await atualizarContagemExclusao();

    if (filial === filialAtual) {
        carregarLeads(filialAtual, true);
    }
    avisar(`Leads da filial "${filial}" apagados com sucesso.`);
}

// ==========================================
// ABA: VISÃO GERAL (DASHBOARD)
// ==========================================
// Observação: os KPIs abaixo são calculados em cima dos leads já
// carregados no navegador (respeitando a paginação de 500 em 500).
// Não são uma contagem exata de todo o histórico no banco — servem
// como leitura rápida do que está em tela agora.
let ultimaCargaPaineisDashboard = 0;
function atualizarDashboard({ completo = true } = {}) {
    const kpiEl = document.getElementById('kpiLeadsMinerados');
    if (!kpiEl) return; // aba ainda não está no DOM (não deveria acontecer, mas por segurança)

    const validKeys = getColumnKeys();
    if (validKeys.length === 0) return;
    const primeiraColuna = validKeys[0];

    const colunaDoLead = (lead) => validKeys.includes(lead.funil_agencia) ? lead.funil_agencia : primeiraColuna;

    // "Frio" = ainda não foi trabalhado. A primeira coluna do funil conta,
    // e "Sem Whatsapp" também — coluna LEGADA (o importador não cria mais
    // essa coluna pra leads sem telefone, ver COLUNA_SEM_WHATSAPP; hoje
    // esses leads vão pra aba "Leads a Tratar"), mantida aqui só pra quem
    // já tinha leads presos lá de antes dessa mudança não inflar "Taxa de
    // Resposta"/"Resgates" como se tivessem sido trabalhados.
    const colunasFrias = new Set([primeiraColuna, COLUNA_SEM_WHATSAPP].filter(k => validKeys.includes(k)));
    const ehColunaFria = (lead) => colunasFrias.has(colunaDoLead(lead));

    // Aluno ativo fica fora da base de trabalho (2026-10-29): só divulgação e aniversário.
    const leadsTrabalho = leadsAtuais.filter(l => !ehLeadAtivo(l));
    const total = leadsTrabalho.length;
    const emColunaFria = leadsTrabalho.filter(ehColunaFria).length;
    const foraDeColunasFrias = total - emColunaFria;
    const taxaResposta = total > 0 ? Math.round((foraDeColunasFrias / total) * 1000) / 10 : 0;

    const matriculadosKey = validKeys.find(k => k.toLowerCase().includes('matriculad')) || validKeys[validKeys.length - 1];
    const novasMatriculas = leadsAtuais.filter(l => colunaDoLead(l) === matriculadosKey).length;

    // "Resgate": prioriza a tag "Recuperado" (confirmado pela importação:
    // estava Inativo numa planilha anterior e voltou como Ativo — rematrícula
    // de verdade, não só "saiu da coluna fria"). Leads que nunca passaram por
    // essa reimportação (ou cuja tag ainda não foi gerada) caem no critério
    // antigo como fallback: Inativo que já saiu de uma coluna fria — mais
    // fraco (só indica "foi trabalhado", não confirma rematrícula), mas evita
    // zerar o KPI pra quem importou antes dessa tag existir.
    const resgates = leadsAtuais.filter(l => {
        const tags = parseTags(l.tags).map(t => t.trim());
        if (tags.includes('Recuperado')) return true;
        const ehInativo = tags.includes('Inativo') || tags.includes('Ex-Aluno (Inativo)');
        return ehInativo && !ehColunaFria(l);
    }).length;

    setTextoElemento('kpiLeadsMinerados', total.toLocaleString('pt-BR'));
    setTextoElemento('kpiTaxaResposta', `${taxaResposta}%`);
    setTextoElemento('kpiNovasMatriculas', novasMatriculas.toLocaleString('pt-BR'));
    setTextoElemento('kpiResgates', resgates.toLocaleString('pt-BR'));

    renderizarResumoInteresseProximoPasso();
    renderizarFeedAtividades();
    // Painéis com consulta ao banco: na carga completa sempre; nas
    // atualizações automáticas, no máximo a cada 5 minutos.
    if (completo || Date.now() - ultimaCargaPaineisDashboard > 5 * 60 * 1000) {
        ultimaCargaPaineisDashboard = Date.now();
        atualizarLembretesPendentes();
        atualizarAniversariantes();
        atualizarFollowupEventos();
    }
}

// O painel resume apenas declarações explícitas registradas no CRM. Sem
// declaração, o estado permanece "a confirmar"; tags, inscrição ou
// contagem de eventos não são convertidas em interesse.
function renderizarResumoInteresseProximoPasso() {
    const container = document.getElementById('interesseProximoPassoResumo');
    if (!container) return;
    const fallback = 'Avaliação por evidências no painel de aberturas.';
    const api = globalThis.PropensaoCRM;
    if (!api || typeof api.avaliarLead !== 'function' || typeof api.resumo !== 'function') {
        container.textContent = fallback;
        return;
    }
    try {
        const avaliacoes = leadsAtuais.map(lead => api.avaliarLead({ lead, abertura: {} }));
        const resumo = api.resumo(avaliacoes);
        const interesse = resumo.interesse || {};
        const adequacao = resumo.adequacaoTurma || {};
        container.innerHTML = `
            <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(145px,1fr)); gap:8px;">
                <div class="lead-forte-resumo-item"><div class="lead-forte-resumo-valor">${Number(interesse.interessado || 0).toLocaleString('pt-BR')}</div><div class="lead-forte-resumo-label">Interesse declarado</div></div>
                <div class="lead-forte-resumo-item"><div class="lead-forte-resumo-valor">${Number(interesse.sem_interesse || 0).toLocaleString('pt-BR')}</div><div class="lead-forte-resumo-label">Sem interesse agora</div></div>
                <div class="lead-forte-resumo-item"><div class="lead-forte-resumo-valor">${Number(interesse.a_confirmar || 0).toLocaleString('pt-BR')}</div><div class="lead-forte-resumo-label">Interesse a confirmar</div></div>
                <div class="lead-forte-resumo-item"><div class="lead-forte-resumo-valor">${Number(adequacao.a_confirmar || 0).toLocaleString('pt-BR')}</div><div class="lead-forte-resumo-label">Horário a confirmar</div></div>
            </div>
            <p style="font-size:11px; color:var(--text-muted); margin:8px 0 0;">Resumo dos ${Number(resumo.total || 0).toLocaleString('pt-BR')} leads carregados. Inscrições e registros de eventos não comprovam presença ou interesse.</p>
        `;
    } catch (erro) {
        console.warn('Não foi possível resumir as evidências de interesse:', erro);
        container.textContent = fallback;
    }
}

// Clicar no KPI "Novas Matrículas" leva direto pra coluna de Matriculados
// no Kanban (só navegação/scroll, sem filtro — a métrica já soma quem está
// nessa coluna hoje). Se a coluna estiver guardada na gaveta, restaura antes.
function irParaColunaMatriculados() {
    const validKeys = getColumnKeys();
    const matriculadosKey = validKeys.find(k => k.toLowerCase().includes('matriculad'));
    if (!matriculadosKey) return;

    switchModule('tab-crm', 'Prospecção Ativa', 'CRM Modularizado VS Code');
    limparFiltros();
    if (colunasRecolhidas.has(matriculadosKey)) restaurarColuna(matriculadosKey);

    requestAnimationFrame(() => {
        const el = document.getElementById(`kanban-col-wrap-${matriculadosKey}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    });
}

// Clicar no KPI "Resgates Efetivados" leva pro CRM já filtrado pela tag
// "Recuperado" — é o critério principal do próprio KPI.
function filtrarPorRecuperados() {
    switchModule('tab-crm', 'Prospecção Ativa', 'CRM Modularizado VS Code');
    limparFiltros();
    quickFilterTag('Recuperado');
}

// Diferente dos KPIs acima (proxy, calculados só em cima do que já está no
// navegador), lembretes vão direto no banco — um follow-up atrasado
// precisa aparecer mesmo que o lead não esteja entre os já carregados.
async function atualizarLembretesPendentes() {
    const feed = document.getElementById('lembretesFeed');
    if (!feed || !filialAtual) return;

    const hojeISO = hojeISOBrasilia();
    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador, pessoaNome, lembrete_em, lembrete_nota')
        .eq('filial', filialAtual)
        .lte('lembrete_em', hojeISO)
        .order('lembrete_em', { ascending: true })
        .limit(20);

    if (error) {
        feed.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Lembretes indisponíveis (rode migracao_lembrete_lead.sql).</div>';
        return;
    }

    if (!data || data.length === 0) {
        feed.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum lembrete pendente hoje.</div>';
        return;
    }

    feed.innerHTML = data.map(l => {
        const atrasado = l.lembrete_em < hojeISO;
        return `
            <div class="activity-item" style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${l.pessoaIdentificador}')">
                <div class="activity-dot" style="background:${atrasado ? '#dc2626' : '#f59e0b'};"></div>
                <div>
                    <div><strong>${escapeHTML(l.pessoaNome || 'Lead sem nome')}</strong>${l.lembrete_nota ? ' — ' + escapeHTML(l.lembrete_nota) : ''}</div>
                    <div class="activity-time">${atrasado ? 'Atrasado desde' : 'Hoje'}: ${escapeHTML(l.lembrete_em)}</div>
                </div>
            </div>`;
    }).join('');
}

// Aniversariantes do Mês — busca direta no banco (não é proxy sobre
// leadsAtuais, já que aniversário importa pra filial inteira, não só o
// que já foi paginado). data_nascimento é preenchida manualmente na
// gaveta (bloco "Contato") — nenhuma das 3 planilhas traz esse dado hoje.
// Aniversariante de HOJE ganha o mesmo destaque festivo do feed de
// atividades (Matriculado/Recuperado — ver renderizarFeedAtividades()).
async function atualizarAniversariantes() {
    const container = document.getElementById('aniversariantesFeed');
    if (!container || !filialAtual) return;

    const hoje = new Date();
    const mesAtual = hoje.getMonth() + 1;
    const diaAtual = hoje.getDate();

    // RPC, não `.select()` direto — bug real achado em produção: com a
    // base passando de ~3000 leads com data_nascimento preenchida, um
    // `.select()` sem filtro de mês no servidor arrisca truncar no
    // limite PADRÃO de 1000 linhas do PostgREST em filiais grandes,
    // perdendo aniversariante sem erro nenhum. `aniversariantes_por_mes()`
    // (migracao_rpc_aniversariantes.sql) filtra mês + filial direto no banco.
    const { data, error } = await window.supabaseClient.rpc('aniversariantes_por_mes', { p_mes: mesAtual, p_filial: filialAtual });

    if (error) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Aniversariantes indisponíveis (rode migracao_rpc_aniversariantes.sql).</div>';
        return;
    }

    const doMes = (data || [])
        .map(l => {
            const [, mes, dia] = l.data_nascimento.split('-').map(Number);
            return { ...l, mes, dia };
        })
        // Aniversariante de HOJE sempre no topo (é o que precisa de ação
        // AGORA), o resto do mês segue em ordem cronológica normal.
        .sort((a, b) => {
            const aHoje = a.dia === diaAtual, bHoje = b.dia === diaAtual;
            if (aHoje !== bHoje) return aHoje ? -1 : 1;
            return a.dia - b.dia;
        });

    if (doMes.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum aniversariante com data cadastrada este mês.</div>';
        return;
    }

    // Indicador de status de contato (pedido do usuário, 2026-09-28) — ver
    // obterStatusWhatsAppRecente()/htmlBadgeStatusWpp() em js/whatsapp.js.
    const statusPorLeadAniversario = typeof obterStatusWhatsAppRecente === 'function'
        ? await obterStatusWhatsAppRecente(doMes.map(l => l.pessoaIdentificador))
        : new Map();

    container.innerHTML = doMes.map(l => {
        const ehHoje = l.dia === diaAtual;
        // Botão "Enviar" só pra quem faz aniversário HOJE (pedido do
        // usuário, 2026-09-28) — manda o template direto da lista, sem
        // precisar abrir a gaveta primeiro. `enviarAniversarioRapido()`
        // mora em js/whatsapp.js (carregado antes deste arquivo).
        const botaoEnviar = ehHoje && typeof enviarAniversarioRapido === 'function'
            ? `<button class="btn-toggle" style="flex-shrink:0; font-size:11px; padding:4px 8px;" onclick="event.stopPropagation(); enviarAniversarioRapido('${l.pessoaIdentificador}', ${argJs(nomeParaChamar(l))}, '${filialAtual.replace(/'/g, "\\'")}', this)" title="Manda o template de Feliz Aniversário agora, sem abrir a ficha"><i class="fa-brands fa-whatsapp"></i> Enviar</button>`
            : '';
        const badgeStatus = typeof htmlBadgeStatusWpp === 'function' ? htmlBadgeStatusWpp(statusPorLeadAniversario.get(String(l.pessoaIdentificador))) : '';
        return `
            <div class="activity-item ${ehHoje ? 'activity-item-festiva' : ''}" style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${l.pessoaIdentificador}')">
                <div class="activity-dot ${ehHoje ? 'activity-dot-festiva' : ''}"></div>
                <div style="flex:1; min-width:0;">
                    <div><strong>${escapeHTML(l.pessoaNome || 'Lead sem nome')}</strong>${ehHoje ? ' 🎂 <strong>hoje!</strong>' : ''} ${badgeStatus}</div>
                    <div class="activity-time">${String(l.dia).padStart(2, '0')}/${String(l.mes).padStart(2, '0')}</div>
                </div>
                ${botaoEnviar}
            </div>`;
    }).join('');
}

// Follow-up de Eventos: quem está vinculado (evento_leads — "se inscreveu",
// ou o time confirmou por WhatsApp/telefone e marcou no modal de
// Participantes) a um evento AINDA NÃO PASSADO da filial atual. Direto no
// banco (não proxy sobre leadsAtuais), mesmo motivo de
// atualizarLembretesPendentes()/atualizarAniversariantes() — um evento
// chegando precisa aparecer mesmo que o lead ainda não tenha sido paginado
// pro navegador. "Recusado" fica de fora (não precisa de follow-up);
// "Confirmado" aparece antes de "Pendente" (é quem mais precisa de um
// lembrete de presença perto da data). Mesma noção de "evento ainda vale"
// de dataEfetivaLimite() (js/eventos.js) — data OU data_limite_inscricao
// (o que for mais tarde) ainda não passou.
async function atualizarFollowupEventos() {
    const container = document.getElementById('followupEventosFeed');
    if (!container || !filialAtual) return;

    const hojeISO = hojeISOBrasilia();

    const { data: eventosFuturos, error: erroEventos } = await window.supabaseClient
        .from('eventos')
        .select('id, nome, data, data_limite_inscricao')
        .eq('filial', filialAtual)
        .eq('ativo', true)
        .or(`data.gte.${hojeISO},data_limite_inscricao.gte.${hojeISO}`);

    if (erroEventos) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Follow-up de eventos indisponível (rode migracao_evento_leads.sql).</div>';
        return;
    }
    if (!eventosFuturos || eventosFuturos.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum evento futuro cadastrado.</div>';
        return;
    }

    const mapaEventos = new Map(eventosFuturos.map(e => [e.id, e]));

    const { data: inscritos, error: erroInscritos } = await window.supabaseClient
        .from('evento_leads')
        .select('evento_id, pessoaIdentificador, resposta_convite')
        .in('evento_id', eventosFuturos.map(e => e.id))
        .neq('resposta_convite', 'recusado');

    if (erroInscritos || !inscritos || inscritos.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Ninguém inscrito nos próximos eventos ainda.</div>';
        return;
    }

    const idsPessoas = [...new Set(inscritos.map(i => i.pessoaIdentificador))];
    const { data: leadsInfo } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador, pessoaNome')
        .in('pessoaIdentificador', idsPessoas);
    const mapaNomes = new Map((leadsInfo || []).map(l => [l.pessoaIdentificador, l.pessoaNome]));

    const linhas = inscritos
        .map(i => ({ ...i, evento: mapaEventos.get(i.evento_id), nome: mapaNomes.get(i.pessoaIdentificador) }))
        .filter(l => l.evento)
        .sort((a, b) => {
            if (a.resposta_convite !== b.resposta_convite) return a.resposta_convite === 'confirmado' ? -1 : 1;
            return (a.evento.data || '').localeCompare(b.evento.data || '');
        })
        .slice(0, 20);

    if (linhas.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Ninguém inscrito nos próximos eventos ainda.</div>';
        return;
    }

    container.innerHTML = linhas.map(l => {
        const classeResposta = (typeof CLASSES_RESPOSTA_CONVITE !== 'undefined' && CLASSES_RESPOSTA_CONVITE[l.resposta_convite]) || '';
        const rotuloResposta = (typeof ROTULOS_RESPOSTA_CONVITE !== 'undefined' && ROTULOS_RESPOSTA_CONVITE[l.resposta_convite]) || l.resposta_convite;
        const dataFmt = (typeof formatarDataEvento === 'function') ? formatarDataEvento(l.evento.data) : l.evento.data;
        return `
            <div class="activity-item" style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${l.pessoaIdentificador}')">
                <div class="activity-dot" style="background:${l.resposta_convite === 'confirmado' ? '#16a34a' : '#f59e0b'};"></div>
                <div>
                    <div><strong>${escapeHTML(l.nome || 'Lead sem nome')}</strong> <span class="tag ${classeResposta}" style="font-size:10px;">${escapeHTML(rotuloResposta)}</span></div>
                    <div class="activity-time">${escapeHTML(l.evento.nome)} — ${escapeHTML(dataFmt)}</div>
                </div>
            </div>`;
    }).join('');
}

function setTextoElemento(id, texto) {
    const el = document.getElementById(id);
    if (el) el.innerText = texto;
}

// Observação: ainda não existe uma tabela de log de atividades no
// Supabase, então este feed é montado a partir do estado atual dos
// leads mais recentes carregados — não é um histórico persistido.
// Se no futuro vocês criarem uma tabela "atividades", é só trocar
// esta função para consultá-la diretamente.
function renderizarFeedAtividades() {
    const feed = document.getElementById('activityFeed');
    if (!feed) return;

    const validKeys = getColumnKeys();
    const primeiraColuna = validKeys[0];
    const amostra = [...leadsAtuais].slice(-8).reverse();

    if (amostra.length === 0) {
        feed.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhuma atividade para exibir ainda.</div>';
        return;
    }

    feed.innerHTML = amostra.map(lead => {
        const chaveColuna = validKeys.includes(lead.funil_agencia) ? lead.funil_agencia : primeiraColuna;
        const coluna = columnsConfig.find(c => c.key === chaveColuna);

        // Destaque festivo pra dois marcos que merecem comemorar: virou
        // Matriculado (coluna) ou ganhou a tag "Recuperado" (rematrícula
        // confirmada — ver ehTagDeSistema()/importador.js).
        const ehMatriculado = chaveColuna.toLowerCase().includes('matriculad');
        const ehRecuperado = parseTags(lead.tags).map(t => t.trim()).includes('Recuperado');
        const festiva = ehMatriculado || ehRecuperado;
        const iconeFestivo = ehMatriculado ? 'fa-graduation-cap' : 'fa-medal';

        const textoAtividade = ehMatriculado
            ? `está <strong>Matriculado(a)!</strong>`
            : ehRecuperado
                ? `foi <strong>Recuperado(a)!</strong>`
                : `está em <strong>${escapeHTML(coluna ? coluna.label : '—')}</strong>`;

        return `
            <div class="activity-item ${festiva ? 'activity-item-festiva' : ''}">
                <div class="activity-dot ${festiva ? 'activity-dot-festiva' : ''}" ${festiva ? '' : `style="background:${coluna ? coluna.color : '#94a3b8'};"`}>${festiva ? `<i class="fa-solid ${iconeFestivo}"></i>` : ''}</div>
                <div>
                    <div><strong>${escapeHTML(lead.pessoaNome || 'Lead sem nome')}</strong> ${textoAtividade}${festiva ? ' <span class="activity-festiva-emoji">🎉</span>' : ''}</div>
                    <div class="activity-time">Matrícula/ID ${escapeHTML(String(lead.pessoaIdentificador))}</div>
                </div>
            </div>`;
    }).join('');
}

// ==========================================
// ABA: WHATSAPP UNIFICADO
// ==========================================
// A lógica real da aba WhatsApp (lista de contatos, chat, envio/recebimento
// via Meta Cloud API) mora em js/whatsapp.js — ver renderizarContatosWpp,
// filtrarContatosWpp e abrirChatWpp lá, que substituem as funções mockadas
// que existiam aqui antes.
// ==========================================

// ==========================================
// ABA: RELATÓRIOS (FUNIL DE CONVERSÃO)
// ==========================================
// Calcula a largura (%) de cada etapa de um funil visual — SEMPRE
// decrescente (nunca duas etapas seguidas com a mesma largura), mesmo
// quando os valores reais são iguais ou zero. Sem isso, etapas vazias
// batiam todas no mesmo piso mínimo e ficavam com a MESMA largura —
// visualmente parecia uma pilha de retângulos iguais ("simétrico"), não
// um funil afunilando de verdade. `quedaMinima` garante um degrau visual
// sempre, mesmo sem diferença real nos dados; quando a queda real é maior
// que isso, o valor real prevalece (funil não fica "mais gordo" do que a
// proporção verdadeira).
function calcularLargurasFunil(valores, { minimo = 26, quedaMinima = 14 } = {}) {
    const maior = Math.max(1, ...valores);
    let tetoAnterior = 100;
    return valores.map((v, i) => {
        const pctDado = Math.round((v / maior) * 100);
        const teto = i === 0 ? 100 : Math.max(minimo, tetoAnterior - quedaMinima);
        const largura = i === 0 ? 100 : Math.min(Math.max(pctDado, minimo), teto);
        tetoAnterior = largura;
        return largura;
    });
}

function atualizarRelatorios({ completo = true } = {}) {
    if (typeof iniciarFunilInteracoes === 'function') iniciarFunilInteracoes();
    const container = document.getElementById('funnelChart');
    if (!container) return;

    const validKeys = getColumnKeys();
    if (validKeys.length === 0) return;
    const primeiraColuna = validKeys[0];
    const colunaDoLead = (lead) => validKeys.includes(lead.funil_agencia) ? lead.funil_agencia : primeiraColuna;
    const leadsTrabalho = leadsAtuais.filter(l => !ehLeadAtivo(l)); // aluno ativo fora do funil
    const contarColuna = (key) => leadsTrabalho.filter(l => colunaDoLead(l) === key).length;

    const matriculadosKey = validKeys.find(k => k.toLowerCase().includes('matriculad')) || validKeys[validKeys.length - 1];
    const rsvpKey = validKeys.find(k => /rsvp|vaipalestra/i.test(k));

    // "Sem Whatsapp" também conta como frio (mesmo critério do Dashboard,
    // ver atualizarDashboard()) — senão quem só está lá por falta de
    // telefone aparecia como "engajamento" sem ninguém ter feito nada.
    const colunasFrias = new Set([primeiraColuna, COLUNA_SEM_WHATSAPP].filter(k => validKeys.includes(k)));
    const emColunaFria = (lead) => colunasFrias.has(colunaDoLead(lead));

    const total = leadsAtuais.length;
    const baseCarregada = total;
    const engajamento = total - leadsAtuais.filter(emColunaFria).length;
    const rsvpConfirmado = rsvpKey ? (contarColuna(rsvpKey) + contarColuna(matriculadosKey)) : contarColuna(matriculadosKey);
    const showUpMatricula = contarColuna(matriculadosKey);

    const etapas = [
        { label: 'Base Carregada', desc: 'Todos os leads da filial atual', valor: baseCarregada },
        { label: 'Engajamento', desc: 'Já saíram da coluna fria do funil', valor: engajamento },
        { label: 'RSVP Confirmado', desc: 'Confirmaram presença ou já matricularam', valor: rsvpConfirmado },
        { label: 'Show-up e Matrícula', desc: 'Efetivamente matricularam', valor: showUpMatricula }
    ];

    // Visual em cards empilhados (largura proporcional ao valor real de
    // cada etapa, cor por posição — cinza/dourado/azul/verde, igual o
    // protótipo aprovado) em vez da barra fina antiga. Só esta função usa
    // essas classes (funil-etapa-*) — os outros funis do app (Motivos de
    // Perda) continuam com .funnel-bar-wrapper/.funnel-bar,
    // sem qualquer mudança.
    const PALETA_ETAPAS = [
        { borda: '#cbd5e1', fundo: '#f1f5f9', cor: 'var(--text-dark)' },
        { borda: 'var(--na-gold)', fundo: '#fdfaf5', cor: 'var(--text-dark)' },
        { borda: '#3b82f6', fundo: '#eff6ff', cor: 'var(--text-dark)' },
        { borda: 'var(--na-green)', fundo: '#f0fdf4', cor: 'var(--na-green-dark)' },
    ];
    const larguras = calcularLargurasFunil(etapas.map(e => e.valor));

    container.innerHTML = `<div class="funil-visual">` + etapas.map((e, i) => {
        const pct = larguras[i];
        const paleta = PALETA_ETAPAS[i % PALETA_ETAPAS.length];
        const ehUltima = i === etapas.length - 1;
        const anterior = i > 0 ? etapas[i - 1].valor : null;
        const taxaConversao = ehUltima && anterior ? Math.round((e.valor / anterior) * 100) : null;

        const seta = i > 0 ? `<div class="funil-etapa-seta"><i class="fa-solid fa-arrow-down"></i></div>` : '';
        return `
            ${seta}
            <div class="funil-etapa-card" style="width:${pct}%; border-left-color:${paleta.borda}; background:${paleta.fundo};">
                <div>
                    <div class="funil-etapa-titulo" style="color:${paleta.cor};">${i + 1}. ${escapeHTML(e.label)}</div>
                    <div class="funil-etapa-desc">${escapeHTML(e.desc)}</div>
                </div>
                <div class="funil-etapa-valor-bloco">
                    <div class="funil-etapa-valor" style="color:${paleta.cor};">${e.valor.toLocaleString('pt-BR')}</div>
                    ${taxaConversao !== null ? `<div class="funil-etapa-badge">${taxaConversao}% de Show-up</div>` : ''}
                </div>
            </div>
        `;
    }).join('') + `</div>`;

    renderizarRelatorioTemasEvento();
    renderizarRelatorioMotivosPerda();
    if (!completo) return; // abaixo: relatórios que consultam o banco
    relatoriosBancoCarregados.clear();
    carregarRelatoriosVisiveis();
}

// Relatórios que consultam o banco, pelo id do bloco na tela. Só roda o que
// está no assunto aberto (os outros ficam com "hidden", ver
// js/organizacao-interface.js); o resto carrega quando o assunto é aberto.
// Abrir a aba de novo (atualizarRelatorios) recarrega tudo que estiver à vista.
const CARREGADORES_RELATORIOS_BANCO = [
    ['relatorioMatriculasPorMes', () => renderizarRelatorioMatriculasPorMes()],
    ['relatorioCobrancaMensal', () => typeof renderizarCobrancaMensal === 'function' && renderizarCobrancaMensal()],
    ['relatorioCiclosTurma', () => typeof renderizarCiclosTurma === 'function' && renderizarCiclosTurma()],
    ['relatorioConciliacaoMercurio', () => typeof renderizarConciliacaoMercurio === 'function' && renderizarConciliacaoMercurio()],
    ['relatorioCobrancasCora', () => typeof renderizarCobrancasCora === 'function' && renderizarCobrancasCora()],
    ['relatorioComissaoSdrTodasFiliais', () => renderizarComissaoSdrTodasFiliais()],
    ['relatorioAcertosComissao', () => typeof renderizarAcertosComissao === 'function' && renderizarAcertosComissao()],
    ['relatorioAnualMatriculas', () => typeof carregarRelatorioAnualMatriculas === 'function' && carregarRelatorioAnualMatriculas()],
    ['relatorioCanalOrigemMercurio', () => typeof renderizarCanalOrigemMercurio === 'function' && renderizarCanalOrigemMercurio()],
    ['relatorioComparacaoFiliais', () => renderizarRelatorioComparacaoFiliais()],
    ['relatorioSlaWhatsApp', () => typeof carregarRelatoriosWhatsApp === 'function' && carregarRelatoriosWhatsApp()],
    ['resumoTrabalhoContainer', () => typeof carregarResumoTrabalho === 'function' && carregarResumoTrabalho()],
    ['relatorioPlanejamentoMensagens', () => typeof renderizarPlanejamentoMensagens === 'function' && renderizarPlanejamentoMensagens()],
];
const relatoriosBancoCarregados = new Set();

function carregarRelatoriosVisiveis() {
    for (const [id, carregar] of CARREGADORES_RELATORIOS_BANCO) {
        if (relatoriosBancoCarregados.has(id)) continue;
        const bloco = document.getElementById(id);
        if (bloco && bloco.closest('[hidden]')) continue; // assunto fechado: carrega ao abrir
        relatoriosBancoCarregados.add(id);
        try { carregar(); } catch (e) { console.error('Relatório ' + id + ':', e); }
    }
}

// Proxy sobre leadsAtuais, mesmo espírito dos outros relatórios acima —
// conta quantos leads foram perdidos por motivo (registrarMotivoPerda(),
// js/app.js), agrupando pelo motivo-base (ignora a observação livre depois
// do " — ", pra não fragmentar o agrupamento). Alimenta a decisão de onde
// investir (ex: muita perda por "Horário" -> abrir turma em outro horário).
function renderizarRelatorioMotivosPerda() {
    const container = document.getElementById('relatorioMotivosPerda');
    if (!container) return;

    const porMotivo = new Map();
    leadsAtuais.forEach(lead => {
        if (!lead.motivo_perda) return;
        const motivoBase = String(lead.motivo_perda).split(' — ')[0].trim();
        porMotivo.set(motivoBase, (porMotivo.get(motivoBase) || 0) + 1);
    });

    if (porMotivo.size === 0) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhum lead marcado como perdido ainda nesta filial.</p>';
        return;
    }

    const linhas = Array.from(porMotivo.entries()).sort((a, b) => b[1] - a[1]);
    const total = linhas.reduce((soma, [, v]) => soma + v, 0);
    const maiorValor = Math.max(1, ...linhas.map(([, v]) => v));

    container.innerHTML = `
        <p style="font-size:12px; color:var(--text-muted); margin-bottom:10px;">${total.toLocaleString('pt-BR')} lead(s) perdido(s) ao todo (dos já carregados nesta filial).</p>
        ${linhas.map(([motivo, valor]) => {
            const pct = Math.max(4, Math.round((valor / maiorValor) * 100));
            return `
                <div class="funnel-stage">
                    <div class="funnel-label">${escapeHTML(motivo)}</div>
                    <div class="funnel-bar-wrapper">
                        <div class="funnel-bar" style="width:${pct}%; background: linear-gradient(90deg, #dc2626, #f87171);">${pct}%</div>
                    </div>
                    <div class="funnel-count">${valor.toLocaleString('pt-BR')}</div>
                </div>
            `;
        }).join('')}
    `;
}

// Resume referências a temas de eventos no histórico carregado e quantas
// pessoas desse grupo têm matrícula registrada. A referência histórica não
// demonstra inscrição, presença ou interesse atual.
function renderizarRelatorioTemasEvento() {
    const container = document.getElementById('relatorioTemasEvento');
    if (!container) return;

    const porTema = new Map(); // tema -> {total, matriculados}
    leadsAtuais.forEach(lead => {
        const hist = Array.isArray(lead.historico_eventos) ? lead.historico_eventos : [];
        const temas = new Set(hist.map(h => h.tema).filter(Boolean));
        if (temas.size === 0) return;
        const matriculado = !!lead.data_matricula;
        temas.forEach(tema => {
            if (!porTema.has(tema)) porTema.set(tema, { total: 0, matriculados: 0 });
            const r = porTema.get(tema);
            r.total++;
            if (matriculado) r.matriculados++;
        });
    });

    if (porTema.size === 0) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhum tema de evento classificado ainda nos leads carregados (a classificação por IA roda na importação de planilhas — ver seção "Classificação de temas de evento por IA" no CLAUDE.md).</p>';
        return;
    }

    const linhas = Array.from(porTema.entries())
        .map(([tema, r]) => ({ tema, ...r, taxa: r.total > 0 ? Math.round((r.matriculados / r.total) * 100) : 0 }))
        .sort((a, b) => b.total - a.total);

    container.innerHTML = `
        <table class="tabela-relatorio">
            <thead><tr><th>Tema</th><th>Pessoas com referência</th><th>Matrículas registradas</th><th>Percentual do grupo</th></tr></thead>
            <tbody>${linhas.map(l => `
                <tr>
                    <td>${escapeHTML(l.tema)}</td>
                    <td>${l.total.toLocaleString('pt-BR')}</td>
                    <td>${l.matriculados.toLocaleString('pt-BR')}</td>
                    <td><strong>${l.taxa}%</strong></td>
                </tr>
            `).join('')}</tbody>
        </table>
    `;
}

// Diferente do relatório acima, este busca direto no banco (paginado,
// com ORDER BY estável) — a exatidão importa mais que a velocidade aqui,
// já que é uma métrica de negócio (não um KPI-proxy do dia a dia).
let mesSelecionadoMatriculas = null; // "AAAA-MM" — persiste a escolha do usuário entre re-renders da mesma sessão
let mesSelecionadoComissaoSdr = null; // mesmo padrão, mas pro relatório cross-filial de comissão
let ultimoResultadoComissaoSdr = null; // guarda o último cálculo renderizado, pra exportarComissaoSdrCSV() não precisar reconsultar o banco

// Pedido do usuário (2026-10-08): pra efeito de REMUNERAÇÃO/comissão,
// nem toda data_matricula preenchida conta como "matrícula" — só os
// níveis PP (1º mês)/N1 (entrada)/CA (Círculo de Amigos) — NUNCA Janos
// (JN, adolescentes) nem Merlin/TA (Távola/Correntinha, infantil), que
// têm outro modelo comercial. "Membro" (N2-N7) só conta quando for
// confirmadamente um REINGRESSO (tag "Recuperado", aplicada pelo scraper
// quando confirma a reativação na tela HISTÓRICO do Mercúrio) — ninguém
// começa fresco nesse nível (ver "BUG GRAVÍSSIMO... data_matricula" no
// CLAUDE.md). Usado em TODOS os relatórios de matrícula/comissão, pra
// nunca divergir entre eles.
function contaComoMatriculaRemuneravel(tagsLead) {
    const tags = (tagsLead || []).map(t => String(t).trim());
    if (tags.includes('PP') || tags.includes('N1') || tags.includes('CA')) return true;
    if (tags.includes('Membro') && tags.includes('Recuperado')) return true;
    return false;
}

async function renderizarRelatorioMatriculasPorMes() {
    const container = document.getElementById('relatorioMatriculasPorMes');
    if (!container || !filialAtual) return;
    container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);"><i class="fa-solid fa-circle-notch fa-spin"></i> Carregando...</p>';

    let todos = [];
    let pagina = 0;
    while (true) {
        const { data, error } = await window.supabaseClient
            .from(NOME_TABELA)
            .select('data_matricula, tags')
            .eq('filial', filialAtual)
            .not('data_matricula', 'is', null)
            .order('data_matricula', { ascending: true })
            .range(pagina * 1000, pagina * 1000 + 999);
        if (error) { container.innerHTML = `<p style="font-size:12px; color:#dc2626;">Erro: ${escapeHTML(error.message)}</p>`; return; }
        todos = todos.concat(data || []);
        if (!data || data.length < 1000) break;
        pagina++;
    }

    // Só conta quem bate o critério de remuneração (ver contaComoMatriculaRemuneravel()
    // acima) — nunca a quantidade bruta de data_matricula preenchida.
    todos = todos.filter(l => contaComoMatriculaRemuneravel(parseTags(l.tags)));

    if (todos.length === 0) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhuma matrícula REMUNERÁVEL registrada ainda nesta filial (PP/N1/CA, ou Membro reingressado) — ver critério em contaComoMatriculaRemuneravel().</p>';
        return;
    }

    const porMes = new Map();
    todos.forEach(l => {
        const mes = String(l.data_matricula).slice(0, 7); // "AAAA-MM"
        porMes.set(mes, (porMes.get(mes) || 0) + 1);
    });

    const NOMES_MES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const mesesOrdenados = Array.from(porMes.keys()).sort();
    const rotuloMes = (mes) => { const [ano, mesNum] = mes.split('-'); return `${NOMES_MES[Number(mesNum) - 1]}/${ano}`; };

    // Mês selecionado no <select> abaixo — padrão é o mais recente com
    // matrícula registrada. Guardado numa variável de módulo pra
    // sobreviver a re-renders (troca de filial reseta sozinho, já que aí
    // os meses disponíveis mudam).
    if (!mesSelecionadoMatriculas || !mesesOrdenados.includes(mesSelecionadoMatriculas)) {
        mesSelecionadoMatriculas = mesesOrdenados[mesesOrdenados.length - 1];
    }
    const qtdSelecionado = porMes.get(mesSelecionadoMatriculas) || 0;

    // Receita/comissão — só calcula se a filial tiver o valor de
    // mensalidade configurado (migracao_filial_valor_mensalidade.sql,
    // "Gerenciar Filiais"). Receita aqui é só a contribuição do 1º mês de
    // cada matrícula NOVA do mês selecionado (não a mensalidade recorrente
    // de toda a base já matriculada) — é a mesma base usada pra calcular a
    // comissão do SDR (30% sobre a contribuição do 1º mês).
    const filialInfo = (filiaisDisponiveis || []).find(f => f.nome === filialAtual);
    const valorMensalidade = (filialInfo && filialInfo.valor_mensalidade != null) ? Number(filialInfo.valor_mensalidade) : null;
    const receita = valorMensalidade != null ? qtdSelecionado * valorMensalidade : null;
    const comissaoSdr = receita != null ? receita * 0.30 : null;
    const formatarReal = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

    container.innerHTML = `
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
            <label style="font-size:12px; font-weight:600; color:var(--text-dark);">Mês:</label>
            <select onchange="mesSelecionadoMatriculas = this.value; renderizarRelatorioMatriculasPorMes();" style="padding:6px 10px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px; outline:none;">
                ${mesesOrdenados.slice().reverse().map(mes => `<option value="${mes}" ${mes === mesSelecionadoMatriculas ? 'selected' : ''}>${rotuloMes(mes)}</option>`).join('')}
            </select>
        </div>

        <div class="kpi-grid" style="grid-template-columns: repeat(3, minmax(170px, 1fr)); margin-bottom:22px;">
            <div class="kpi-card">
                <div class="kpi-icon" style="background:#f0fdf4; color:var(--na-green-dark);"><i class="fa-solid fa-user-graduate"></i></div>
                <div class="kpi-info">
                    <div class="kpi-value">${qtdSelecionado}</div>
                    <div class="kpi-label">Matrículas em ${rotuloMes(mesSelecionadoMatriculas)}</div>
                </div>
            </div>
            <div class="kpi-card">
                <div class="kpi-icon" style="background:#fffbeb; color:var(--na-gold);"><i class="fa-solid fa-sack-dollar"></i></div>
                <div class="kpi-info">
                    <div class="kpi-value">${receita != null ? formatarReal(receita) : '—'}</div>
                    <div class="kpi-label">Receita (1º mês)</div>
                </div>
            </div>
            <div class="kpi-card">
                <div class="kpi-icon" style="background:#f1f5f9; color:var(--na-green-dark);"><i class="fa-solid fa-hand-holding-dollar"></i></div>
                <div class="kpi-info">
                    <div class="kpi-value">${comissaoSdr != null ? formatarReal(comissaoSdr) : '—'}</div>
                    <div class="kpi-label">Comissão SDR (30%)</div>
                </div>
            </div>
        </div>
        ${valorMensalidade == null ? '<p style="font-size:11px; color:var(--text-muted); margin:-14px 0 16px;"><i class="fa-solid fa-circle-info"></i> Configure o valor da mensalidade desta filial em "Gerenciar Filiais" pra calcular receita e comissão.</p>' : ''}

        ${(() => {
            // Redesenho pedido pelo usuário (2026-10-08, vendo a tela real):
            // (1) só os últimos 6 meses (o gráfico voltava até 2024 à toa);
            // (2) o percentual antigo era só "% da barra mais CHEIA" (só
            // servia pra escalar a largura visual, "100%" não significava
            // nada sozinho — confuso) — agora é a PARTICIPAÇÃO de cada mês
            // no total dos 6 meses mostrados (soma 100% no período); (3)
            // visual próprio (.matriculas-mes-*, css/style.css), SEM
            // reaproveitar `.funnel`/`.funnel-bar` compartilhado com Motivos
            // de Perda/Funil de Conversão — evita mudar aqueles por tabela.
            const ultimosMeses = mesesOrdenados.slice(-6);
            const totalPeriodo = ultimosMeses.reduce((s, m) => s + porMes.get(m), 0) || 1;
            const maiorValorPeriodo = Math.max(1, ...ultimosMeses.map(m => porMes.get(m)));
            return `
                <div class="matriculas-mes-grafico">
                    ${ultimosMeses.map(mes => {
                        const valor = porMes.get(mes);
                        const larguraBarra = Math.max(6, Math.round((valor / maiorValorPeriodo) * 100));
                        const participacao = Math.round((valor / totalPeriodo) * 100);
                        const ativo = mes === mesSelecionadoMatriculas;
                        return `
                            <div class="matriculas-mes-linha ${ativo ? 'matriculas-mes-linha-ativa' : ''}" onclick="mesSelecionadoMatriculas='${mes}'; renderizarRelatorioMatriculasPorMes();" title="Ver KPIs de ${rotuloMes(mes)}">
                                <div class="matriculas-mes-label">${rotuloMes(mes)}</div>
                                <div class="matriculas-mes-barra-wrap"><div class="matriculas-mes-barra ${ativo ? 'matriculas-mes-barra-ativa' : ''}" style="width:${larguraBarra}%;"></div></div>
                                <div class="matriculas-mes-valor">${valor}</div>
                                <div class="matriculas-mes-pct">${participacao}%</div>
                            </div>
                        `;
                    }).join('')}
                </div>
                <p class="report-sub" style="margin-top:10px;">Últimos 6 meses com matrícula registrada — clique num mês pra ver os KPIs dele acima. O percentual é a participação de cada mês no total do período mostrado (soma 100%), não é taxa de conversão.</p>
            `;
        })()}
    `;
}

const CENTAVOS_POR_MEMBRO_MODULO2 = 496;

function numeroNaoNegativoModulo2(valor) {
    if (valor == null || (typeof valor === 'string' && valor.trim() === '')) return null;
    const numero = Number(valor);
    return Number.isFinite(numero) && numero >= 0 ? numero : null;
}

function quantidadeMembrosModulo2(valor) {
    const numero = numeroNaoNegativoModulo2(valor);
    return Number.isSafeInteger(numero) ? numero : null;
}

function obterMembrosModulo2(filial) {
    // O valor manual é autoritativo quando preenchido; se estiver inválido,
    // não esconda o erro substituindo-o pela contagem automática.
    const membrosBase = filial.membros != null ? filial.membros : filial.membros_mercurio;
    return quantidadeMembrosModulo2(membrosBase);
}

function filialGrupoCobrancaModulo2(filial, filiais = (typeof filiaisDisponiveis !== 'undefined' ? filiaisDisponiveis : [])) {
    if (!filial || filial.filial_cobranca_id == null) return null;
    return (filiais || []).find(f => String(f.id) === String(filial.filial_cobranca_id)) || null;
}

function detalharValorFixoModulo2(filial, filiais = (typeof filiaisDisponiveis !== 'undefined' ? filiaisDisponiveis : [])) {
    const grupo = filialGrupoCobrancaModulo2(filial, filiais);
    if (grupo || filial?.filial_cobranca_id != null) {
        return { valor: 0, manual: false, membros: null, agrupada: true, grupoNome: grupo?.nome || null };
    }
    const membros = obterMembrosModulo2(filial);
    if (filial.valor_fixo_mensal_agencia != null) {
        return { valor: numeroNaoNegativoModulo2(filial.valor_fixo_mensal_agencia), manual: true, membros, agrupada: false, grupoNome: null }; // override manual sempre vence, inclusive R$0
    }
    if (membros == null) return { valor: null, manual: filial.valor_fixo_mensal_agencia != null, membros, agrupada: false, grupoNome: null }; // sem contagem válida — não inventa valor
    return { valor: membros * CENTAVOS_POR_MEMBRO_MODULO2 / 100, manual: false, membros, agrupada: false, grupoNome: null };
}

function calcularValorFixoModulo2(filial) {
    const detalhe = detalharValorFixoModulo2(filial);
    // Compatibilidade com os chamadores que esperam só o valor numérico.
    return typeof detalhe === 'number' ? detalhe : detalhe.valor;
}

function motivoFixoPendenteModulo2(filial) {
    if (filialGrupoCobrancaModulo2(filial) || filial?.filial_cobranca_id != null) return null;
    if (filial.valor_fixo_mensal_agencia != null) {
        return numeroNaoNegativoModulo2(filial.valor_fixo_mensal_agencia) == null
            ? 'O ajuste manual do Fixo está inválido.' : null;
    }
    const membrosBase = filial.membros != null ? filial.membros : filial.membros_mercurio;
    if (membrosBase == null || (typeof membrosBase === 'string' && membrosBase.trim() === '')) {
        return 'Falta a quantidade de membros; informe-a manualmente ou sincronize o Mercúrio.';
    }
    return quantidadeMembrosModulo2(membrosBase) == null ? 'A quantidade de membros é inválida; corrija-a antes de cobrar.' : null;
}

function totalCobrarModulo2(fixo, comissao, contratado) {
    if (!contratado) return 0;
    if (fixo == null || comissao == null) return null;
    return fixo + comissao;
}

function resultadoComissaoAgrupadaModulo2(filial, filiais = (typeof filiaisDisponiveis !== 'undefined' ? filiaisDisponiveis : [])) {
    const fixo = detalharValorFixoModulo2(filial, filiais);
    if (!fixo.agrupada) return null;
    return {
        nome: filial.nome, fonte: 'agrupada', agrupada: true, grupoCobranca: fixo.grupoNome,
        qtd: 0, investigar: null, informado: null, valorMensalidade: numeroNaoNegativoModulo2(filial.valor_mensalidade),
        membros: null, membrosAutomatico: false, receita: 0, comissao: 0, valorFixo: 0,
        fixoManual: false, cobraComissao: filial.modulo2_contratado !== false, totalCobrar: 0, erroCalculo: '',
    };
}

// Conta matrículas REMUNERÁVEIS (ver contaComoMatriculaRemuneravel()) de
// 1 filial num período — paginado 1000 em 1000 (mesmo padrão de sempre),
// já que precisa ler `tags` de cada lead pra filtrar, não dá mais pra
// usar count:'exact',head:true (que não baixa nenhuma linha).
async function contarMatriculasRemuneraveisNoPeriodo(filial, inicio, fim) {
    let total = 0;
    let de = 0;
    while (true) {
        const { data, error } = await window.supabaseClient
            .from(NOME_TABELA)
            .select('tags')
            .eq('filial', filial)
            .gte('data_matricula', inicio)
            .lt('data_matricula', fim)
            .range(de, de + 999);
        if (error || !data) break;
        total += data.filter(l => contaComoMatriculaRemuneravel(parseTags(l.tags))).length;
        if (data.length < 1000) break;
        de += 1000;
    }
    return total;
}

// Comissão do SDR — TODAS as filiais de uma vez, no mesmo mês (pedido do
// usuário, 2026-10-08: precisa de 1 tela só pra fechar a cobrança mensal,
// sem trocar de filial uma a uma em "Matrículas por Mês"). Mesma base de
// cálculo daquele relatório (data_matricula x valor_mensalidade x 30%),
// só que agregada — 1 contagem por filial, em paralelo, já aplicando o
// critério de remuneração (PP/N1/CA, ou Membro reingressado).
async function renderizarComissaoSdrTodasFiliais() {
    const container = document.getElementById('relatorioComissaoSdrTodasFiliais');
    if (!container) return;
    const filiais = (typeof filiaisDisponiveis !== 'undefined' ? filiaisDisponiveis : []);
    if (filiais.length === 0) { container.innerHTML = ''; return; }

    container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);"><i class="fa-solid fa-circle-notch fa-spin"></i> Carregando...</p>';

    const NOMES_MES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const rotuloMes = (m) => { const [anoRotulo, mesRotulo] = m.split('-'); return `${NOMES_MES[Number(mesRotulo) - 1]}/${anoRotulo}`; };
    const usaMercurioDb = filiais.some(f => f.mercurio_unidade) && typeof carregarConciliacaoMes === 'function';

    // Meses disponíveis: competências do banco do Mercúrio (filiais
    // sincronizadas) + intervalo de data_matricula (filiais sem código do
    // Mercúrio, cálculo antigo).
    const meses = new Set();
    if (usaMercurioDb) (await listarMesesConciliacaoMercurio()).forEach(m => meses.add(m));
    if (filiais.some(f => !f.mercurio_unidade)) {
        const [{ data: maisAntiga }, { data: maisRecente }] = await Promise.all([
            window.supabaseClient.from(NOME_TABELA).select('data_matricula').not('data_matricula', 'is', null).order('data_matricula', { ascending: true }).limit(1),
            window.supabaseClient.from(NOME_TABELA).select('data_matricula').not('data_matricula', 'is', null).order('data_matricula', { ascending: false }).limit(1),
        ]);
        if (maisAntiga && maisAntiga[0] && maisRecente && maisRecente[0]) {
            let [ano, mes] = String(maisAntiga[0].data_matricula).slice(0, 7).split('-').map(Number);
            const [anoFim, mesFim] = String(maisRecente[0].data_matricula).slice(0, 7).split('-').map(Number);
            while (ano < anoFim || (ano === anoFim && mes <= mesFim)) {
                meses.add(`${ano}-${String(mes).padStart(2, '0')}`);
                mes++;
                if (mes > 12) { mes = 1; ano++; }
            }
        }
    }
    const mesesOrdenados = [...meses].sort();
    if (mesesOrdenados.length === 0) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhuma matrícula registrada ainda em nenhuma filial.</p>';
        return;
    }
    if (!mesSelecionadoComissaoSdr || !mesesOrdenados.includes(mesSelecionadoComissaoSdr)) {
        const mesAtual = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()).slice(0, 7);
        mesSelecionadoComissaoSdr = mesesOrdenados.includes(mesAtual) ? mesAtual : mesesOrdenados[mesesOrdenados.length - 1];
    }

    const inicio = `${mesSelecionadoComissaoSdr}-01`;
    const [anoSel, mesSel] = mesSelecionadoComissaoSdr.split('-').map(Number);
    const proximoMesData = new Date(anoSel, mesSel, 1); // mesSel já "é" o próximo mês em índice 0-based do Date
    const fim = `${proximoMesData.getFullYear()}-${String(proximoMesData.getMonth() + 1).padStart(2, '0')}-01`;

    let conciliacao = new Map();
    if (usaMercurioDb) {
        try { conciliacao = await carregarConciliacaoMes(mesSelecionadoComissaoSdr); }
        catch (e) { console.warn('[comissao] falha ao carregar conciliação do Mercúrio:', e.message); }
    }

    const resultados = await Promise.all(filiais.map(async f => {
        const agrupada = resultadoComissaoAgrupadaModulo2(f, filiais);
        if (agrupada) return agrupada;
        const fixo = detalharValorFixoModulo2(f);
        const fonte = f.mercurio_unidade && usaMercurioDb ? 'mercurio' : 'data_matricula';
        const c = conciliacao.get(f.nome) || { contam: [], investigar: [], informado: null };
        const qtd = fonte === 'mercurio' ? c.contam.length : await contarMatriculasRemuneraveisNoPeriodo(f.nome, inicio, fim);
        const investigar = fonte === 'mercurio' ? c.investigar.length : null;
        const informado = c.informado ? c.informado.quantidade : null;
        const valorMensalidade = numeroNaoNegativoModulo2(f.valor_mensalidade);
        const receita = qtd === 0 ? 0 : valorMensalidade != null ? qtd * valorMensalidade : null;
        const comissao = receita != null ? receita * 0.30 : null;
        const valorFixo = fixo.valor;
        const cobraComissao = f.modulo2_contratado !== false; // Módulo 2 (SDR) contratado? — default true, ver migracao_filial_pricing_proposta.sql
        const membros = fixo.membros;
        const membrosAutomatico = f.membros == null && f.membros_mercurio != null;
        const motivosCalculo = [];
        if (cobraComissao && valorFixo == null) motivosCalculo.push(motivoFixoPendenteModulo2(f));
        if (cobraComissao && qtd > 0 && (numeroNaoNegativoModulo2(valorMensalidade) == null)) motivosCalculo.push('Falta um valor de mensalidade válido para calcular a comissão de 30%.');
        const erroCalculo = motivosCalculo.filter(Boolean).join(' ');
        const totalCobrar = totalCobrarModulo2(valorFixo, qtd === 0 && comissao == null ? 0 : comissao, cobraComissao);
        return { nome: f.nome, fonte, qtd, investigar, informado, valorMensalidade, membros, membrosAutomatico, receita, comissao, valorFixo, fixoManual: fixo.manual, cobraComissao, totalCobrar, erroCalculo };
    }));

    const formatarReal = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const totalQtd = resultados.reduce((s, r) => s + r.qtd, 0);
    // Totais de receita/comissão continuam somando TODO MUNDO (é informativo,
    // reflete o trabalho real feito) — só o "Total a Cobrar" abaixo respeita
    // o ativador de comissões por filial.
    const totalReceita = resultados.some(r => r.qtd > 0 && r.receita == null) ? null : resultados.reduce((s, r) => s + (r.receita || 0), 0);
    const totalComissao = resultados.some(r => r.comissao == null) ? null : resultados.reduce((s, r) => s + (r.comissao || 0), 0);
    const totalValorFixo = resultados.some(r => r.cobraComissao && r.valorFixo == null) ? null : resultados.reduce((s, r) => s + (r.cobraComissao ? (r.valorFixo || 0) : 0), 0);
    const totalACobrar = resultados.some(r => r.erroCalculo) ? null : resultados.reduce((s, r) => s + r.totalCobrar, 0);
    const totalInvestigar = resultados.reduce((s, r) => s + (r.investigar || 0), 0);
    const algumSemValor = resultados.some(r => r.valorMensalidade == null && r.qtd > 0);
    const algumaAntiga = resultados.some(r => r.fonte === 'data_matricula');

    ultimoResultadoComissaoSdr = { mes: mesSelecionadoComissaoSdr, rotulo: rotuloMes(mesSelecionadoComissaoSdr), resultados, totalQtd, totalReceita, totalComissao, totalValorFixo, totalACobrar, totalInvestigar, conciliacao };

    const diferenca = (r) => (typeof htmlDiferencaConciliacao === 'function' && r.fonte === 'mercurio') ? htmlDiferencaConciliacao(r.qtd, r.informado) : '—';

    container.innerHTML = `
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px; flex-wrap:wrap;">
            <label style="font-size:12px; font-weight:600; color:var(--text-dark);">Mês:</label>
            <select onchange="mesSelecionadoComissaoSdr = this.value; renderizarComissaoSdrTodasFiliais().then(() => { if(typeof renderizarAcertosComissao === 'function') renderizarAcertosComissao(); });" style="padding:6px 10px; border:1px solid #cbd5e1; border-radius:6px; font-size:12px; outline:none;">
                ${mesesOrdenados.slice().reverse().map(m => `<option value="${m}" ${m === mesSelecionadoComissaoSdr ? 'selected' : ''}>${rotuloMes(m)}</option>`).join('')}
            </select>
            <button class="btn-secondary" style="font-size:11px; padding:6px 10px;" onclick="exportarComissaoSdrCSV()"><i class="fa-solid fa-file-csv"></i> Exportar CSV</button>
            <button id="btnGerarExcelComissaoSdr" class="btn-secondary" style="font-size:11px; padding:6px 10px;" onclick="exportarComissaoSdrExcel()"><i class="fa-solid fa-file-excel"></i> Gerar Excel de Cobrança</button>
        </div>
        <table class="tabela-relatorio">
            <thead><tr><th>Filial</th><th>Mensalidade</th><th>Membros</th><th>Matrículas</th><th>Investigar</th><th>Informado</th><th>Diferença</th><th>Receita (1º mês)</th><th>Comissão (30%)</th><th>Fixo (Módulo 2)</th><th>Total a Cobrar</th></tr></thead>
            <tbody>
                ${resultados.map(r => `
                    <tr class="${r.nome === filialAtual ? 'linha-filial-atual' : ''}" style="${r.cobraComissao ? '' : 'opacity:0.55;'}">
                        <td>${escapeHTML(r.nome)} ${r.agrupada ? `<span class="tag tag-warning" style="font-size:10px;" title="A base acadêmica é compartilhada e não deve ser contada duas vezes">Incluída na cobrança de ${escapeHTML(r.grupoCobranca || 'outra filial')}</span>` : (r.cobraComissao ? '' : '<span class="tag tag-warning" style="font-size:10px;" title="Módulo 2 desligado em Gerenciar Filiais — não entra no total a cobrar">Não cobrada</span>')}</td>
                        <td>${r.valorMensalidade != null ? formatarReal(r.valorMensalidade) : '—'}</td>
                        <td>${r.membros != null ? `${r.membros}${r.membrosAutomatico ? ' <span title="Contagem automática do Mercúrio (N2 a N7 ativos)" style="font-size:10px; color:var(--text-muted);">(Mercúrio)</span>' : ''}` : `<span title="${escapeHTML(r.erroCalculo || 'Contagem de membros não informada')}">—</span>`}</td>
                        <td>${r.qtd}${r.fonte === 'data_matricula' ? ' <span title="Filial sem código do Mercúrio — contagem pela data_matricula do CRM" style="font-size:10px; color:var(--text-muted);">(CRM)</span>' : ''}</td>
                        <td>${r.investigar ? `<span class="tag tag-warning" style="font-size:10px;">${r.investigar}</span>` : (r.investigar === 0 ? '0' : '—')}</td>
                        <td>${r.informado != null ? r.informado : '—'}</td>
                        <td>${diferenca(r)}</td>
                        <td>${r.receita != null ? formatarReal(r.receita) : '—'}</td>
                        <td>${r.comissao != null ? formatarReal(r.comissao) : '—'}</td>
                        <td>${r.valorFixo != null ? formatarReal(r.valorFixo) : (!r.cobraComissao ? '—' : `<span title="${escapeHTML(r.erroCalculo || 'Fixo pendente')}">Pendente</span>`)}</td>
                        <td><strong>${r.totalCobrar != null ? formatarReal(r.totalCobrar) : `<span title="${escapeHTML(r.erroCalculo || 'Cálculo pendente')}">Pendente</span>`}</strong></td>
                    </tr>
                `).join('')}
            </tbody>
            <tfoot>
                <tr style="font-weight:700; border-top:2px solid var(--na-green-dark);">
                    <td>Total</td>
                    <td></td>
                    <td></td>
                    <td>${totalQtd}</td>
                    <td>${totalInvestigar || ''}</td>
                    <td></td>
                    <td></td>
                    <td>${totalReceita != null ? formatarReal(totalReceita) : '—'}</td>
                    <td>${totalComissao != null ? formatarReal(totalComissao) : '—'}</td>
                    <td>${totalValorFixo != null ? formatarReal(totalValorFixo) : '—'}</td>
                    <td>${totalACobrar != null ? formatarReal(totalACobrar) : '<span title="Há filial com cálculo pendente">Pendente</span>'}</td>
                </tr>
            </tfoot>
        </table>
        ${algumSemValor ? '<p style="font-size:11px; color:var(--text-muted); margin-top:8px;"><i class="fa-solid fa-circle-info"></i> Filial com matrícula mas sem valor de mensalidade configurado fica de fora do total de receita/comissão — configure em "Gerenciar Filiais".</p>' : ''}
        <p style="font-size:11px; color:var(--text-muted); margin-top:4px;"><i class="fa-solid fa-circle-info"></i> Matrículas pela conciliação do Mercúrio (detalhes, "Investigar" e o campo "Informado" ficam na seção "Conciliação de Matrículas por Turma", acima). "Investigar" não entra na cobrança até ser resolvido no Mercúrio. "Diferença" compara o Mercúrio com o informado pela escola: devolver ou cobrar a diferença.</p>
        <p style="font-size:11px; color:var(--text-muted); margin-top:4px;"><i class="fa-solid fa-circle-info"></i> "Fixo (Módulo 2)" = R$4,96 por membro por mês, sem mínimo nem teto. A quantidade manual em Gerenciar Filiais vence; em branco, usa a contagem automática do Mercúrio. O ajuste manual do valor fixo, quando preenchido, substitui esse cálculo. Sem contagem válida ou ajuste válido, o total fica pendente. "Total a Cobrar" = Comissão (30%) + Fixo, só pra filiais com Módulo 2 ligado.</p>
        ${algumaAntiga ? '<p style="font-size:11px; color:var(--text-muted); margin-top:4px;"><i class="fa-solid fa-circle-info"></i> "(CRM)" = filial sem código do Mercúrio em Gerenciar Filiais: conta pela data_matricula do CRM (PP/N1/CA, ou Membro reingressado).</p>' : ''}
    `;
}

function exportarComissaoSdrCSV() {
    if (!ultimoResultadoComissaoSdr) {
        avisar('Aguarde o relatório de Comissão do SDR carregar antes de exportar.');
        return;
    }
    const { rotulo, resultados, totalQtd, totalReceita, totalComissao, totalValorFixo, totalACobrar } = ultimoResultadoComissaoSdr;
    const cabecalho = ['Filial', 'Mês', 'Mensalidade', 'Membros', 'Matrículas', 'Investigar', 'Informado pela Escola', 'Receita (1º mês)', 'Comissão SDR (30%)', 'Fixo Módulo 2 (R$4,96 por membro/mês)', 'Módulo 2 Contratado?', 'Total a Cobrar', 'Observação da cobrança'];
    const linhas = resultados.map(r => [
        r.nome,
        rotulo,
        r.valorMensalidade != null ? r.valorMensalidade.toFixed(2) : '',
        r.membros != null ? r.membros : '',
        r.qtd,
        r.investigar != null ? r.investigar : '',
        r.informado != null ? r.informado : '',
        r.receita != null ? r.receita.toFixed(2) : '',
        r.comissao != null ? r.comissao.toFixed(2) : '',
        r.valorFixo != null ? r.valorFixo.toFixed(2) : '',
        r.cobraComissao ? 'Sim' : 'Não',
        r.totalCobrar != null ? r.totalCobrar.toFixed(2) : '',
        r.agrupada ? `Incluída na cobrança de ${r.grupoCobranca || 'outra filial'}; sem comissão própria` : ''
    ]);
    linhas.push(['Total', rotulo, '', '', totalQtd, '', '', totalReceita != null ? totalReceita.toFixed(2) : '', totalComissao != null ? totalComissao.toFixed(2) : '', totalValorFixo != null ? totalValorFixo.toFixed(2) : '', '', totalACobrar != null ? totalACobrar.toFixed(2) : '']);

    const csv = [cabecalho, ...linhas].map(linha => linha.map(csvEscapeCampo).join(',')).join('\r\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' }); // BOM pro Excel abrir acentuação certa
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `comissao_sdr_${ultimoResultadoComissaoSdr.mes}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// Gerador de Excel de cobrança DENTRO do CRM (pedido do usuário,
// 2026-10-08: "quero a opção de gerar no crm, escolhendo o mês em
// questão") — substitui o script Python avulso usado manualmente nesta
// sessão (montar_comissao_xlsx.py, fora do repositório) por um botão
// client-side de verdade, usando SheetJS (XLSX, CDN em index.html), sem
// nenhum servidor/Edge Function no meio. Mesmo formato de 6+ abas: 1
// "Resumo" com os totais já calculados por renderizarComissaoSdrTodasFiliais()
// (reaproveitado de ultimoResultadoComissaoSdr, sem recalcular nada) + 1
// aba por filial com a lista nominal de matriculados do mês (nome, data
// de ingresso, valor da contribuição, comissão) — só essa parte precisa
// de uma busca nova (nome/data_matricula por lead, paginada 1000 em 1000,
// mesmo padrão de exatidão já usado em "Matrículas por Mês"/Leads a
// Tratar), já que o relatório na tela só guarda CONTAGENS agregadas.
//
// ATENÇÃO (ver CLAUDE.md, seção "BUG GRAVÍSSIMO... data_matricula não é
// a data de ingresso real"): a precisão de `data_matricula` ainda está
// sendo corrigida na fonte (scraper/mercurio.js, processarTurmas()) —
// até essa correção rodar em TODAS as turmas de TODAS as filiais, os
// números aqui podem incluir matrícula antiga mal classificada. O botão
// funciona normalmente, mas só deve ser usado pra fechar cobrança de
// verdade depois de confirmar que os números batem com o Mercúrio.
async function exportarComissaoSdrExcel() {
    try { await garantirBiblioteca('xlsx'); } catch (e) { avisar(e.message); return; }
    if (typeof XLSX === 'undefined') {
        avisar('Biblioteca de geração de Excel (SheetJS) ainda não carregou — recarregue a página e tente de novo.');
        return;
    }
    if (!ultimoResultadoComissaoSdr) {
        avisar('Aguarde o relatório de Comissão do SDR carregar antes de gerar o Excel.');
        return;
    }

    const btn = document.getElementById('btnGerarExcelComissaoSdr');
    const textoOriginalBtn = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Gerando...'; }

    try {
        const { mes, rotulo, resultados, totalQtd, totalReceita, totalComissao, totalValorFixo, totalACobrar } = ultimoResultadoComissaoSdr;
        const inicio = `${mes}-01`;
        const [anoSel, mesSel] = mes.split('-').map(Number);
        const proximoMesData = new Date(anoSel, mesSel, 1); // mesSel já "é" o próximo mês em índice 0-based do Date
        const fim = `${proximoMesData.getFullYear()}-${String(proximoMesData.getMonth() + 1).padStart(2, '0')}-01`;

        const wb = XLSX.utils.book_new();
        const MONEY_FMT = '"R$" #,##0.00';

        // ---- Aba "Resumo" — mesmos números já calculados na tela ----
        const cabResumo = ['Filial', 'Membros', 'Matrículas', 'Investigar', 'Informado pela Escola', 'Diferença (Mercúrio - Informado)', 'Mensalidade (R$)', 'Receita 1º Mês (R$)', 'Comissão SDR 30% (R$)', 'Fixo Módulo 2 (R$4,96 por membro/mês)', 'Módulo 2 Contratado?', 'Total a Cobrar (R$)', 'Observação da cobrança'];
        const linhasResumo = [cabResumo];
        for (const r of resultados) {
            linhasResumo.push([
                r.nome, r.membros ?? '', r.qtd, r.investigar ?? '', r.informado ?? '',
                r.informado != null ? r.qtd - r.informado : '',
                r.valorMensalidade ?? '', r.receita ?? '', r.comissao ?? '', r.valorFixo ?? '',
                r.cobraComissao ? 'Sim' : 'Não', r.totalCobrar,
                r.agrupada ? `Incluída na cobrança de ${r.grupoCobranca || 'outra filial'}; sem comissão própria` : '',
            ]);
        }
        linhasResumo.push(['TOTAL', '', totalQtd, '', '', '', '', totalReceita, totalComissao, totalValorFixo, '', totalACobrar, '']);
        const wsResumo = XLSX.utils.aoa_to_sheet(linhasResumo);
        wsResumo['!cols'] = [{ wch: 28 }, { wch: 10 }, { wch: 12 }, { wch: 11 }, { wch: 20 }, { wch: 22 }, { wch: 16 }, { wch: 18 }, { wch: 18 }, { wch: 16 }, { wch: 18 }, { wch: 16 }, { wch: 36 }];
        aplicarFormatoMoedaColunasExcel(wsResumo, [7, 8, 9, 10, 12], linhasResumo.length, MONEY_FMT);
        XLSX.utils.book_append_sheet(wb, wsResumo, 'Resumo');

        // ---- 1 aba por filial — lista nominal dos matriculados do mês ----
        for (const r of resultados) {
            if (r.agrupada) {
                const linhasAgrupadas = [
                    ['Filial', r.nome],
                    ['Cobrança consolidada em', r.grupoCobranca || 'outra filial'],
                    ['Matrículas consideradas nesta linha', 0],
                    ['Comissão própria (30%)', 0],
                    ['Observação', 'Base acadêmica compartilhada; não duplicar matrículas nem comissão da filial principal.'],
                ];
                const wsAgrupada = XLSX.utils.aoa_to_sheet(linhasAgrupadas);
                wsAgrupada['!cols'] = [{ wch: 38 }, { wch: 58 }];
                aplicarFormatoMoedaColunasExcel(wsAgrupada, [2], linhasAgrupadas.length, MONEY_FMT);
                XLSX.utils.book_append_sheet(wb, wsAgrupada, sanitizarNomeAbaExcel(r.nome));
                continue;
            }
            if (r.fonte === 'mercurio') {
                const c = (ultimoResultadoComissaoSdr.conciliacao && ultimoResultadoComissaoSdr.conciliacao.get(r.nome)) || { contam: [], investigar: [] };
                const valor = r.valorMensalidade || 0;
                const fmtData = (iso) => { const p = String(iso || '').split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : ''; };
                const linhasMerc = [['Nome do Aluno', 'Matrícula', 'Nível', 'Turma', 'Data Considerada', 'Valor da Contribuição (1º Mês, R$)', 'Comissão (30%, R$)']];
                for (const a of c.contam) linhasMerc.push([a.nome || '(sem nome)', a.matricula, a.nivel || '', a.turma_competencia || a.turma || '', fmtData(a.data_efetiva), valor, valor * 0.3]);
                linhasMerc.push(c.contam.length
                    ? [`TOTAL (${c.contam.length} matrícula(s))`, '', '', '', '', c.contam.length * valor, c.contam.length * valor * 0.3]
                    : ['Nenhuma matrícula neste mês nesta filial.', '', '', '', '', '', '']);
                if (c.investigar.length) {
                    linhasMerc.push([]);
                    linhasMerc.push(['INVESTIGAR (não entra na cobrança)', 'Matrícula', 'Nível', 'Turma', 'Data Considerada', 'Motivo', '']);
                    for (const a of c.investigar) linhasMerc.push([a.nome || '(sem nome)', a.matricula, a.nivel || '', a.turma || '', fmtData(a.data_efetiva), a.motivo_investigar || '', '']);
                }
                const wsMerc = XLSX.utils.aoa_to_sheet(linhasMerc);
                wsMerc['!cols'] = [{ wch: 34 }, { wch: 11 }, { wch: 8 }, { wch: 18 }, { wch: 16 }, { wch: 26 }, { wch: 18 }];
                aplicarFormatoMoedaColunasExcel(wsMerc, [6, 7], c.contam.length + 2, MONEY_FMT);
                XLSX.utils.book_append_sheet(wb, wsMerc, sanitizarNomeAbaExcel(r.nome));
                continue;
            }
            const membrosFilial = [];
            let de = 0;
            const TAMANHO_PAGINA = 1000;
            for (;;) {
                const { data, error } = await window.supabaseClient
                    .from(NOME_TABELA)
                    .select('pessoaNome, data_matricula, tags')
                    .eq('filial', r.nome)
                    .gte('data_matricula', inicio)
                    .lt('data_matricula', fim)
                    .order('data_matricula', { ascending: true })
                    .range(de, de + TAMANHO_PAGINA - 1);
                if (error) { console.warn(`[excel-comissao] Falha ao buscar matriculados de "${r.nome}":`, error.message); break; }
                // Só entra quem conta pra remuneração (PP/N1/CA, ou Membro
                // reingressado) — mesmo critério de contaComoMatriculaRemuneravel().
                membrosFilial.push(...(data || []).filter(l => contaComoMatriculaRemuneravel(parseTags(l.tags))));
                if (!data || data.length < TAMANHO_PAGINA) break;
                de += TAMANHO_PAGINA;
            }

            const valorMensalidade = r.valorMensalidade || 0;
            const linhas = [['Nome do Aluno', 'Data de Ingresso', 'Valor da Contribuição (1º Mês, R$)', 'Comissão (30%, R$)']];
            for (const m of membrosFilial) {
                const partes = String(m.data_matricula || '').split('-');
                const dataFmt = partes.length === 3 ? `${partes[2]}/${partes[1]}/${partes[0]}` : (m.data_matricula || '');
                linhas.push([m.pessoaNome || '(sem nome)', dataFmt, valorMensalidade, valorMensalidade * 0.3]);
            }
            linhas.push(membrosFilial.length > 0
                ? [`TOTAL (${membrosFilial.length} matrícula(s))`, '', membrosFilial.length * valorMensalidade, membrosFilial.length * valorMensalidade * 0.3]
                : ['Nenhuma matrícula neste mês nesta filial.', '', '', '']);

            const ws = XLSX.utils.aoa_to_sheet(linhas);
            ws['!cols'] = [{ wch: 34 }, { wch: 16 }, { wch: 26 }, { wch: 18 }];
            aplicarFormatoMoedaColunasExcel(ws, [3, 4], linhas.length, MONEY_FMT);
            XLSX.utils.book_append_sheet(wb, ws, sanitizarNomeAbaExcel(r.nome));
        }

        XLSX.writeFile(wb, `Comissao_SDR_${rotulo.replace('/', '_')}.xlsx`);
    } catch (e) {
        avisar('Erro ao gerar o Excel: ' + e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = textoOriginalBtn; }
    }
}

// Excel proíbe / \ ? * [ ] : no nome de uma aba, e limita a 31 caracteres
// — mesma sanitização já usada (em Python) no script avulso desta sessão.
function sanitizarNomeAbaExcel(nome) {
    return String(nome || 'Filial').replace(/[\\/?*[\]:]/g, '-').slice(0, 31);
}

// SheetJS escreve formato numérico por CÉLULA (`cell.z`), não por coluna
// inteira — helper pra aplicar "R$ #.##0,00" só nas colunas de dinheiro,
// pulando o cabeçalho (linha 1).
function aplicarFormatoMoedaColunasExcel(ws, colunasBase1, totalLinhas, formato) {
    for (let linha = 2; linha <= totalLinhas; linha++) {
        for (const col of colunasBase1) {
            const endereco = XLSX.utils.encode_cell({ r: linha - 1, c: col - 1 });
            const cell = ws[endereco];
            if (cell && typeof cell.v === 'number') cell.z = formato;
        }
    }
}

// Cross-filial também (ver renderizarComissaoSdrTodasFiliais() acima) —
// usa count exato do PostgREST (head:true não baixa nenhuma linha, só o
// total) em vez de buscar tudo pra contar no navegador.
async function renderizarRelatorioComparacaoFiliais() {
    const container = document.getElementById('relatorioComparacaoFiliais');
    if (!container) return;

    const filiais = (typeof filiaisDisponiveis !== 'undefined' ? filiaisDisponiveis : []).map(f => f.nome);
    if (filiais.length === 0) { container.innerHTML = ''; return; }

    container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);"><i class="fa-solid fa-circle-notch fa-spin"></i> Carregando...</p>';

    const resultados = await Promise.all(filiais.map(async nome => {
        const [totalResp, matriculadosResp] = await Promise.all([
            window.supabaseClient.from(NOME_TABELA).select('*', { count: 'exact', head: true }).eq('filial', nome),
            window.supabaseClient.from(NOME_TABELA).select('*', { count: 'exact', head: true }).eq('filial', nome).not('data_matricula', 'is', null),
        ]);
        const total = totalResp.count || 0;
        const matriculados = matriculadosResp.count || 0;
        return { nome, total, matriculados, taxa: total > 0 ? Math.round((matriculados / total) * 100) : 0 };
    }));

    container.innerHTML = `
        <table class="tabela-relatorio">
            <thead><tr><th>Filial</th><th>Total de Leads</th><th>Matriculados</th><th>Taxa</th></tr></thead>
            <tbody>${resultados.map(r => `
                <tr class="${r.nome === filialAtual ? 'linha-filial-atual' : ''}">
                    <td>${escapeHTML(r.nome)}</td>
                    <td>${r.total.toLocaleString('pt-BR')}</td>
                    <td>${r.matriculados.toLocaleString('pt-BR')}</td>
                    <td><strong>${r.taxa}%</strong></td>
                </tr>
            `).join('')}</tbody>
        </table>
    `;
}

// ==========================================
// GAVETA LATERAL E EDIÇÃO DE DADOS
// ==========================================
function parseTags(tagsData) {
    if (!tagsData) return [];
    if (Array.isArray(tagsData)) return tagsData;
    try {
        const parsed = JSON.parse(tagsData);
        return Array.isArray(parsed) ? parsed : [tagsData];
    } catch (e) { return [String(tagsData).replace(/[\[\]"]/g, '')]; }
}

// Catálogo de tags sugeridas pro time de SDR — um padrão de qualificação
// pra não depender de cada atendente inventar seu próprio texto. Aparecem
// como sugestão (datalist) no formulário de nova tag e também "enriquecem"
// o dropdown de filtro de cada coluna do Kanban desde o primeiro uso, mesmo
// antes de qualquer lead ter sido marcado com elas. Vive na tabela
// tags_sugeridas (compartilhada entre navegadores/time — ver "Gerenciar
// Tags"), não mais fixo no código; carregado uma vez no início.
let TAGS_SUGERIDAS = [];

async function carregarTagsSugeridas() {
    const { data, error } = await window.supabaseClient
        .from('tags_sugeridas')
        .select('tag, familia')
        .order('ordem', { ascending: true });

    if (error) {
        console.warn('Não foi possível carregar tags_sugeridas (rode migracao_tags_sugeridas.sql e migracao_tags_familia.sql se ainda não rodou).', error);
        return;
    }
    TAGS_SUGERIDAS = (data || []).map(row => row.tag).filter(tag => !ehTagHeuristicaLegada(tag));
    mapaFamiliaManual = new Map((data || []).filter(row => row.familia && !ehTagHeuristicaLegada(row.tag)).map(row => [row.tag, row.familia]));
    montarDatalistTagsSugeridas();
}

// "Ativo"/"Inativo" são tags de SISTEMA (geradas pelo importador ao
// cruzar as planilhas) — de propósito NÃO vivem na tabela tags_sugeridas
// (não fazem sentido no catálogo editável em "Gerenciar Tags", nem devem
// poder ser renomeadas por lá, já que o resto do código compara pelo
// texto exato). Mesmo assim, aparecem aqui como sugestão na hora de
// adicionar uma tag manualmente: a importação casa por nome/telefone
// normalizado, então às vezes deixa passar batido alguém que É Ativo ou
// Inativo de verdade — isso dá um jeito rápido de corrigir na mão.
// Ativo/Inativo vêm só do Mercúrio (requalificação noturna) — não são mais sugeridas à mão.
const TAGS_SISTEMA_SUGERIDAS_MANUALMENTE = ['Não Contatar'];

function montarDatalistTagsSugeridas() {
    const datalist = document.getElementById('tagsSugeridasList');
    if (!datalist) return;
    const todas = [...TAGS_SISTEMA_SUGERIDAS_MANUALMENTE, ...TAGS_SUGERIDAS].filter(tag => !ehTagHeuristicaLegada(tag));
    datalist.innerHTML = todas.map(t => `<option value="${escapeHTML(t)}"></option>`).join('');
}

// ==========================================
// GERENCIAR TAGS (catálogo compartilhado)
// ==========================================
let tagsSugeridasModalCache = []; // [{id, tag}], carregado ao abrir o modal

async function abrirGerenciarTags() {
    await renderizarListaTagsModal();
    document.getElementById('modalTags').classList.add('open');
    document.getElementById('overlayModalTags').classList.add('active');
}
function fecharGerenciarTags() {
    document.getElementById('modalTags').classList.remove('open');
    document.getElementById('overlayModalTags').classList.remove('active');
    carregarTagsSugeridas(); // repopula o datalist + o array usado nos filtros
}

async function renderizarListaTagsModal() {
    const container = document.getElementById('tagsGerenciarList');
    if (!container) return;
    container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Carregando...</p>';

    const { data, error } = await window.supabaseClient
        .from('tags_sugeridas')
        .select('id, tag, familia')
        .order('ordem', { ascending: true });

    if (error) {
        container.innerHTML = `<p style="font-size:12px; color:#dc2626;">Erro ao carregar tags: ${escapeHTML(error.message)}. Rode migracao_tags_sugeridas.sql e migracao_tags_familia.sql se ainda não rodou.</p>`;
        return;
    }

    tagsSugeridasModalCache = data || [];
    const tagsVisiveis = tagsSugeridasModalCache.filter(row => !ehTagHeuristicaLegada(row.tag));

    // Agrupa pelo que estiver em "familia" (escolhido manualmente); sem
    // familia definida, cai no padrão automático por texto, só pra exibir
    // organizado — assim que a pessoa mexer no <select> da linha, a tag
    // ganha uma família explícita de verdade.
    const grupos = new Map();
    tagsVisiveis.forEach(row => {
        const label = row.familia || identificarFamiliaTag(row.tag).label;
        if (!grupos.has(label)) grupos.set(label, []);
        grupos.get(label).push(row);
    });
    const ordemLabels = FAMILIAS_TAG.map(f => f.label);
    const labelsOrdenados = Array.from(grupos.keys()).sort((a, b) => ordemLabels.indexOf(a) - ordemLabels.indexOf(b));

    if (tagsVisiveis.length === 0) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhuma tag sugerida ainda.</p>';
        return;
    }

    const opcoesFamilia = (selecionada) => FAMILIAS_TAG_CATALOGO.map(f =>
        `<option value="${escapeHTML(f)}" ${f === selecionada ? 'selected' : ''}>${escapeHTML(f)}</option>`
    ).join('');

    container.innerHTML = labelsOrdenados.map(label => `
        <div class="tag-filter-grupo-titulo" style="margin-top:10px;">${escapeHTML(label)}</div>
        ${grupos.get(label).map(row => `
            <div class="coluna-row" draggable="true" ondragstart="iniciarArrastoLista(event, '${row.id}')" ondragend="this.style.opacity='1'" ondragover="event.preventDefault()" ondrop="soltarNaLista(event, 'tags', '${row.id}')">
                <i class="fa-solid fa-grip-vertical" style="color:var(--text-muted); cursor:grab;" title="Arraste pra reordenar"></i>
                <input type="text" value="${escapeHTML(row.tag)}" style="flex:1;" onchange="atualizarNomeTagSugerida(${row.id}, this.value)">
                <select onchange="atualizarFamiliaTagSugerida(${row.id}, this.value)">
                    ${opcoesFamilia(row.familia || identificarFamiliaTag(row.tag).label)}
                </select>
                <button class="icon-btn danger" title="Remover" onclick="removerTagSugerida(${row.id})"><i class="fa-solid fa-trash"></i></button>
            </div>
        `).join('')}
    `).join('');
}
REORDENADORES_LISTA['tags'] = (idOrigem, idDestino) =>
    reordenarESalvarOrdem('tags_sugeridas', tagsSugeridasModalCache, idOrigem, idDestino, renderizarListaTagsModal);

async function atualizarNomeTagSugerida(id, novoNome) {
    novoNome = novoNome.trim();
    if (!novoNome) return;
    const { error } = await window.supabaseClient.from('tags_sugeridas').update({ tag: novoNome }).eq('id', id);
    if (error) { avisar('Erro ao renomear tag: ' + error.message); return; }
    renderizarListaTagsModal();
}

async function atualizarFamiliaTagSugerida(id, novaFamilia) {
    const { error } = await window.supabaseClient.from('tags_sugeridas').update({ familia: novaFamilia }).eq('id', id);
    if (error) { avisar('Erro ao mover tag: ' + error.message); return; }
    renderizarListaTagsModal();
}

async function adicionarTagSugerida() {
    const inputTexto = document.getElementById('novaTagSugeridaTexto');
    const selectFamilia = document.getElementById('novaTagSugeridaFamilia');
    if (!inputTexto) return;
    const tag = inputTexto.value.trim();
    if (!tag) return;

    const proximaOrdem = tagsSugeridasModalCache.length; // ordem simples, só pra manter uma ordem estável
    const { error } = await window.supabaseClient
        .from('tags_sugeridas')
        .insert({ tag, familia: selectFamilia ? selectFamilia.value : null, ordem: proximaOrdem });

    if (error) { avisar('Erro ao adicionar tag: ' + error.message); return; }
    inputTexto.value = '';
    renderizarListaTagsModal();
}

async function removerTagSugerida(id) {
    const { error } = await window.supabaseClient.from('tags_sugeridas').delete().eq('id', id);
    if (error) { avisar('Erro ao remover tag: ' + error.message); return; }
    renderizarListaTagsModal();
}

// Fonte única de classificação de tags em família — usada tanto pra
// escolher a cor do badge (classeVisualTag) quanto pra agrupar as tags no
// dropdown de filtro de cada coluna (montarChipsTagsAgrupados), pra não ter
// duas listas de regex que podem ficar dessincronizadas. Reconhece por
// PADRÃO de texto, não só as tags exatas do catálogo (TAGS_SUGERIDAS) —
// então uma tag customizada parecida (ex: "Objeção: Saúde") já cai na
// família certa.
const FAMILIAS_TAG = [
    {
        label: 'Sistema',
        // "Ativo"/"Inativo" são os nomes atuais; "Aluno Ativo"/"Ex-Aluno
        // (Inativo)" são os nomes antigos, ainda presentes em leads que não
        // passaram por uma reimportação desde a troca. "Recuperado" é
        // aplicada pelo importador quando detecta a virada Inativo→Ativo
        // (ver confirmarEnviarImportacao(), js/importador.js) — cor própria
        // pra destacar como uma conquista, não só "está ativo". "CRM" marca
        // um lead cadastrado manualmente (abrirNovoLeadManual()) — nunca
        // veio de Mercúrio/Ulisses, e a tag é PERMANENTE (só some se o lead
        // inteiro for apagado, ver bloqueio em removerTag()).
        testar: t => ehTagAtivo(t) || t === 'Inativo' || t === 'Ex-Aluno (Inativo)' || t === 'Recuperado' || t === 'Perdido' || t === TAG_LEAD_MANUAL,
        classe: t => {
            if (ehTagAtivo(t)) return 'tag-ativo';
            if (t === 'Inativo' || t === 'Ex-Aluno (Inativo)') return 'tag-exaluno';
            if (t === 'Recuperado') return 'tag-recuperado';
            if (t === 'Perdido') return 'tag-perdido';
            if (t === TAG_LEAD_MANUAL) return 'tag-crm';
            return 'tag-info';
        },
    },
    // "Inscrito: Abertura de Turma" — alerta pra NUNCA ligar oferecendo
    // matrícula pra quem já se inscreveu (ver calcularTagInscricaoAberturaTurma(),
    // js/importador.js). Cor própria e destacada, prioridade alta (antes de
    // "Nível") — é um aviso acionável, não só uma classificação.
    { label: 'Inscrição em Turma', testar: t => t === 'Inscrito: Abertura de Turma', classe: () => 'tag-inscrito-turma' },
    // Aplicada/removida todo dia por mercurio-db-sincronizar (fichas do Mercúrio,
    // últimos 6 meses) — aluno ativo com contribuição em atraso, alvo de retenção.
    // Inativo pelo Mercúrio: motivo agrupado, faixa de tempo desde a saída e
    // reaproximação (evento depois de sair, nos últimos 6 meses).
    {
        label: 'Saída',
        testar: t => /^(Saída|Ex-aluno): /.test(t) || ['Saída recente', 'Janela de resgate', 'Saída antiga', 'Inativo reaproximando'].includes(t),
        classe: t => {
            // Ex-aluno de outra escola (requalificação, 06/11/2026): contexto para a abordagem.
            if (/^Ex-aluno: /.test(t)) return 'tag-convite-info';
            if (t === 'Inativo reaproximando' || t === 'Janela de resgate' || t === 'Saída: Pretende voltar') return 'tag-convite-confirmou';
            if (t === 'Saída: Não contatar' || t === 'Saída: Mudou de cidade' || t === 'Saída recente') return 'tag-convite-negativo';
            return 'tag-convite-neutro';
        },
    },
    {
        label: 'Temperatura',
        testar: t => /^Temperatura: /.test(t),
        classe: t => (/Quente$/.test(t) ? 'tag-convite-confirmou' : (/Morna$/.test(t) ? 'tag-convite-info' : 'tag-convite-neutro')),
    },
    // TA (Merlin/Távola, infantil), JN (Janos, adolescentes), PP (1º mês),
    // N1 (nível de entrada, mantido separado) e "Membro" (N2-N7 unificados).
    // N[2-7] direto no regex é só pra CLASSIFICAR tags antigas (de antes do
    // esquema TA/JN/PP/N1/Membro) corretamente até a próxima reimportação —
    // o importador nunca mais GERA esse formato, só N1/Membro. "TA" também
    // fica no regex por compatibilidade com tags antigas (o importador
    // gera "Merlin" a partir de 2026-09-10, ver classificarNivel() em
    // js/importador.js).
    { label: 'Nível', testar: t => /^(TA|Merlin|CA|JN|PP|N[1-7]|Membro)$/i.test(t), classe: () => 'tag-nivel' },
    // Trilhas continuam disponíveis como histórico categorizado; a antiga
    // tag Jornada, derivada de contagens, é ocultada por ehTagHeuristicaLegada.
    { label: 'Trilha', testar: t => /^Trilha: /i.test(t), classe: () => 'tag-jornada' },
    // "Convite: X" — classificação automática da resposta a um convite de
    // evento (pedido do usuário 2026-09-28, reunião com a Ediliene — ver
    // Edge Function classificar-resposta-convite). Cor varia por
    // categoria (verde = confirmou, âmbar = pediu info, vermelho = sem
    // interesse, cinza = não pode ir/ambíguo) — mais informativo que uma
    // cor única pra família inteira.
    {
        label: 'Convite',
        testar: t => /^Convite: /i.test(t),
        classe: t => {
            if (/Confirmou$/i.test(t)) return 'tag-convite-confirmou';
            if (/Pediu Informação$/i.test(t)) return 'tag-convite-info';
            if (/Sem Interesse$/i.test(t)) return 'tag-convite-negativo';
            return 'tag-convite-neutro'; // Não Pode Ir / Ambíguo
        },
    },
    // "Conversa: X" — mesma ideia de "Convite: X", mas pra QUALQUER
    // conversa de WhatsApp (não só quem tem convite de evento pendente) —
    // pedido do usuário (2026-10-01): "marque tags automaticamente
    // conforme o andamento da conversa". Gerada pelo bot geral
    // (sugerir-resposta-whatsapp), nunca pela classificação de convite
    // (que usa a família "Convite" acima — as duas convivem, um lead pode
    // ter as duas ao mesmo tempo se fizer sentido).
    {
        label: 'Conversa',
        testar: t => /^Conversa: /i.test(t),
        classe: t => {
            if (/Interessado$/i.test(t)) return 'tag-convite-confirmou';
            if (/J[áa] [ée] Aluno$/i.test(t)) return 'tag-convite-confirmou';
            if (/Objeç[ãa]o$/i.test(t)) return 'tag-convite-info';
            if (/Sem Interesse$/i.test(t)) return 'tag-convite-negativo';
            // "Mudou de Cidade" (2026-10-08, plano "Qualificação do
            // Lead") — mesma cor de "Sem Interesse": também é um sinal
            // de exclusão automática de campanha em massa (ver
            // TAGS_EXCLUSAO_CAMPANHA_WPP, js/whatsapp.js), não só
            // informativo.
            if (/Mudou de Cidade$/i.test(t)) return 'tag-convite-negativo';
            return 'tag-convite-neutro';
        },
    },
    // "Contato Recente: 7/30 dias" — pedido do usuário (2026-10-06):
    // "evitamos enviar mensagem de novo". Recalculada automaticamente
    // (nunca manual) a partir de `ultimo_contato_em` — adicionada na
    // hora do envio por whatsapp-send, removida pelo cron diário
    // `sincronizar_tags_contato_recente()` quando o prazo vence (ver
    // migracao_tags_contato_recente.sql). Cor neutra/informativa — não é
    // um alerta, é só um "já foi contatado, cuidado pra não repetir".
    { label: 'Contato Recente', testar: t => /^Contato Recente: /i.test(t), classe: () => 'tag-contato-recente' },
    // "Não Contatar" — opt-out leve pedido pelo próprio lead ("me tira da
    // lista", sem passar pelo fluxo formal de LGPD/remoção completa) —
    // pedido do usuário (2026-10-08). Bloqueia QUALQUER disparo em massa
    // (Convidar Link/API/Janela Aberta/Prioridade Inteligente) pra esse
    // lead, até alguém remover a tag manualmente — cor forte (igual
    // "Perdido"), é um bloqueio ativo, não uma classificação neutra.
    { label: 'Não Contatar', testar: t => t === 'Não Contatar', classe: () => 'tag-perdido' },
    { label: 'Cadastro', testar: t => /^(Sem (Telefone|E-mail)|Conferir Telefone|WhatsApp não entrega)$/i.test(t), classe: () => 'tag-warning' },
    { label: 'Engajamento / SDR', testar: t => /(n[ãa]o atende|caixa postal|n[ãa]o responde|inv[áa]lido|no-?show)/i.test(t), classe: () => 'tag-error' },
    { label: 'Objeções', testar: t => /^objeç[ãa]o/i.test(t), classe: () => 'tag-warning' },
    { label: 'Interesses / Origem', testar: t => /^(interesse|busca autoconhecimento|s[áa]bado filos[óo]fico|filosofilme|voluntariado|indicaç[ãa]o de aluno)/i.test(t), classe: () => 'tag-success' },
    { label: 'Outras', testar: () => true, classe: () => 'tag-info' }, // sempre por último — pega qualquer coisa que não bateu acima
];

// Grupos que dá pra escolher manualmente pra uma tag do catálogo
// (Sistema/Nível/Cadastro são só automáticas, geradas pelo importador —
// não faz sentido "mover" a tag Ativo pra Objeções, por exemplo).
const FAMILIAS_TAG_CATALOGO = ['Engajamento / SDR', 'Objeções', 'Interesses / Origem', 'Outras'];

// tag (texto exato) -> família escolhida manualmente em "Gerenciar Tags",
// carregado de tags_sugeridas.familia por carregarTagsSugeridas(). Tag sem
// entrada aqui cai no padrão automático por texto (FAMILIAS_TAG).
let mapaFamiliaManual = new Map();

function identificarFamiliaTag(tag) {
    const t = (tag || '').trim();
    if (ehTagHeuristicaLegada(t)) return FAMILIAS_TAG[FAMILIAS_TAG.length - 1];
    const familiaManual = mapaFamiliaManual.get(t);
    if (familiaManual) {
        const encontrada = FAMILIAS_TAG.find(f => f.label === familiaManual);
        if (encontrada) return encontrada;
    }
    return FAMILIAS_TAG.find(f => f.testar(t)) || FAMILIAS_TAG[FAMILIAS_TAG.length - 1];
}

// Classifica a tag pra escolher a cor do badge.
function classeVisualTag(tag) {
    return identificarFamiliaTag(tag).classe((tag || '').trim());
}

function escapeHTML(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

// Aviso discreto no rodapé da tela, no lugar da janela nativa do navegador (que trava a
// página e exige clique a cada mensagem). Some sozinho; erros ficam mais
// tempo. Passar o mouse por cima pausa, e o texto pode ser selecionado e
// copiado. Confirmações continuam com confirm(), porque precisam bloquear.
function avisar(mensagem, tipo, opcoes) {
    const texto = String(mensagem ?? '');
    const ehErro = tipo === 'erro' || (!tipo && /^(erro|falha|não foi possível|nao foi possivel)|erro ao|falhou/i.test(texto));
    let pilha = document.getElementById('avisosCrm');
    if (!pilha) {
        pilha = document.createElement('div');
        pilha.id = 'avisosCrm';
        pilha.className = 'avisos-crm';
        pilha.setAttribute('aria-live', 'polite');
        document.body.appendChild(pilha);
    }
    while (pilha.children.length >= 4) pilha.firstElementChild.remove();
    const aviso = document.createElement('div');
    aviso.className = 'aviso-crm' + (ehErro ? ' aviso-crm-erro' : '');
    aviso.setAttribute('role', ehErro ? 'alert' : 'status');
    const corpo = document.createElement('div');
    corpo.className = 'aviso-crm-texto';
    corpo.textContent = texto;
    const fechar = document.createElement('button');
    fechar.type = 'button';
    fechar.className = 'aviso-crm-fechar';
    fechar.setAttribute('aria-label', 'Fechar aviso');
    fechar.textContent = '×';
    aviso.append(corpo);
    if (opcoes && opcoes.acao && typeof opcoes.acao.executar === 'function') {
        const botaoAcao = document.createElement('button');
        botaoAcao.type = 'button';
        botaoAcao.className = 'aviso-crm-acao';
        botaoAcao.textContent = opcoes.acao.rotulo || 'Desfazer';
        botaoAcao.addEventListener('click', () => { aviso.remove(); opcoes.acao.executar(); });
        aviso.append(botaoAcao);
    }
    aviso.append(fechar);
    pilha.appendChild(aviso);
    const duracao = Math.min(30000, (ehErro ? 9000 : 5000) + texto.length * 50);
    let timer = setTimeout(() => aviso.remove(), duracao);
    fechar.addEventListener('click', () => { clearTimeout(timer); aviso.remove(); });
    aviso.addEventListener('mouseenter', () => clearTimeout(timer));
    aviso.addEventListener('mouseleave', () => { clearTimeout(timer); timer = setTimeout(() => aviso.remove(), 4000); });
}

// Bibliotecas pesadas carregadas só quando usadas (antes vinham em toda
// abertura do CRM: ~230 KB comprimidos e quase 1 MB de JS para interpretar,
// mesmo para quem nunca exporta Excel nem importa planilha).
const BIBLIOTECAS_SOB_DEMANDA = {
    xlsx: { global: 'XLSX', url: 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js' },
    papa: { global: 'Papa', url: 'https://cdnjs.cloudflare.com/ajax/libs/PapaParse/5.4.1/papaparse.min.js' },
    jszip: { global: 'JSZip', url: 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js' },
};
const _carregandoBiblioteca = {};
function garantirBiblioteca(nome) {
    const lib = BIBLIOTECAS_SOB_DEMANDA[nome];
    if (!lib) return Promise.reject(new Error('Biblioteca desconhecida: ' + nome));
    if (window[lib.global]) return Promise.resolve(window[lib.global]);
    if (!_carregandoBiblioteca[nome]) {
        _carregandoBiblioteca[nome] = new Promise((resolve, reject) => {
            const el = document.createElement('script');
            el.src = lib.url;
            el.onload = () => resolve(window[lib.global]);
            el.onerror = () => { delete _carregandoBiblioteca[nome]; reject(new Error('Não foi possível carregar ' + nome + '. Confira a internet e tente de novo.')); };
            document.head.appendChild(el);
        });
    }
    return _carregandoBiblioteca[nome];
}

// Data de hoje (AAAA-MM-DD) no fuso de Brasília. toISOString() usa o horário
// de Londres: depois das 21h já seria "amanhã" (lembrete virando "Ligar Hoje"
// na véspera, matrícula das 22h do dia 31 caindo no mês seguinte).
function hojeISOBrasilia() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

// Argumento de texto seguro para um handler inline (onclick="fn(${argJs(x)})").
// Use SEM aspas em volta. escapeHTML sozinho não basta dentro de onclick: o
// navegador desfaz &#39; em ' antes de rodar o JS, e um nome como
// x');avisar(1);// executaria código. Aqui o valor vira uma string JSON
// (aspas duplas) e só depois é escapado para o atributo.
function argJs(valor) {
    return escapeHTML(JSON.stringify(String(valor ?? '')));
}

// Normaliza texto que vem cru da planilha (tudo maiúsculo, tudo minúsculo,
// mistura, às vezes com "_" no lugar de espaço — ex: "Pode_me_contactar")
// pro mesmo padrão de escrita das tags do sistema: Title Case, preposições
// comuns em minúsculo (menos na primeira palavra). Usado no Status da
// gaveta — puramente de exibição, não muda o valor guardado.
const PALAVRAS_MINUSCULAS_TITULO = ['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'a', 'o', 'com', 'pra', 'para'];
// Subtítulo da gaveta do lead — pedido do usuário (2026-09-11): mostrar a
// filial junto (nem sempre é óbvio de qual filial é o lead, sobretudo
// numa busca global) e, quando o lead tem `matricula_mercurio` gravado
// (aluno Ativo real, ou já matriculado via a tela de Turma), usar a
// MATRÍCULA REAL do Mercúrio em vez do ID sintético do CRM (900000000+
// etc.) — mais reconhecível pra quem trabalha direto com o Mercúrio.
function formatarIdentificadorLead(lead) {
    return lead.matricula_mercurio ? `Matrícula: ${lead.matricula_mercurio}` : `ID: ${lead.pessoaIdentificador}`;
}
function montarSubtituloDrawer(lead) {
    return `${formatarIdentificadorLead(lead)} | ${lead.filial || filialAtual} | ${lead.pessoaEmail || 'Sem e-mail'}`;
}

function formatarTextoPadrao(texto) {
    const t = String(texto || '').trim();
    if (!t) return '';
    return t.toLowerCase().replace(/_/g, ' ').split(/\s+/).map((palavra, i) => {
        if (i > 0 && PALAVRAS_MINUSCULAS_TITULO.includes(palavra)) return palavra;
        return palavra.charAt(0).toUpperCase() + palavra.slice(1);
    }).join(' ');
}

// Só o primeiro nome, formatado (nem tudo maiúsculo, nem tudo minúsculo)
// — o nome do lead às vezes chega em CAIXA ALTA das planilhas (Ativos/
// Inativos/Ulisses/Mercúrio). Usado em convites de WhatsApp e no
// preenchimento automático de templates — é só exibição, nunca muda o
// valor guardado no banco.
function primeiroNomeFormatado(nomeCompleto) {
    const primeiro = String(nomeCompleto || '').trim().split(/\s+/)[0] || '';
    if (!primeiro) return '';
    return primeiro.charAt(0).toUpperCase() + primeiro.slice(1).toLowerCase();
}

// Pedido do usuário (2026-09-17): "como prefere ser chamado" — pra quem
// não gosta de um dos nomes do cadastro (ou nome social/situação
// parecida). Usado em qualquer {nome} automático (convites de WhatsApp,
// preencherValorAutomatico() em js/whatsapp.js) NO LUGAR do primeiro nome
// — preenchido = vence; vazio = comportamento de sempre.
function nomeParaChamar(lead) {
    const preferido = lead && lead.como_prefere_ser_chamado ? String(lead.como_prefere_ser_chamado).trim() : '';
    return preferido || primeiroNomeFormatado(lead ? lead.pessoaNome : '');
}

// Gavetas colapsáveis da ficha do lead (Eventos/Como Abordar/Resumo/
// Lembrete/Tags/Contato/Histórico). Estado É por abertura de gaveta, não
// persiste entre leads — cada abrirGaveta() recalcula os padrões do zero:
// tudo fechado, exceto Contato, que abre sozinho quando falta telefone ou
// e-mail (pra chamar atenção pra um cadastro incompleto sem precisar clicar).
const SECOES_GAVETA_LEAD = ['eventos', 'abordagem', 'resumo', 'ultimoContato', 'lembrete', 'tags', 'contato', 'vinculo', 'historico'];
let gavetaLeadAberta = {};

function aplicarEstadoGavetasLead() {
    SECOES_GAVETA_LEAD.forEach(secao => {
        const body = document.getElementById(`drawer-gaveta-body-${secao}`);
        const seta = document.getElementById(`drawer-gaveta-seta-${secao}`);
        if (!body) return;
        const aberta = !!gavetaLeadAberta[secao];
        body.style.display = aberta ? 'block' : 'none';
        if (seta) {
            seta.classList.toggle('fa-chevron-down', aberta);
            seta.classList.toggle('fa-chevron-right', !aberta);
        }
    });
}

function toggleGavetaLead(secao) {
    gavetaLeadAberta[secao] = !gavetaLeadAberta[secao];
    aplicarEstadoGavetasLead();
}

function abrirGaveta(id, opcoes = {}) {
    currentLeadId = id;
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
    if (!lead) return;

    const temTelefone = !!(lead.pessoaTelefoneDDD && String(lead.pessoaTelefoneDDD).trim()) && !!(lead.pessoaTelefoneNumero && String(lead.pessoaTelefoneNumero).trim());
    const temEmail = !!(lead.pessoaEmail && String(lead.pessoaEmail).trim());
    gavetaLeadAberta = {
        eventos: true, // aberta por padrão (pedido do usuário, 2026-09-14) — ver de cara em quais eventos futuros o lead está inscrito
        abordagem: false,
        resumo: false,
        ultimoContato: false,
        lembrete: false,
        tags: true, // aberta por padrão (pedido do usuário) — ver as características/tags do lead de cara, sem precisar clicar
        contato: !temTelefone || !temEmail,
        vinculo: false,
        historico: false,
    };

    // Pedido do usuário (2026-09-17): quando tem "como prefere ser
    // chamado" preenchido, mostra logo no topo da gaveta — sem precisar
    // abrir a gaveta "Contato" pra descobrir antes de ligar/mandar mensagem.
    document.getElementById('drawer-name').innerText = lead.como_prefere_ser_chamado
        ? `${lead.pessoaNome} (chamar de "${lead.como_prefere_ser_chamado}")`
        : lead.pessoaNome;
    document.getElementById('drawer-subtitle').innerText = montarSubtituloDrawer(lead);
    document.getElementById('drawer-chat-header').innerText = `${lead.pessoaNome} (${lead.pessoaTelefoneDDD || ''} ${lead.pessoaTelefoneNumero || ''})`;
    if (typeof atualizarBotaoRoboWpp === 'function') atualizarBotaoRoboWpp(lead.pessoaIdentificador, 'drawerRoboBtn');

    document.getElementById('drawer-como-prefere-chamado').value = lead.como_prefere_ser_chamado || '';
    document.getElementById('drawer-tel-ddd').value = lead.pessoaTelefoneDDD || '';
    document.getElementById('drawer-tel-numero').value = lead.pessoaTelefoneNumero || '';
    document.getElementById('drawer-email').value = lead.pessoaEmail || '';
    document.getElementById('drawer-data-nascimento').value = lead.data_nascimento || '';
    mostrarAvisoContatoMercurio(lead);

    // CIDADE/UF — capturado pelo scraper do Mercúrio (ENDEREÇOS/
    // Aniversariantes), só leitura; bloco só aparece se tiver algum dado.
    const blocoCidade = document.getElementById('drawer-cidade-bloco');
    if (blocoCidade) {
        const temCidade = lead.cidade && String(lead.cidade).trim() !== '';
        const temUf = lead.uf && String(lead.uf).trim() !== '';
        if (temCidade || temUf) {
            document.getElementById('drawer-cidade-uf').innerText = [lead.cidade, lead.uf].filter(Boolean).join(' - ');
            blocoCidade.style.display = 'block';
        } else {
            blocoCidade.style.display = 'none';
        }
    }

    // PROFISSÃO — capturado pelo scraper do Mercúrio (aba PESSOAIS), só leitura.
    const blocoProfissao = document.getElementById('drawer-profissao-bloco');
    if (blocoProfissao) {
        const temProfissao = lead.profissao && String(lead.profissao).trim() !== '';
        if (temProfissao) {
            document.getElementById('drawer-profissao').innerText = lead.profissao;
            blocoProfissao.style.display = 'block';
        } else {
            blocoProfissao.style.display = 'none';
        }
    }

    document.getElementById('drawer-lembrete-data').value = lead.lembrete_em || '';
    document.getElementById('drawer-lembrete-nota').value = lead.lembrete_nota || '';
    document.getElementById('drawer-lembrete-limpar').style.display = lead.lembrete_em ? 'inline-flex' : 'none';

    const eventos = (lead.eventoNome || "Sem registro").split(' | ');
    const datas = (lead.eventoData || "").split(' | ');
    let historyHTML = '';
    for (let i = 0; i < eventos.length; i++) {
        if (eventos[i].trim() !== "") historyHTML += `<li><strong>${escapeHTML(eventos[i])}</strong> <br><span style="color:#94a3b8">${escapeHTML(datas[i] || '')}</span></li>`;
    }
    document.getElementById('drawer-history').innerHTML = historyHTML;

    const blocoStatus = document.getElementById('drawer-status-bloco');
    if (blocoStatus) {
        const temStatus = lead.pessoaStatus && String(lead.pessoaStatus).trim() !== '';
        if (temStatus) {
            document.getElementById('drawer-status').innerText = formatarTextoPadrao(lead.pessoaStatus);
            blocoStatus.style.display = 'block';
        } else {
            blocoStatus.style.display = 'none';
        }
    }

    const blocoMotivo = document.getElementById('drawer-motivo-bloco');
    if (blocoMotivo) {
        // Mostra o bloco pra qualquer Inativo, mesmo sem motivo/data
        // registrados na planilha — nesse caso mostra "Não informado" em
        // vez de esconder o bloco inteiro (diferente de "sem dado" silencioso).
        const tagsLead = parseTags(lead.tags).map(t => t.trim());
        const ehInativo = tagsLead.includes('Inativo') || tagsLead.includes('Ex-Aluno (Inativo)');
        if (ehInativo) {
            const temMotivo = lead.motivo_saida && String(lead.motivo_saida).trim() !== '';
            const temDataSaida = lead.data_saida && String(lead.data_saida).trim() !== '';
            document.getElementById('drawer-motivo-saida').innerText = temMotivo ? lead.motivo_saida : 'Não informado';
            document.getElementById('drawer-data-saida').innerText = temDataSaida ? lead.data_saida : 'Não informada';
            blocoMotivo.style.display = 'block';
        } else {
            blocoMotivo.style.display = 'none';
        }
    }

    // Motivo da Perda: só pra quem foi movido pra uma coluna "Perdido"/
    // "Lixeira" (registrarMotivoPerda() acima) — mesmo padrão de exibição
    // do bloco "Saída (Inativo)" logo acima.
    const blocoPerda = document.getElementById('drawer-perda-bloco');
    if (blocoPerda) {
        const ehPerdido = parseTags(lead.tags).map(t => t.trim()).includes('Perdido');
        if (ehPerdido) {
            const temMotivoPerda = lead.motivo_perda && String(lead.motivo_perda).trim() !== '';
            const temDataPerda = lead.data_perda && String(lead.data_perda).trim() !== '';
            document.getElementById('drawer-motivo-perda').innerText = temMotivoPerda ? lead.motivo_perda : 'Não informado';
            document.getElementById('drawer-data-perda').innerText = temDataPerda ? lead.data_perda : 'Não informada';
            blocoPerda.style.display = 'block';
        } else {
            blocoPerda.style.display = 'none';
        }
    }

    // FILIAL — endereço/mensalidade da filial DESTE lead (não a filial
    // selecionada no topbar, embora na prática sejam sempre a mesma coisa
    // hoje — usar lead.filial deixa certo mesmo se um dia a gaveta puder
    // abrir um lead de outra filial via busca global).
    const blocoFilialInfo = document.getElementById('drawer-filial-bloco');
    if (blocoFilialInfo) {
        const filialDoLead = (filiaisDisponiveis || []).find(f => f.nome === lead.filial);
        const partesFilial = [];
        if (filialDoLead && filialDoLead.endereco) partesFilial.push(`<i class="fa-solid fa-location-dot"></i> ${escapeHTML(filialDoLead.endereco)}`);
        if (filialDoLead && filialDoLead.valor_mensalidade != null) partesFilial.push(`<i class="fa-solid fa-sack-dollar"></i> Contribuição mensal: R$ ${Number(filialDoLead.valor_mensalidade).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`);
        if (partesFilial.length > 0) {
            document.getElementById('drawer-filial-info').innerHTML = partesFilial.join('<br>');
            blocoFilialInfo.style.display = 'block';
        } else {
            blocoFilialInfo.style.display = 'none';
        }
    }

    if (typeof renderizarAcompanhamento === 'function') renderizarAcompanhamento(lead);
    renderAISummary();
    renderAbordagemSugerida();
    renderUltimoContato();
    renderDrawerTags();
    aplicarEstadoGavetasLead();
    carregarVinculoFamiliar(id);
    if (typeof carregarEventosDoLead === 'function') carregarEventosDoLead(id);

    // Botão "Nova Turma" (js/whatsapp.js) — só pra Ativos, pedido do
    // usuário (2026-09-19): mandar pro ALUNO ATIVO foto+link da próxima
    // Abertura de Turma da PRÓPRIA filial, pronta pra ele encaminhar pros
    // contatos/grupos dele. Não pré-verifica se existe uma Abertura de
    // Turma cadastrada (isso o próprio clique resolve, sem precisar de
    // outra consulta só pra decidir se mostra o botão) — só filtra por tag.
    const btnAberturaTurma = document.getElementById('btnConviteAberturaTurma');
    if (btnAberturaTurma) {
        const tagsLeadAtivo = parseTags(lead.tags).map(t => t.trim());
        const ehAtivoParaConvite = tagsLeadAtivo.some(ehTagAtivo);
        btnAberturaTurma.style.display = ehAtivoParaConvite ? 'inline-flex' : 'none';
    }

    if (typeof chatDrawer !== 'undefined') chatDrawer.abrir(id, opcoes.templateWhatsapp || null);
    // Abrir a conversa pela gaveta também conta como "leu" pra fins do
    // indicador de não-lida do WhatsApp Unificado (js/whatsapp.js) — sem
    // isso, um lead falado só por aqui continuaria aparecendo "não lido"
    // na aba WhatsApp.
    if (typeof marcarConversaLidaWpp === 'function') marcarConversaLidaWpp(id);
    document.getElementById('leadDrawer').classList.add('open');
    document.getElementById('overlay').classList.add('active');
}
function fecharGaveta() {
    currentLeadId = null;
    if (typeof mostrarPainelGaveta === 'function') mostrarPainelGaveta('ficha');
    limparDestaqueCard();
    if (typeof fecharFormConvidarEventoNaGaveta === 'function') fecharFormConvidarEventoNaGaveta();
    if (typeof chatDrawer !== 'undefined') chatDrawer.fechar();
    document.getElementById('leadDrawer').classList.remove('open');
    document.getElementById('overlay').classList.remove('active');
}

// ==========================================
// RADAR DE ACOMPANHANTES (vínculo familiar)
// ==========================================
// Grupo de N pessoas (cônjuge, amigos, quem veio junto) — implementado com
// UMA coluna em leads_inscricoes (grupo_familiar_id, uuid,
// migracao_vinculo_familiar.sql) em vez de tabela própria: todo lead com o
// MESMO valor faz parte do mesmo grupo, mesmo padrão já usado por
// eventos.grupo_evento_id (eventos multi-filial). Um lead pertence a NO
// MÁXIMO 1 grupo por vez. Objetivo: quando o SDR percebe que dois leads se
// conhecem, vincula os dois — a partir daí, abrir a ficha de qualquer um
// mostra os outros do grupo, pra abordagem e retenção em conjunto
// (conversão e permanência aumentam quando as pessoas estudam
// acompanhadas).
async function carregarVinculoFamiliar(id) {
    const container = document.getElementById('drawer-vinculo-lista');
    if (!container) return;
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(id));
    if (!lead || !lead.grupo_familiar_id) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhum vínculo ainda.</p>';
        return;
    }

    container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);"><i class="fa-solid fa-circle-notch fa-spin"></i> Carregando...</p>';
    const { data, error } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador, pessoaNome, pessoaTelefoneDDD, pessoaTelefoneNumero')
        .eq('grupo_familiar_id', lead.grupo_familiar_id)
        .neq('pessoaIdentificador', id);

    if (error) { container.innerHTML = `<p style="font-size:12px; color:#dc2626;">Erro ao carregar vínculo: ${escapeHTML(error.message)}</p>`; return; }

    if (!data || data.length === 0) {
        container.innerHTML = '<p style="font-size:12px; color:var(--text-muted);">Nenhum vínculo ainda.</p>';
        return;
    }

    container.innerHTML = data.map(m => `
        <div class="info-box" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
            <span style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${m.pessoaIdentificador}')"><i class="fa-solid fa-user"></i> ${escapeHTML(m.pessoaNome)} <span style="color:var(--text-muted); font-size:11px;">(${escapeHTML(m.pessoaTelefoneDDD || '')} ${escapeHTML(m.pessoaTelefoneNumero || 'sem tel.')})</span></span>
            <button class="icon-btn danger" title="Remover do vínculo" onclick="removerDoGrupoFamiliar('${m.pessoaIdentificador}')"><i class="fa-solid fa-link-slash"></i></button>
        </div>
    `).join('');
}

function abrirBuscaVinculoFamiliar() {
    gavetaLeadAberta.vinculo = true;
    aplicarEstadoGavetasLead();
    const form = document.getElementById('drawer-vinculo-busca-form');
    const input = document.getElementById('drawer-vinculo-busca-input');
    const resultados = document.getElementById('drawer-vinculo-busca-resultados');
    if (form) form.style.display = 'flex';
    if (input) { input.value = ''; input.focus(); }
    if (resultados) resultados.innerHTML = '';
}
function fecharBuscaVinculoFamiliar() {
    const form = document.getElementById('drawer-vinculo-busca-form');
    if (form) form.style.display = 'none';
}

let debounceVinculoFamiliar = null;
function buscarLeadParaVinculoFamiliar() {
    clearTimeout(debounceVinculoFamiliar);
    debounceVinculoFamiliar = setTimeout(async () => {
        const input = document.getElementById('drawer-vinculo-busca-input');
        const resultados = document.getElementById('drawer-vinculo-busca-resultados');
        if (!input || !resultados) return;
        const termo = input.value.trim();
        if (termo.length < 2) { resultados.innerHTML = ''; return; }

        const termoSeguro = termo.replace(/[,()"\\]/g, ' '); // escapa vírgula (separador do .or() do PostgREST)
        const { data, error } = await window.supabaseClient
            .from(NOME_TABELA)
            .select('pessoaIdentificador, pessoaNome, pessoaTelefoneDDD, pessoaTelefoneNumero')
            .eq('filial', filialAtual)
            .neq('pessoaIdentificador', currentLeadId)
            .or(`pessoaNome.ilike.%${termoSeguro}%,pessoaTelefoneNumero.ilike.%${termoSeguro}%`)
            .limit(10);

        if (error) { resultados.innerHTML = `<p style="font-size:11px; color:#dc2626;">Erro: ${escapeHTML(error.message)}</p>`; return; }
        if (!data || data.length === 0) { resultados.innerHTML = '<p style="font-size:11px; color:var(--text-muted);">Nenhum lead encontrado.</p>'; return; }

        resultados.innerHTML = data.map(r => `
            <div class="info-box" style="cursor:pointer; margin-bottom:4px;" onclick="vincularLeadFamiliar('${r.pessoaIdentificador}')">
                <i class="fa-solid fa-user-plus"></i> ${escapeHTML(r.pessoaNome)} <span style="color:var(--text-muted); font-size:11px;">(${escapeHTML(r.pessoaTelefoneDDD || '')} ${escapeHTML(r.pessoaTelefoneNumero || 'sem tel.')})</span>
            </div>
        `).join('');
    }, 300);
}

async function vincularLeadFamiliar(idAlvo) {
    const leadAtual = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (!leadAtual) return;

    const { data: alvo, error: erroAlvo } = await window.supabaseClient
        .from(NOME_TABELA).select('grupo_familiar_id, pessoaNome').eq('pessoaIdentificador', idAlvo).single();
    if (erroAlvo) { avisar('Erro ao buscar lead: ' + erroAlvo.message); return; }

    let grupoId = leadAtual.grupo_familiar_id;
    if (alvo.grupo_familiar_id && alvo.grupo_familiar_id !== leadAtual.grupo_familiar_id) {
        if (leadAtual.grupo_familiar_id) {
            // os dois já têm grupos DIFERENTES — fundir os dois grupos inteiros
            // não é trivial (pode ter várias pessoas de cada lado); o grupo do
            // lead que está com a ficha aberta "vence", e só essa pessoa entra.
            if (!confirm(`"${alvo.pessoaNome}" já faz parte de outro vínculo familiar. Mover essa pessoa para o vínculo deste lead?`)) return;
        } else {
            grupoId = alvo.grupo_familiar_id; // o lead atual entra no grupo já existente do alvo
        }
    }
    if (!grupoId) grupoId = crypto.randomUUID(); // nenhum dos dois tinha grupo ainda

    const { error } = await window.supabaseClient
        .from(NOME_TABELA).update({ grupo_familiar_id: grupoId }).in('pessoaIdentificador', [String(currentLeadId), String(idAlvo)]);
    if (error) { avisar('Erro ao vincular: ' + error.message); return; }

    leadAtual.grupo_familiar_id = grupoId;
    fecharBuscaVinculoFamiliar();
    carregarVinculoFamiliar(currentLeadId);
}

async function removerDoGrupoFamiliar(idMembro) {
    if (!confirm('Remover essa pessoa do vínculo familiar?')) return;
    const { error } = await window.supabaseClient
        .from(NOME_TABELA).update({ grupo_familiar_id: null }).eq('pessoaIdentificador', idMembro);
    if (error) { avisar('Erro ao remover: ' + error.message); return; }

    const membro = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(idMembro));
    if (membro) membro.grupo_familiar_id = null;
    carregarVinculoFamiliar(currentLeadId);
}

// Escapa o texto e, dentro dele, destaca "@Nome" — pedido do usuário
// (2026-09-30): "crie uma forma de mencionar outros perfis de usuários lá
// no resumo". `nomesUsuariosAtivos` (js/acesso.js, carregado no boot) é a
// lista de nomes válidos pra menção — @palavra que não bate com ninguém
// fica como texto normal (não vira menção "fantasma").
// Bug de segurança evitado (não era um bug relatado, achado revisando):
// a versão anterior desta função jogava `lead.resumo_ia` direto no
// innerHTML, SEM escapeHTML — um texto digitado com `<script>`/tags HTML
// executaria no navegador de quem abrisse esse lead depois. Corrigido
// escapando sempre antes de destacar.
function renderizarResumoComMencoes(texto) {
    let escapado = escapeHTML(texto || '');
    const nomes = typeof nomesUsuariosAtivos !== 'undefined' ? nomesUsuariosAtivos : [];
    nomes.forEach(nome => {
        const nomeEscapado = escapeHTML(nome).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp('@' + nomeEscapado + '(?!\\w)', 'g');
        escapado = escapado.replace(re, `<span class="mencao-usuario">@${escapeHTML(nome)}</span>`);
    });
    return escapado.replace(/\n/g, '<br>');
}
function renderAISummary() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    document.getElementById('drawer-ai-summary').innerHTML = lead.resumo_ia
        ? renderizarResumoComMencoes(lead.resumo_ia)
        : "Nenhum resumo adicionado.";
    const sugestaoBox = document.getElementById('drawer-resumo-sugestao-ia');
    if (sugestaoBox) sugestaoBox.innerHTML = '';
}
function editarResumoIA() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    document.getElementById('drawer-ai-summary').innerHTML = `
        <textarea id="ai-summary-input" style="width: 100%; height: 80px; padding: 8px; border: 1px solid #8b5cf6; border-radius: 6px; font-size: 11px; outline: none; font-family: inherit;" placeholder="Dica: use @Nome pra mencionar alguém da equipe">${escapeHTML(lead.resumo_ia || "")}</textarea>
        <div style="text-align: right; margin-top: 8px;">
            <button style="background: #8b5cf6; color: white; border: none; padding: 6px 12px; border-radius: 4px; font-size: 10px; cursor: pointer; font-weight: 600;" onclick="salvarResumoIA()">
                <i class="fa-solid fa-floppy-disk"></i> Salvar no Banco
            </button>
        </div>
    `;
    gavetaLeadAberta.resumo = true;
    aplicarEstadoGavetasLead();
}
// Menções (@usuário) — pedido do usuário (2026-09-30). Só notifica nomes
// que são NOVOS no texto (não estavam na versão anterior do resumo) —
// evita renotificar a cada pequena edição que mantém a mesma menção.
async function registrarMencoesResumo(leadId, leadNome, textoAntigo, textoNovo) {
    const nomes = typeof nomesUsuariosAtivos !== 'undefined' ? nomesUsuariosAtivos : [];
    if (nomes.length === 0) return;
    const autor = typeof obterNomeAtendente === 'function' ? obterNomeAtendente() : '';
    const mencionadosAntes = new Set(nomes.filter(n => textoAntigo.includes('@' + n)));
    const mencionadosAgora = nomes.filter(n => textoNovo.includes('@' + n) && !mencionadosAntes.has(n));
    if (mencionadosAgora.length === 0) return;

    const linhas = mencionadosAgora.map(usuario_mencionado => ({
        pessoaIdentificador: String(leadId),
        lead_nome: leadNome || null,
        usuario_mencionado,
        autor: autor || null,
        trecho: textoNovo.slice(0, 200),
    }));
    await window.supabaseClient.from('mencoes_resumo').insert(linhas);
}
async function salvarResumoIA() {
    const newText = document.getElementById('ai-summary-input').value;
    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    const textoAntigo = leadsAtuais[leadIndex].resumo_ia || '';
    const atualizadoAntes = leadsAtuais[leadIndex].resumo_ia_atualizado_em;
    const pessoaId = String(currentLeadId);
    const agora = new Date().toISOString();
    leadsAtuais[leadIndex].resumo_ia = newText;
    leadsAtuais[leadIndex].resumo_ia_atualizado_em = agora;
    renderAISummary();

    // resumo_ia_atualizado_em — base do "Convidar (API) — Prioridade
    // Inteligente" (ver js/whatsapp.js): um resumo mais novo que a última
    // mensagem da conversa é considerado "fresco", economizando 1 leitura
    // por IA na hora de montar a fila de prioridade.
    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ resumo_ia: newText, resumo_ia_atualizado_em: agora })
        .eq('pessoaIdentificador', pessoaId);
    if (error) {
        // Antes a tela mostrava o texto como salvo mesmo quando o banco
        // recusava, e ele sumia na próxima recarga.
        const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === pessoaId);
        if (l) { l.resumo_ia = textoAntigo; l.resumo_ia_atualizado_em = atualizadoAntes; }
        if (String(currentLeadId) === pessoaId) {
            renderAISummary();
            if (typeof editarResumoIA === 'function') { editarResumoIA(); const campo = document.getElementById('ai-summary-input'); if (campo) campo.value = newText; }
        }
        avisar('Não foi possível salvar o resumo: ' + error.message + '\nO texto continua no campo para você tentar de novo.', 'erro');
        return;
    }

    registrarMencoesResumo(pessoaId, leadsAtuais[leadIndex].pessoaNome, textoAntigo, newText)
        .catch(e => console.warn('Erro ao registrar menções:', e.message));
}

// "Sugerir com IA" (pedido do usuário, 2026-09-30) — NUNCA salva sozinho:
// só mostra a sugestão (complemento, ou resumo do zero se ainda vazio)
// pra equipe decidir se usa. Reaproveita as últimas mensagens de
// WhatsApp já gravadas (mesma tabela do chat, sem depender do chat estar
// aberto) pra dar contexto real à IA — a Edge Function em si nunca
// consulta o banco (mesmo padrão de ia-recomendar-contatos).
async function sugerirComplementoResumoIA() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (!lead) return;
    const box = document.getElementById('drawer-resumo-sugestao-ia');
    if (box) box.innerHTML = '<div style="font-size:11px; color:var(--text-muted); margin-top:6px;"><i class="fa-solid fa-spinner fa-spin"></i> Pensando...</div>';

    const { data: msgs } = await window.supabaseClient
        .from('mensagens_whatsapp')
        .select('direcao, corpo_texto')
        .eq('pessoaIdentificador', currentLeadId)
        .not('corpo_texto', 'is', null)
        .order('criado_em', { ascending: false })
        .limit(10);
    const mensagens = (msgs || []).reverse().map(m => ({ direcao: m.direcao, texto: m.corpo_texto }));

    const { data, error } = await window.supabaseClient.functions.invoke('ia-sugerir-resumo', {
        body: { nomeLead: lead.pessoaNome, resumoAtual: lead.resumo_ia || '', mensagens }
    });

    if (error || !data || data.ok === false) {
        if (box) box.innerHTML = `<div style="font-size:11px; color:#b91c1c; margin-top:6px;">Não consegui gerar uma sugestão: ${escapeHTML((data && data.erro) || (error && error.message) || 'erro desconhecido')}</div>`;
        return;
    }
    if (!data.sugestao) {
        if (box) box.innerHTML = '<div style="font-size:11px; color:var(--text-muted); margin-top:6px;">A IA não encontrou nada de novo pra acrescentar (ou não há mensagens de WhatsApp suficientes).</div>';
        return;
    }
    if (box) {
        box.innerHTML = `
            <div style="margin-top:8px; padding:8px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:6px; font-size:11px;">
                <div style="font-weight:600; color:#1d4ed8; margin-bottom:4px;"><i class="fa-solid fa-wand-magic-sparkles"></i> Sugestão da IA</div>
                <div style="color:#334155; white-space:pre-line;">${escapeHTML(data.sugestao)}</div>
                <div style="text-align:right; margin-top:6px; display:flex; gap:6px; justify-content:flex-end;">
                    <button class="btn-add-tag" onclick="usarSugestaoResumoIA(${JSON.stringify(data.sugestao)})">Usar esta sugestão</button>
                    <button class="btn-add-tag" onclick="document.getElementById('drawer-resumo-sugestao-ia').innerHTML=''">Descartar</button>
                </div>
            </div>
        `;
    }
}
function usarSugestaoResumoIA(sugestao) {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    const textoBase = (lead.resumo_ia || '').trim();
    editarResumoIA();
    const textarea = document.getElementById('ai-summary-input');
    if (textarea) textarea.value = textoBase ? `${textoBase}\n\n${sugestao}` : sugestao;
    const box = document.getElementById('drawer-resumo-sugestao-ia');
    if (box) box.innerHTML = '';
}

// "Último Contato" (pedido do usuário, 2026-09-30) — ver
// migracao_whatsapp_snooze_fila_ultimo_contato.sql. Carimbado sozinho a
// cada envio real de WhatsApp (whatsapp-send); este botão cobre contato
// por FORA do WhatsApp.
function renderUltimoContato() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    const box = document.getElementById('drawer-ultimo-contato');
    if (!lead || !box) return;
    if (!lead.ultimo_contato_em) { box.innerHTML = '<span style="color:var(--text-muted);">Nenhum contato registrado ainda.</span>'; return; }
    const data = new Date(lead.ultimo_contato_em);
    box.innerHTML = `Último contato: <strong>${data.toLocaleDateString('pt-BR')} às ${data.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</strong>`;
}
async function registrarContatoManual() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (!lead) return;
    if (!confirm(`Marcar hoje como último contato com "${lead.pessoaNome}"? (use pra ligação/contato presencial — o WhatsApp já marca isso sozinho a cada envio)`)) return;
    const agora = new Date().toISOString();
    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ ultimo_contato_em: agora })
        .eq('pessoaIdentificador', currentLeadId);
    if (error) { avisar('Erro ao registrar: ' + error.message); return; }
    lead.ultimo_contato_em = agora;
    renderUltimoContato();
    gavetaLeadAberta.ultimoContato = true;
    aplicarEstadoGavetasLead();
    if (typeof registrarLogAtividade === 'function') {
        registrarLogAtividade('contato_manual_registrado', { pessoaIds: [String(currentLeadId)] });
    }
}

// "Enviar pro Chefe" — pedido explícito do time de SDR: avisar o
// chefe de filial/professor responsável sobre um lead específico que
// merece mais atenção, mandando o Resumo da Conversa (IA) já escrito
// (de propósito NÃO gera nada novo por IA aqui — "de forma simples",
// só reaproveita o texto que já existe no campo). Passa pela mesma
// Edge Function usada pelo aviso de aniversário (whatsapp-notificar-
// chefe-filial) — o número do chefe nunca é exposto ao navegador, só
// resolvido no servidor a partir da filial.
async function enviarResumoParaChefeFilial() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (!lead) return;
    const resumo = (lead.resumo_ia || '').trim();
    if (!resumo) { avisar('Este lead ainda não tem um Resumo da Conversa (IA) preenchido — escreva algo em "Editar" antes de enviar.'); return; }
    if (!confirm(`Enviar o resumo de "${lead.pessoaNome}" pro WhatsApp do chefe da filial "${lead.filial}"?`)) return;

    const nomeAtendente = typeof obterNomeAtendente === 'function' ? obterNomeAtendente() : '';
    // O servidor monta o texto a partir do resumo gravado (não aceita texto
    // livre vindo do navegador). Salve o resumo antes de enviar.
    const { data, error } = await window.supabaseClient.functions.invoke('whatsapp-notificar-chefe-filial', {
        body: { pessoaIdentificador: String(lead.pessoaIdentificador), enviadoPor: nomeAtendente || '' }
    });

    if (error || (data && data.ok === false)) {
        const motivo = (data && data.erro === 'chefe_sem_numero')
            ? 'Essa filial ainda não tem o WhatsApp do chefe cadastrado (botão de engrenagem > Gerenciar Filiais).'
            : ((data && data.detalhe && data.detalhe.message) || (error && error.message) || 'erro desconhecido');
        avisar('Não consegui enviar: ' + motivo);
        return;
    }
    avisar('Resumo enviado pro chefe da filial!');
}

// Resumo SEMANAL (agregado) pro chefe de filial — pedido do usuário pra
// substituir/complementar o resumo individual acima: "mandar o resumo do
// trabalho da semana, apontando quais os leads foram contatados, e qual
// o resultado de cada contato". Botão manual na aba Relatórios; a mesma
// Edge Function (resumo-semanal-chefe) também roda sozinha, por
// pg_cron, uma vez por semana pra TODAS as filiais (ver CLAUDE.md).
async function enviarResumoSemanalChefe() {
    if (!filialAtual) return;
    if (!confirm(`Montar e enviar o resumo semanal (últimos 7 dias) pro WhatsApp do chefe da filial "${filialAtual}"?`)) return;

    const { data, error } = await window.supabaseClient.functions.invoke('resumo-semanal-chefe', {
        body: { filial: filialAtual }
    });

    if (error) { avisar('Erro ao enviar: ' + error.message); return; }
    const resultado = data && data.resultados && data.resultados[filialAtual];
    if (!resultado) { avisar('Não obtive resposta clara — veja o console.'); console.error(data); return; }
    if (resultado.semAtividade) { avisar('Nenhum lead foi tocado (mover/tag/mesclar) nesta filial nos últimos 7 dias — nada pra resumir.'); return; }
    if (resultado.ok === false) {
        const motivo = resultado.erro === 'chefe_sem_numero'
            ? 'Essa filial ainda não tem o WhatsApp do chefe cadastrado (botão de engrenagem > Gerenciar Filiais).'
            : (resultado.detalhe?.message || resultado.erro || 'erro desconhecido');
        avisar('Não consegui enviar: ' + motivo);
        return;
    }
    avisar('Resumo semanal enviado pro chefe da filial!');
}

// "Como Abordar" — mesmo padrão de edição do Resumo da Conversa (IA) acima,
// mas guardado num campo próprio (abordagem_sugerida), já que são sugestões
// de natureza diferente (uma é orientação de abordagem, a outra é resumo do
// que já foi conversado). Antes era um texto fixo no HTML, sem persistir
// no banco — agora é editável por lead, igual o Resumo.
function renderAbordagemSugerida() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    const box = document.getElementById('drawer-approach');
    if (!lead || !box) return;
    box.innerHTML = lead.abordagem_sugerida
        ? escapeHTML(lead.abordagem_sugerida).replace(/\n/g, '<br>')
        : '<span style="color:var(--text-muted);">Nenhuma sugestão registrada ainda — clique em "Editar" pra adicionar.</span>';
}
function editarAbordagemSugerida() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    document.getElementById('drawer-approach').innerHTML = `
        <textarea id="abordagem-input" style="width: 100%; height: 70px; padding: 8px; border: 1px solid var(--na-gold); border-radius: 6px; font-size: 11px; outline: none; font-family: inherit;">${lead.abordagem_sugerida || ""}</textarea>
        <div style="text-align: right; margin-top: 8px;">
            <button style="background: var(--na-gold); color: #78350f; border: none; padding: 6px 12px; border-radius: 4px; font-size: 10px; cursor: pointer; font-weight: 600;" onclick="salvarAbordagemSugerida()">
                <i class="fa-solid fa-floppy-disk"></i> Salvar no Banco
            </button>
        </div>
    `;
    gavetaLeadAberta.abordagem = true;
    aplicarEstadoGavetasLead();
}
async function salvarAbordagemSugerida() {
    const newText = document.getElementById('abordagem-input').value;
    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    leadsAtuais[leadIndex].abordagem_sugerida = newText;
    renderAbordagemSugerida();

    await window.supabaseClient
        .from(NOME_TABELA)
        .update({ abordagem_sugerida: newText })
        .eq('pessoaIdentificador', currentLeadId);
}

// Telefone e e-mail editáveis direto na gaveta — salva a cada onchange
// (sai do campo ou aperta Enter), sem precisar de um botão "Editar"
// separado. Mantém as tags "Sem Telefone"/"Sem E-mail" (geradas na
// importação) sincronizadas com a realidade na hora, sem esperar a
// próxima importação.
async function salvarTelefoneLead() {
    const ddd = document.getElementById('drawer-tel-ddd').value.trim();
    const numero = document.getElementById('drawer-tel-numero').value.trim();

    // Validação de formato — só quando o campo tem algo preenchido; campo
    // vazio continua válido (é o estado normal de "sem telefone").
    if (ddd && !/^\d{2}$/.test(ddd)) {
        avisar('DDD parece inválido — precisa ter exatamente 2 dígitos numéricos.');
        return;
    }
    if (numero && !/^\d{8,9}$/.test(numero.replace(/\D/g, ''))) {
        avisar('Telefone parece inválido — precisa ter 8 ou 9 dígitos numéricos.');
        return;
    }

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex === -1) return;

    const telefoneMudou = String(leadsAtuais[leadIndex].pessoaTelefoneDDD || '') !== String(ddd || '')
        || String(leadsAtuais[leadIndex].pessoaTelefoneNumero || '') !== String(numero || '');
    leadsAtuais[leadIndex].pessoaTelefoneDDD = ddd;
    leadsAtuais[leadIndex].pessoaTelefoneNumero = numero;

    let tagsArray = parseTags(leadsAtuais[leadIndex].tags);
    // Número novo: a falha de entrega era do número antigo (06/11/2026).
    if (telefoneMudou) tagsArray = tagsArray.filter(t => t.trim() !== 'WhatsApp não entrega');
    const temTagSemTelefone = tagsArray.some(t => t.trim() === 'Sem Telefone');
    if (numero && temTagSemTelefone) tagsArray = tagsArray.filter(t => t.trim() !== 'Sem Telefone');
    else if (!numero && !temTagSemTelefone) tagsArray = [...tagsArray, 'Sem Telefone'];
    leadsAtuais[leadIndex].tags = JSON.stringify(tagsArray);
    renderDrawerTags();

    document.getElementById('drawer-chat-header').innerText = `${leadsAtuais[leadIndex].pessoaNome} (${ddd} ${numero})`;
    renderizarCards();

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ pessoaTelefoneDDD: ddd, pessoaTelefoneNumero: numero, tags: leadsAtuais[leadIndex].tags })
        .eq('pessoaIdentificador', currentLeadId);

    if (error) avisar('Erro ao salvar telefone: ' + error.message);
}

// Descoberto numa conversa (ex: WhatsApp devolveu erro, número não existe
// mais) — diferente de simplesmente apagar o campo, marca a tag "Telefone
// Inválido" pra ficar registrado O PORQUÊ do campo estar vazio (não é só
// "nunca tivemos esse dado"). Reaproveita salvarTelefoneLead() pra não
// duplicar a lógica de sincronizar a tag "Sem Telefone" e persistir.
async function marcarTelefoneInvalido() {
    const numeroAtual = document.getElementById('drawer-tel-numero').value.trim();
    if (!numeroAtual) { avisar('Não há telefone cadastrado pra marcar como inválido.'); return; }
    if (!confirm('Marcar telefone como inválido? O número atual será removido do cadastro (fica registrada a tag "Telefone Inválido" pra explicar por quê).')) return;

    document.getElementById('drawer-tel-ddd').value = '';
    document.getElementById('drawer-tel-numero').value = '';

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex === -1) return;
    let tagsArray = parseTags(leadsAtuais[leadIndex].tags).map(t => t.trim()).filter(Boolean);
    if (!tagsArray.includes('Telefone Inválido')) tagsArray.push('Telefone Inválido');
    leadsAtuais[leadIndex].tags = JSON.stringify(tagsArray);

    await salvarTelefoneLead();
}

// Provedores de e-mail comuns (bem prováveis de estarem certos) — usados
// como referência pra detectar erro de digitação no domínio, tipo
// "gmial.com" em vez de "gmail.com". Não é uma lista de provedores
// "permitidos" (qualquer domínio passa), é só o dicionário de comparação.
const DOMINIOS_EMAIL_COMUNS = [
    'gmail.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'yahoo.com.br',
    'icloud.com', 'live.com', 'bol.com.br', 'uol.com.br', 'terra.com.br',
    'globo.com', 'globomail.com', 'ig.com.br', 'msn.com', 'r7.com'
];

function distanciaLevenshtein(a, b) {
    const linhas = a.length + 1, colunas = b.length + 1;
    const d = Array.from({ length: linhas }, () => new Array(colunas).fill(0));
    for (let i = 0; i < linhas; i++) d[i][0] = i;
    for (let j = 0; j < colunas; j++) d[0][j] = j;
    for (let i = 1; i < linhas; i++) {
        for (let j = 1; j < colunas; j++) {
            const custo = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + custo);
        }
    }
    return d[a.length][b.length];
}

// Compara o domínio do e-mail com a lista de provedores comuns — se estiver
// a 1-2 caracteres de distância de um deles (mas não idêntico), é bem
// provável que seja erro de digitação ("gmial.com", "hotmial.com" etc.),
// então sugere a correção. Domínio curto demais (<5 caracteres) não entra
// nessa checagem, pra não arriscar "corrigir" um domínio corporativo
// pequeno de verdade que só coincide de estar perto de um provedor comum.
function sugerirCorrecaoEmail(email) {
    const em = String(email || '').trim();
    const arroba = em.lastIndexOf('@');
    if (arroba === -1) return null;
    const dominio = em.slice(arroba + 1).toLowerCase();
    if (!dominio || dominio.length < 5 || DOMINIOS_EMAIL_COMUNS.includes(dominio)) return null;

    let maisProximo = null;
    let menorDistancia = Infinity;
    DOMINIOS_EMAIL_COMUNS.forEach(candidato => {
        const dist = distanciaLevenshtein(dominio, candidato);
        if (dist < menorDistancia) { menorDistancia = dist; maisProximo = candidato; }
    });

    if (maisProximo && menorDistancia > 0 && menorDistancia <= 2) {
        return em.slice(0, arroba + 1) + maisProximo;
    }
    return null;
}

async function salvarEmailLead() {
    const inputEmail = document.getElementById('drawer-email');
    let email = inputEmail.value.trim();
    if (email && !email.includes('@')) {
        avisar('E-mail parece inválido — confira antes de salvar.');
        return;
    }

    // Provedor com erro de digitação (ex: "gmial.com") — avisa e já corrige
    // antes de salvar, em vez de deixar o dado errado ir pro banco.
    const correcao = email ? sugerirCorrecaoEmail(email) : null;
    if (correcao) {
        avisar(`O provedor de e-mail parece estar digitado errado ("${email}") — vou corrigir automaticamente para "${correcao}".`);
        email = correcao;
        inputEmail.value = correcao;
    }

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex === -1) return;

    leadsAtuais[leadIndex].pessoaEmail = email;

    let tagsArray = parseTags(leadsAtuais[leadIndex].tags);
    const temTagSemEmail = tagsArray.some(t => t.trim() === 'Sem E-mail');
    if (email && temTagSemEmail) tagsArray = tagsArray.filter(t => t.trim() !== 'Sem E-mail');
    else if (!email && !temTagSemEmail) tagsArray = [...tagsArray, 'Sem E-mail'];
    leadsAtuais[leadIndex].tags = JSON.stringify(tagsArray);
    renderDrawerTags();

    document.getElementById('drawer-subtitle').innerText = montarSubtituloDrawer(leadsAtuais[leadIndex]);
    renderizarCards();

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ pessoaEmail: email, tags: leadsAtuais[leadIndex].tags })
        .eq('pessoaIdentificador', currentLeadId);

    if (error) avisar('Erro ao salvar e-mail: ' + error.message);
}

// Data de Nascimento — nenhuma das 3 planilhas traz esse dado hoje, então
// é preenchida manualmente aqui; alimenta o card "Aniversariantes do Mês"
// no Dashboard (migracao_data_nascimento.sql).
// Pedido do usuário (2026-09-17): "como prefere ser chamado" — pra quem
// não gosta de um dos nomes do cadastro (ou situação parecida, ex: nome
// social). Vazio = comportamento de sempre (usa o primeiro nome do
// cadastro em qualquer {nome} automático — ver montarTextoConviteEvento()/
// preencherValorAutomatico(), js/whatsapp.js, que já priorizam este campo
// quando preenchido).
async function salvarComoPrefereSerChamadoLead() {
    const valor = document.getElementById('drawer-como-prefere-chamado').value.trim() || null;

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex !== -1) leadsAtuais[leadIndex].como_prefere_ser_chamado = valor;

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ como_prefere_ser_chamado: valor })
        .eq('pessoaIdentificador', currentLeadId);

    if (error) avisar('Erro ao salvar "como prefere ser chamado" (rode migracao_como_prefere_ser_chamado.sql se ainda não rodou): ' + error.message);
}

async function salvarDataNascimentoLead() {
    const input = document.getElementById('drawer-data-nascimento');
    const dataNascimento = input.value || null;

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex !== -1) leadsAtuais[leadIndex].data_nascimento = dataNascimento;

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ data_nascimento: dataNascimento })
        .eq('pessoaIdentificador', currentLeadId);

    if (error) avisar('Erro ao salvar data de nascimento: ' + error.message);
}

// Mesma ideia de marcarTelefoneInvalido() acima, pro e-mail.
async function marcarEmailInvalido() {
    const emailAtual = document.getElementById('drawer-email').value.trim();
    if (!emailAtual) { avisar('Não há e-mail cadastrado pra marcar como inválido.'); return; }
    if (!confirm('Marcar e-mail como inválido? O e-mail atual será removido do cadastro (fica registrada a tag "E-mail Inválido" pra explicar por quê).')) return;

    document.getElementById('drawer-email').value = '';

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex === -1) return;
    let tagsArray = parseTags(leadsAtuais[leadIndex].tags).map(t => t.trim()).filter(Boolean);
    if (!tagsArray.includes('E-mail Inválido')) tagsArray.push('E-mail Inválido');
    leadsAtuais[leadIndex].tags = JSON.stringify(tagsArray);

    await salvarEmailLead();
}

// ==========================================
// LEMBRETE DE FOLLOW-UP (snooze) — 1 lembrete ativo por lead
// ==========================================
// Sem tabela separada de propósito: é um único lembrete por lead, não um
// histórico. Se no futuro for preciso guardar vários lembretes por lead,
// aí sim vale migrar pra uma tabela própria (ver migracao_lembrete_lead.sql).
async function salvarLembreteLead() {
    const dataInput = document.getElementById('drawer-lembrete-data');
    const notaInput = document.getElementById('drawer-lembrete-nota');
    const data = dataInput.value || null;
    const nota = notaInput.value.trim() || null;

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    if (leadIndex === -1) return;

    leadsAtuais[leadIndex].lembrete_em = data;
    leadsAtuais[leadIndex].lembrete_nota = nota;
    document.getElementById('drawer-lembrete-limpar').style.display = data ? 'inline-flex' : 'none';
    renderizarCards();

    const { error } = await window.supabaseClient
        .from(NOME_TABELA)
        .update({ lembrete_em: data, lembrete_nota: nota })
        .eq('pessoaIdentificador', currentLeadId);

    if (error) {
        console.warn('Não foi possível salvar o lembrete — rode migracao_lembrete_lead.sql se ainda não rodou.', error);
        avisar('Erro ao salvar lembrete: ' + error.message);
    }
}

function limparLembreteLead() {
    document.getElementById('drawer-lembrete-data').value = '';
    document.getElementById('drawer-lembrete-nota').value = '';
    salvarLembreteLead();
}

function renderDrawerTags() {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(currentLeadId));
    const tags = parseTags(lead.tags);
    const container = document.getElementById('drawer-tags');
    container.innerHTML = "";
    tags.forEach((t, index) => {
        const tagLimpa = t.trim();
        if (tagLimpa !== "" && !ehTagHeuristicaLegada(tagLimpa)) {
            container.innerHTML += `<span class="tag ${classeVisualTag(tagLimpa)}" style="font-size: 11px; padding: 6px 10px;">${escapeHTML(tagLimpa)} <i class="fa-solid fa-xmark tag-remove" onclick="removerTag(${index})" title="Remover Tag"></i></span>`;
        }
    });
}
// Em vez de um prompt() cego, mostra um mini-formulário com autocomplete
// (datalist) alimentado por TAGS_SUGERIDAS — o time digita livre ou escolhe
// uma das sugestões, sem perder a padronização.
function abrirFormNovaTag() {
    const form = document.getElementById('drawer-tag-form');
    const input = document.getElementById('drawer-tag-input');
    if (!form || !input) return;
    gavetaLeadAberta.tags = true;
    aplicarEstadoGavetasLead();
    form.style.display = 'block';
    input.value = '';
    input.focus();
}
function fecharFormNovaTag() {
    const form = document.getElementById('drawer-tag-form');
    if (form) form.style.display = 'none';
}
async function confirmarNovaTag() {
    const input = document.getElementById('drawer-tag-input');
    if (!input) return;
    const novaTagText = input.value.trim();
    if (!novaTagText) return;

    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    let tagsArray = parseTags(leadsAtuais[leadIndex].tags).map(t => t.trim()).filter(Boolean);

    if (tagsArray.includes(novaTagText)) {
        avisar('Esse lead já tem essa tag.');
        fecharFormNovaTag();
        return;
    }

    // "CRM" só é aplicada pelo fluxo de Novo Lead (abrirNovoLeadManual()) —
    // é como o CRM sabe que aquele lead nunca veio de Mercúrio/Ulisses;
    // deixar adicionar à mão em qualquer lead esvaziaria esse sinal.
    if (novaTagText === TAG_LEAD_MANUAL) {
        avisar('A tag "CRM" só é aplicada automaticamente ao criar um lead pelo botão "Novo Lead" — não dá pra adicionar à mão.');
        fecharFormNovaTag();
        return;
    }

    // "Ativo" e "Inativo" são mutuamente exclusivos — um lead não pode ser
    // aluno ativo e ex-aluno ao mesmo tempo. Adicionar um manualmente
    // (corrigindo um caso que a importação não pegou) remove o outro,
    // inclusive os nomes antigos ("Aluno Ativo"/"Ex-Aluno (Inativo)").
    if (novaTagText === 'Ativo') {
        tagsArray = tagsArray.filter(t => t !== 'Inativo' && t !== 'Ex-Aluno (Inativo)');
    } else if (novaTagText === 'Inativo') {
        tagsArray = tagsArray.filter(t => t !== 'Ativo' && t !== 'Aluno Ativo');
    }

    tagsArray.push(novaTagText);
    const pessoaIdTag = String(currentLeadId);
    const tagsAntesNova = leadsAtuais[leadIndex].tags;
    leadsAtuais[leadIndex].tags = JSON.stringify(tagsArray);
    fecharFormNovaTag();
    renderDrawerTags();
    renderizarCards(); // atualiza badge do card + opções de filtro na hora

    const { error: erroTag, tags: tagsGravadas } = await gravarMudancaTags(pessoaIdTag, (t) => {
        if (novaTagText === 'Ativo') t = t.filter(x => x !== 'Inativo' && x !== 'Ex-Aluno (Inativo)');
        else if (novaTagText === 'Inativo') t = t.filter(x => x !== 'Ativo' && x !== 'Aluno Ativo');
        return t.includes(novaTagText) ? t : [...t, novaTagText];
    });
    if (tagsGravadas) { const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === pessoaIdTag); if (l) l.tags = tagsGravadas; if (String(currentLeadId) === pessoaIdTag) renderDrawerTags(); }
    if (erroTag) {
        const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === pessoaIdTag);
        if (l) l.tags = tagsAntesNova;
        if (String(currentLeadId) === pessoaIdTag) renderDrawerTags();
        renderizarCards();
        avisar('Erro ao adicionar a etiqueta: ' + erroTag.message, 'erro');
        return;
    }

    registrarLogAtividade('tag_adicionar', { pessoaIds: [pessoaIdTag], detalhes: { tag: novaTagText } });
}

// (Havia aqui um refresco do Kanban a cada 3 min só para a borda de SLA, removida em 05/11/2026.)

async function removerTag(index) {
    const leadIndex = leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(currentLeadId));
    let tagsArray = parseTags(leadsAtuais[leadIndex].tags);
    const tagRemovida = tagsArray[index];

    // "CRM" (lead cadastrado manualmente, ver abrirNovoLeadManual()) é
    // PERMANENTE de propósito — só some se o lead inteiro for apagado
    // (Lixeira ou Zona de Perigo), nunca por um "x" avulso na tag.
    if (tagRemovida === TAG_LEAD_MANUAL) {
        avisar('A tag "CRM" é permanente — marca que este lead foi cadastrado direto no CRM. Só some se o lead inteiro for apagado.');
        return;
    }

    const pessoaId = String(currentLeadId);
    const tagsAntes = leadsAtuais[leadIndex].tags;
    tagsArray.splice(index, 1);
    leadsAtuais[leadIndex].tags = JSON.stringify(tagsArray);
    renderDrawerTags();
    renderizarCards(); // atualiza badge do card + opções de filtro na hora

    const { error, tags: tagsGravadas } = await gravarMudancaTags(pessoaId, (t) => t.filter(x => x !== tagRemovida));
    if (tagsGravadas) { const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === pessoaId); if (l) l.tags = tagsGravadas; if (String(currentLeadId) === pessoaId) renderDrawerTags(); }
    if (error) {
        // Antes a tela mostrava a etiqueta removida mesmo quando o banco recusava.
        const l = leadsAtuais.find(x => String(x.pessoaIdentificador) === pessoaId);
        if (l) l.tags = tagsAntes;
        if (String(currentLeadId) === pessoaId) renderDrawerTags();
        renderizarCards();
        avisar('Erro ao remover a etiqueta: ' + error.message, 'erro');
        return;
    }

    registrarLogAtividade('tag_remover', { pessoaIds: [pessoaId], detalhes: { tag: tagRemovida } });
    avisar(`Etiqueta "${tagRemovida}" removida.`, 'info', { acao: { rotulo: 'Desfazer', executar: () => desfazerRemocaoTag(pessoaId, tagRemovida, index) } });
}

async function desfazerRemocaoTag(pessoaId, tag, index) {
    const lead = leadsAtuais.find(l => String(l.pessoaIdentificador) === String(pessoaId));
    if (!lead) return;
    const tags = parseTags(lead.tags);
    if (tags.includes(tag)) return;
    tags.splice(Math.min(index, tags.length), 0, tag);
    const { error, tags: tagsGravadas } = await gravarMudancaTags(pessoaId, (t) => t.includes(tag) ? t : [...t.slice(0, index), tag, ...t.slice(index)]);
    if (error) { avisar('Não foi possível desfazer: ' + error.message, 'erro'); return; }
    lead.tags = tagsGravadas;
    if (String(currentLeadId) === String(pessoaId)) renderDrawerTags();
    renderizarCards();
    registrarLogAtividade('tag_adicionar', { pessoaIds: [String(pessoaId)], detalhes: { tag, origem: 'desfazer' } });
}

function buscarTagsDoFiltro(input) {
    const dropdown = input.closest('.col-filter-dropdown');
    if (!dropdown) return;
    const termo = input.value.trim().toLocaleLowerCase('pt-BR');
    dropdown.querySelectorAll('.chip').forEach(chip => { chip.hidden = !!termo && !chip.textContent.toLocaleLowerCase('pt-BR').includes(termo); });
    dropdown.querySelectorAll('.tag-filter-grupo').forEach(grupo => {
        if (termo) { grupo.open = true; grupo.hidden = ![...grupo.querySelectorAll('.chip')].some(chip => !chip.hidden); }
        else { grupo.hidden = false; grupo.open = !!grupo.querySelector('.chip.active'); }
    });
}
document.addEventListener('input', evento => { if (evento.target.matches('.busca-tags')) buscarTagsDoFiltro(evento.target); });

// Acessibilidade e atalhos dos modais: cada modal vira um diálogo para leitores
// de tela, o "x" do cabeçalho ganha nome, e Esc fecha o modal de cima (ou a
// gaveta do lead) usando o próprio botão de fechar — assim cada modal mantém a
// sua rotina de fechamento.
function prepararAcessibilidadeModais() {
    document.querySelectorAll('.modal').forEach(modal => {
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        const titulo = modal.querySelector('.modal-header h3');
        if (titulo) {
            if (!titulo.id) titulo.id = modal.id + '-titulo';
            modal.setAttribute('aria-labelledby', titulo.id);
        }
        const fechar = modal.querySelector('.modal-header button');
        if (fechar && !fechar.getAttribute('aria-label')) fechar.setAttribute('aria-label', 'Fechar');
    });
}
document.addEventListener('DOMContentLoaded', prepararAcessibilidadeModais);

document.addEventListener('keydown', evento => {
    if (evento.key !== 'Escape' || evento.defaultPrevented) return;
    // Esc dentro de um campo com tratamento próprio (ex.: nova etiqueta no WhatsApp) não fecha nada maior.
    if (evento.target && evento.target.getAttribute && /Escape/.test(evento.target.getAttribute('onkeydown') || '')) return;
    const abertos = [...document.querySelectorAll('.modal.open')];
    if (abertos.length) {
        const deCima = abertos[abertos.length - 1];
        const fechar = deCima.querySelector('.modal-header button');
        if (fechar) { evento.preventDefault(); fechar.click(); }
        return;
    }
    const gaveta = document.getElementById('leadDrawer');
    if (gaveta && gaveta.classList.contains('open') && typeof fecharGaveta === 'function') {
        evento.preventDefault();
        fecharGaveta();
    }
});

// Telas estreitas: alterna entre a ficha e a conversa da gaveta do lead.
function mostrarPainelGaveta(painel) {
    const gaveta = document.getElementById('leadDrawer');
    if (!gaveta) return;
    gaveta.classList.toggle('mostrar-chat', painel === 'chat');
    gaveta.querySelectorAll('.drawer-aba').forEach(aba => {
        const ativa = aba.dataset.painel === painel;
        aba.classList.toggle('ativa', ativa);
        aba.setAttribute('aria-selected', ativa ? 'true' : 'false');
    });
}

// Aviso na gaveta quando o telefone/e-mail do cadastro difere do que o Mercúrio tem para a mesma
// matrícula. Serve para a equipe saber, antes de mandar mensagem ou quando alguém diz "não é meu
// número", se foi a pessoa que mudou de contato ou se foi o CRM que misturou (06/11/2026).
async function mostrarAvisoContatoMercurio(lead) {
    const box = document.getElementById('drawer-contato-mercurio-aviso');
    if (!box) return;
    box.style.display = 'none';
    box.textContent = '';
    if (!lead || !lead.pessoaIdentificador) return;
    const pid = String(lead.pessoaIdentificador);
    const { data: mp } = await window.supabaseClient.from('mercurio_pessoas')
        .select('matricula, tel_chave, email').eq('pessoa_identificador', pid).limit(1).maybeSingle();
    if (!mp || String(currentLeadId) !== pid) return;
    const telCrm = normalizarTelefoneParaChave(lead.pessoaTelefoneDDD, lead.pessoaTelefoneNumero) || '';
    const emailCrm = String(lead.pessoaEmail || '').trim().toLowerCase();
    const emailMp = String(mp.email || '').trim().toLowerCase();
    const avisos = [];
    if (mp.tel_chave && telCrm && telCrm !== mp.tel_chave) {
        const n = mp.tel_chave.slice(2);
        avisos.push(`Telefone no Mercúrio (matr. ${mp.matricula}): ${mp.tel_chave.slice(0, 2)} ${n.length === 8 && /^[6-9]/.test(n) ? '9' + n : n}`);
    }
    if (emailMp && emailCrm && emailMp !== emailCrm && !/^n[aã]o(possui|tem)/.test(emailMp)) avisos.push(`E-mail no Mercúrio: ${emailMp}`);
    if (!avisos.length) return;
    box.textContent = 'Difere do Mercúrio. ' + avisos.join(' · ') + '. Se a pessoa disser que o número não é dela, use o do Mercúrio.';
    box.style.display = 'block';
}
