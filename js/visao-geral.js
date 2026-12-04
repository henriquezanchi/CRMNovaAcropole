// ==========================================================
// AGENDA DO DIA — TODAS AS FILIAIS (js/visao-geral.js)
// ==========================================================
// Bloco no topo da aba "Visão Geral" (tab-dashboard) que junta o que
// precisa de atenção HOJE, cruzando TODAS as filiais de uma vez —
// diferente do resto do Dashboard (que é sempre sobre a filial
// selecionada no topo). Chamado de dentro de switchModule() sempre que
// a aba abre, e por um botão "Atualizar" manual (é uma consulta pesada,
// não entra em polling automático).
//
// Pedido do usuário: "quero uma parte da 'visão geral' que junte todas
// as filiais, com uma 'agenda' para o trabalho daquele dia, independente
// se a filial está selecionada ou não."

async function atualizarAgendaGeral() {
    carregarRelatorio24h();
    carregarDiagnosticosIaRecentes();
    carregarAgendaGeralAniversariantes();
    carregarAgendaGeralLeadsPrioritarios();
    carregarAgendaGeralWhatsapp();
    carregarAgendaGeralRespostasConvite();
    carregarAgendaGeralEventosRecentes();
    carregarAgendaGeralCalendarioEventos();
}

// ---------------------------------------------------------
// 0. Diagnóstico de Saúde (IA) — pedido do usuário (2026-09-21): "avaliar
// a situação dos leads das filiais e perceber se há algum erro de
// importação ou de sincronização antes de eu esbarrar nos problemas".
// A DETECÇÃO é 100% determinística, calculada na Edge Function
// `ia-diagnostico-saude` (contagens/limiares fixos) — a IA só escreve o
// resumo/ação em português a partir dos sinais já calculados, nunca
// decide o nível de severidade. Ver CLAUDE.md, seção própria.
// ---------------------------------------------------------
const CLASSE_NIVEL_DIAGNOSTICO_IA = { ok: 'tag-ativo', atencao: 'tag-warning', urgente: 'tag-error' };
const ICONE_NIVEL_DIAGNOSTICO_IA = { ok: 'fa-circle-check', atencao: 'fa-triangle-exclamation', urgente: 'fa-circle-exclamation' };

function _htmlItemDiagnosticoIa(item) {
    const classe = CLASSE_NIVEL_DIAGNOSTICO_IA[item.nivel] || 'tag-warning';
    const icone = ICONE_NIVEL_DIAGNOSTICO_IA[item.nivel] || 'fa-circle-info';
    const quando = item.criado_em ? new Date(item.criado_em).toLocaleString('pt-BR') : '';
    return `
        <div class="diagnostico-ia-item">
            <span class="tag ${classe}" style="flex:none;"><i class="fa-solid ${icone}"></i> ${escapeHTML(item.filial || 'Geral')}</span>
            <div style="flex:1; min-width:0;">
                <div style="font-size:12.5px; color:var(--text-dark);">${escapeHTML(item.resumo || '')}</div>
                ${item.acao_sugerida ? `<div style="font-size:11.5px; color:var(--na-green-dark); margin-top:2px;"><i class="fa-solid fa-arrow-turn-up" style="transform:rotate(90deg);"></i> ${escapeHTML(item.acao_sugerida)}</div>` : ''}
                <div class="activity-time">${escapeHTML(quando)}</div>
            </div>
        </div>`;
}

function _renderizarDiagnosticosIa(itens) {
    const container = document.getElementById('diagnosticoIaLista');
    if (!container) return;
    if (!itens || itens.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum diagnóstico ainda — clique em "Analisar Agora".</div>';
        return;
    }
    // "ok" sempre por último (é o caso "nada a ver aqui"); o resto por
    // severidade (urgente primeiro).
    const ordemNivel = { urgente: 0, atencao: 1, ok: 2 };
    const ordenados = [...itens].sort((a, b) => (ordemNivel[a.nivel] ?? 9) - (ordemNivel[b.nivel] ?? 9));
    container.innerHTML = ordenados.map(_htmlItemDiagnosticoIa).join('');
}

// Mostra o diagnóstico mais recente já gravado (sem chamar a IA de novo)
// — é o que já rodou sozinho no fim da rodada diária do Mercúrio, ou a
// última vez que alguém clicou "Analisar Agora".
async function carregarDiagnosticosIaRecentes() {
    const container = document.getElementById('diagnosticoIaLista');
    if (!container) return;
    const desde = new Date(Date.now() - 36 * 3600 * 1000).toISOString(); // última rodada esperada, com folga
    const { data, error } = await window.supabaseClient
        .from('diagnosticos_ia')
        .select('filial, nivel, resumo, acao_sugerida, criado_em')
        .gte('criado_em', desde)
        .order('criado_em', { ascending: false })
        .limit(50);
    if (error) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Indisponível (rode migracao_diagnosticos_ia.sql).</div>';
        return;
    }
    // Só a rodada MAIS RECENTE (todos os itens gravados na mesma chamada,
    // então basta olhar o timestamp mais recente e pegar tudo bem próximo
    // dele — a function grava todos os itens de uma rodada em sequência).
    if (!data || data.length === 0) { _renderizarDiagnosticosIa([]); return; }
    const maisRecente = new Date(data[0].criado_em).getTime();
    const daRodadaAtual = data.filter(d => Math.abs(new Date(d.criado_em).getTime() - maisRecente) < 5 * 60 * 1000);
    _renderizarDiagnosticosIa(daRodadaAtual);
}

let _analiseSaudeIaEmAndamento = false;

async function analisarSaudeIA() {
    if (_analiseSaudeIaEmAndamento) return;
    _analiseSaudeIaEmAndamento = true;
    const btn = document.getElementById('btnAnalisarSaudeIA');
    const container = document.getElementById('diagnosticoIaLista');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Analisando...'; }
    if (container) container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Analisando sincronização e importações de todas as filiais...</div>';
    try {
        const { data, error } = await window.supabaseClient.functions.invoke('ia-diagnostico-saude', {});
        if (error || !data || data.ok === false) {
            if (container) container.innerHTML = `<div style="font-size:12px; color:var(--text-muted);">Falha ao analisar — ${escapeHTML(error?.message || data?.erro || 'erro desconhecido')}.</div>`;
            return;
        }
        _renderizarDiagnosticosIa(data.relatorio || []);
    } catch (e) {
        if (container) container.innerHTML = `<div style="font-size:12px; color:var(--text-muted);">Falha ao analisar — ${escapeHTML(e.message || String(e))}.</div>`;
    } finally {
        _analiseSaudeIaEmAndamento = false;
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-magnifying-glass-chart"></i> Analisar Agora'; }
    }
}

// ---------------------------------------------------------
// 5. Calendário de Eventos Futuros — todas as filiais ATIVAS, cronológico
// ---------------------------------------------------------
// Pedido do usuário: "deve haver um calendário dos eventos futuros
// organizados de forma cronológica, juntando todos os eventos futuros
// das filiais ativas... Deve haver destaque para aberturas de turma
// (peso 2), e palestras (peso 1). Os demais são eventos sem peso
// diferenciado." O "peso" é só visual (badge/destaque maior ou menor),
// não um número mostrado — ninguém pediu pontuação na tela, só
// prioridade de leitura visual (Abertura de Turma > Palestra > resto).
function _pesoTipoEvento(tipo) {
    if (tipo === 'Abertura de Turma') return 2;
    if (tipo === 'Palestra') return 1;
    return 0;
}

async function carregarAgendaGeralCalendarioEventos() {
    const container = document.getElementById('agendaGeralCalendario');
    if (!container) return;
    container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Carregando...</div>';

    const hojeISO = hojeISOBrasilia();
    const { data, error } = await window.supabaseClient
        .from('eventos')
        .select('id, nome, data, hora, tipo, filial, capacidade')
        .eq('ativo', true)
        .gte('data', hojeISO)
        .order('data', { ascending: true })
        .limit(200);

    if (error) {
        container.innerHTML = `<div style="font-size:11px; color:var(--text-muted);">Erro ao carregar eventos — veja o console.</div>`;
        console.error(error);
        return;
    }

    // Só filiais ATIVAS (pedido explícito) — filiaisDisponiveis já vem só
    // com as ativas (carregarFiliais(), js/app.js), então basta cruzar.
    const nomesFiliaisAtivas = new Set((typeof filiaisDisponiveis !== 'undefined' ? filiaisDisponiveis : []).map(f => f.nome));
    const eventosFuturos = (data || []).filter(e => nomesFiliaisAtivas.has(e.filial));

    if (eventosFuturos.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum evento futuro cadastrado em nenhuma filial ativa.</div>';
        return;
    }

    container.innerHTML = eventosFuturos.map(e => {
        const peso = _pesoTipoEvento(e.tipo);
        const dataFmt = (typeof formatarDataEvento === 'function') ? formatarDataEvento(e.data) : e.data;
        const horaFmt = e.hora ? ` às ${String(e.hora).slice(0, 5)}` : '';
        const classe = peso === 2 ? 'calendario-evento-peso2' : (peso === 1 ? 'calendario-evento-peso1' : 'calendario-evento-peso0');
        const icone = peso === 2 ? 'fa-graduation-cap' : (peso === 1 ? 'fa-chalkboard-user' : 'fa-calendar-day');
        return `
            <div class="calendario-evento-item ${classe}">
                <i class="fa-solid ${icone}"></i>
                <div class="calendario-evento-info">
                    <div class="calendario-evento-nome">${escapeHTML(e.nome)}${e.tipo ? ` <span class="calendario-evento-tipo">${escapeHTML(e.tipo)}</span>` : ''}</div>
                    <div class="calendario-evento-meta">${escapeHTML(dataFmt)}${horaFmt} — ${escapeHTML(e.filial)}${e.capacidade ? ` — ${e.capacidade} vaga(s)` : ''}</div>
                </div>
            </div>`;
    }).join('');
}

// ---------------------------------------------------------
// 1. Aniversariantes de HOJE, todas as filiais
// ---------------------------------------------------------
async function carregarAgendaGeralAniversariantes() {
    const container = document.getElementById('agendaGeralAniversariantes');
    if (!container) return;
    container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Carregando...</div>';

    const hoje = new Date();
    const mesAtual = hoje.getMonth() + 1;
    const diaAtual = hoje.getDate();

    // RPC (não `.select()` direto): com a base já passando de ~3000 leads
    // com data_nascimento preenchida, o limite PADRÃO de 1000 linhas do
    // PostgREST truncava o resultado silenciosamente — alguns
    // aniversariantes de hoje simplesmente nunca chegavam ao navegador
    // (bug real, achado em produção). Filtra por MÊS direto no banco
    // (`aniversariantes_por_mes()`, migracao_rpc_aniversariantes.sql);
    // o filtro fino por DIA continua no navegador, sobre um resultado
    // já pequeno (só o mês, todas as filiais).
    const { data, error } = await window.supabaseClient.rpc('aniversariantes_por_mes', { p_mes: mesAtual });

    if (error) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Indisponível (rode migracao_rpc_aniversariantes.sql).</div>';
        return;
    }

    const doDia = (data || []).filter(l => {
        const [, mes, dia] = l.data_nascimento.split('-').map(Number);
        return mes === mesAtual && dia === diaAtual;
    });

    if (doDia.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum aniversariante hoje, em nenhuma filial.</div>';
        return;
    }

    // Indicador de status de contato (pedido do usuário, 2026-09-28) —
    // mostra se JÁ mandamos mensagem pra esse lead (e o status dela) ou
    // se ELE já respondeu, pra não repetir contato com quem já está em
    // conversa. Ver obterStatusWhatsAppRecente()/htmlBadgeStatusWpp()
    // em js/whatsapp.js.
    const statusPorLead = typeof obterStatusWhatsAppRecente === 'function'
        ? await obterStatusWhatsAppRecente(doDia.map(l => l.pessoaIdentificador))
        : new Map();

    container.innerHTML = doDia.map(l => `
        <div class="activity-item activity-item-festiva" style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${l.pessoaIdentificador}', 'aniversario')" title="Abre a ficha já com o modelo de Feliz Aniversário selecionado">
            <div class="activity-dot activity-dot-festiva"></div>
            <div style="flex:1; min-width:0;">
                <div><strong>${escapeHTML(l.pessoaNome || 'Lead sem nome')}</strong> 🎂 <strong>hoje!</strong> ${htmlBadgeStatusWpp(statusPorLead.get(String(l.pessoaIdentificador)))}</div>
                <div class="activity-time">${escapeHTML(l.filial || '')}</div>
            </div>
            <button class="btn-toggle" style="flex-shrink:0; font-size:11px; padding:4px 8px;" onclick="event.stopPropagation(); enviarAniversarioRapido('${l.pessoaIdentificador}', ${argJs(nomeParaChamar(l))}, ${argJs(l.filial || '')}, this)" title="Manda o template de Feliz Aniversário agora, sem abrir a ficha">
                <i class="fa-brands fa-whatsapp"></i> Enviar
            </button>
        </div>`).join('');
}

// ---------------------------------------------------------
// 1.5. Respostas de Convite pra Revisar — pedido do usuário (2026-09-28,
// reunião com a Ediliene): "tratar as respostas... de forma a reagrupar
// conforme a resposta, e disparar mensagens específicas para cada grupo
// de respostas". A CLASSIFICAÇÃO (categoria + texto sugerido) já foi
// feita pela Edge Function `classificar-resposta-convite` (cron a cada
// 15 min, ver migracao_classificacao_respostas_convite.sql) — este
// painel só lista o que está `status='pendente'` pra um humano revisar.
// Decisão confirmada com o usuário: NUNCA envia sozinho — o SDR revisa o
// texto (editável) e clica "Enviar" pra disparar de verdade.
// ---------------------------------------------------------
const ROTULO_CATEGORIA_CONVITE = {
    confirmou: 'Confirmou',
    nao_pode_ir: 'Não Pode Ir',
    pediu_informacao: 'Pediu Informação',
    sem_interesse: 'Sem Interesse',
    ambiguo: 'Ambíguo',
};
const CLASSE_CATEGORIA_CONVITE = {
    confirmou: 'tag-convite-confirmou',
    nao_pode_ir: 'tag-convite-neutro',
    pediu_informacao: 'tag-convite-info',
    sem_interesse: 'tag-convite-negativo',
    ambiguo: 'tag-convite-neutro',
};

async function carregarAgendaGeralRespostasConvite() {
    const container = document.getElementById('agendaGeralRespostasConvite');
    if (!container) return;
    container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Carregando...</div>';

    const { data, error } = await window.supabaseClient
        .from('classificacoes_resposta_convite')
        .select('id, "pessoaIdentificador", evento_id, categoria, sugestao_resposta, agente_ia, lembrete_sugerido_data, lembrete_sugerido_motivo, criado_em')
        .eq('status', 'pendente')
        .order('criado_em', { ascending: false })
        .limit(50);

    if (error) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Indisponível (rode migracao_classificacao_respostas_convite.sql).</div>';
        return;
    }
    if (!data || data.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhuma resposta pendente de revisão.</div>';
        return;
    }

    // Nome/filial de cada lead + nome do evento — buscados em lote (não 1
    // query por linha).
    const idsLead = [...new Set(data.map(c => c.pessoaIdentificador))];
    const idsEvento = [...new Set(data.map(c => c.evento_id).filter(Boolean))];
    const [leadsResp, eventosResp] = await Promise.all([
        window.supabaseClient.from('leads_inscricoes').select('pessoaIdentificador, pessoaNome, filial').in('pessoaIdentificador', idsLead),
        idsEvento.length > 0 ? window.supabaseClient.from('eventos').select('id, nome').in('id', idsEvento) : Promise.resolve({ data: [] }),
    ]);
    const mapaLeads = new Map((leadsResp.data || []).map(l => [String(l.pessoaIdentificador), l]));
    const mapaEventos = new Map((eventosResp.data || []).map(e => [e.id, e.nome]));

    container.innerHTML = data.map(c => {
        const lead = mapaLeads.get(String(c.pessoaIdentificador));
        const rotulo = ROTULO_CATEGORIA_CONVITE[c.categoria] || c.categoria;
        const classe = CLASSE_CATEGORIA_CONVITE[c.categoria] || 'tag-info';
        const nomeEvento = c.evento_id ? (mapaEventos.get(c.evento_id) || '') : '';
        const temSugestao = !!(c.sugestao_resposta && c.sugestao_resposta.trim());
        return `
            <div class="activity-item" style="cursor:pointer; align-items:flex-start;" onclick="abrirResultadoBuscaGlobal('${c.pessoaIdentificador}')">
                <div class="activity-dot"></div>
                <div style="flex:1; min-width:0;">
                    <div><strong>${escapeHTML((lead && lead.pessoaNome) || 'Lead')}</strong> <span class="tag ${classe}" style="font-size:10px;">${escapeHTML(rotulo)}</span></div>
                    <div class="activity-time">${escapeHTML((lead && lead.filial) || '')}${nomeEvento ? ' · ' + escapeHTML(nomeEvento) : ''}</div>
                    ${renderizarAgenteIaCRM(c.agente_ia)}
                    ${temSugestao ? `
                        <textarea id="convitesRespostaTexto-${c.id}" onclick="event.stopPropagation()" style="width:100%; margin-top:6px; font-size:12px; padding:6px; box-sizing:border-box; min-height:50px; border:1px solid var(--border-color); border-radius:6px;">${escapeHTML(c.sugestao_resposta)}</textarea>
                        <div style="display:flex; gap:6px; margin-top:4px;">
                            <button class="btn-toggle" style="font-size:11px; padding:4px 8px;" onclick="event.stopPropagation(); enviarSugestaoRespostaConvite(${c.id}, '${c.pessoaIdentificador}', this)"><i class="fa-brands fa-whatsapp"></i> Enviar</button>
                            <button class="btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="event.stopPropagation(); descartarSugestaoRespostaConvite(${c.id}, this)">Descartar</button>
                        </div>` : `
                        <div style="display:flex; gap:6px; margin-top:4px;">
                            <button class="btn-secondary" style="font-size:11px; padding:4px 8px;" onclick="event.stopPropagation(); descartarSugestaoRespostaConvite(${c.id}, this)">Marcar como revisado</button>
                        </div>`}
                    ${c.lembrete_sugerido_data ? `
                        <div style="margin-top:6px; padding:6px 8px; background:#fffbeb; border:1px solid #fde68a; border-radius:6px;" onclick="event.stopPropagation()">
                            <div style="font-size:10.5px; font-weight:600; color:#92400e;"><i class="fa-solid fa-clock"></i> IA detectou data de retorno: <strong>${formatarDataBRAgendaGeral(c.lembrete_sugerido_data)}</strong></div>
                            <div style="font-size:10.5px; color:#78350f; margin:2px 0 4px;">${escapeHTML(c.lembrete_sugerido_motivo || '')}</div>
                            <button class="btn-toggle" style="font-size:10.5px; padding:3px 7px;" onclick="aplicarLembreteSugeridoConvite(${c.id}, '${c.pessoaIdentificador}', ${argJs(c.lembrete_sugerido_data)}, ${argJs(c.lembrete_sugerido_motivo || '')}, this)"><i class="fa-solid fa-check"></i> Criar Lembrete</button>
                        </div>` : ''}
                </div>
            </div>`;
    }).join('');
}

function formatarDataBRAgendaGeral(dataISO) {
    if (!dataISO) return '';
    const d = new Date(dataISO + 'T00:00:00');
    if (isNaN(d.getTime())) return dataISO;
    return d.toLocaleDateString('pt-BR');
}

// Mesma feature de aplicarLembreteSugeridoWpp() (js/whatsapp.js), só que
// pro painel de Respostas de Convite — pedido do usuário (2026-10-01):
// "quero que a IA já crie um snooze para essa data, e registre o motivo
// no resumo".
async function aplicarLembreteSugeridoConvite(classificacaoId, pessoaIdentificador, data, motivo, botaoEl) {
    const { data: lead } = await window.supabaseClient.from('leads_inscricoes').select('resumo_ia').eq('pessoaIdentificador', pessoaIdentificador).maybeSingle();
    const resumoAtual = (lead && lead.resumo_ia) ? lead.resumo_ia.trim() : '';
    const notaNova = `[IA, ${new Date().toLocaleDateString('pt-BR')}] ${motivo || 'Lembrete criado a partir de data mencionada na conversa.'}`;
    const resumoFinal = resumoAtual ? `${resumoAtual}\n${notaNova}` : notaNova;

    await window.supabaseClient.from('leads_inscricoes').update({ lembrete_em: data, lembrete_nota: motivo || null, resumo_ia: resumoFinal }).eq('pessoaIdentificador', pessoaIdentificador);
    await window.supabaseClient.from('classificacoes_resposta_convite').update({ lembrete_sugerido_data: null, lembrete_sugerido_motivo: null }).eq('id', classificacaoId);

    const leadIndex = (typeof leadsAtuais !== 'undefined') ? leadsAtuais.findIndex(l => String(l.pessoaIdentificador) === String(pessoaIdentificador)) : -1;
    if (leadIndex !== -1) { leadsAtuais[leadIndex].lembrete_em = data; leadsAtuais[leadIndex].lembrete_nota = motivo || null; leadsAtuais[leadIndex].resumo_ia = resumoFinal; }

    if (botaoEl) { const bloco = botaoEl.closest('div[style*="fffbeb"]'); if (bloco) bloco.remove(); }
}

// Só ENVIA quando o SDR clica aqui (decisão confirmada com o usuário) —
// texto vem do `<textarea>` (editável antes de enviar), sempre dentro da
// janela de 24h (é resposta a uma mensagem que a pessoa acabou de mandar).
async function enviarSugestaoRespostaConvite(classificacaoId, pessoaIdentificador, botaoEl) {
    const textarea = document.getElementById(`convitesRespostaTexto-${classificacaoId}`);
    const texto = textarea ? textarea.value.trim() : '';
    if (!texto) { avisar('O texto está vazio.'); return; }
    if (typeof permitirEnvioManualWpp !== 'function' || !(await permitirEnvioManualWpp(pessoaIdentificador))) return;

    const item = botaoEl.closest('.activity-item');
    if (botaoEl) { botaoEl.disabled = true; botaoEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }

    const { data, error } = await window.supabaseClient.functions.invoke('whatsapp-send', {
        body: { pessoaIdentificador, tipo: 'texto', texto, atendenteNome: typeof obterNomeAtendente === 'function' ? obterNomeAtendente() : '', rascunhoAgente: {tipo: 'convite', id: classificacaoId} }
    });
    if (error || !data || data.ok === false) {
        avisar('Não foi possível enviar: ' + (typeof mensagemErroWpp === 'function' ? mensagemErroWpp(data || { erro: error?.message }) : (error?.message || data?.erro)));
        if (botaoEl) { botaoEl.disabled = false; botaoEl.innerHTML = '<i class="fa-brands fa-whatsapp"></i> Enviar'; }
        return;
    }

    await window.supabaseClient.from('classificacoes_resposta_convite').update({ status: 'enviada' }).eq('id', classificacaoId);
    if (item) item.remove();
}

async function descartarSugestaoRespostaConvite(classificacaoId, botaoEl) {
    await window.supabaseClient.from('classificacoes_resposta_convite').update({ status: 'descartada' }).eq('id', classificacaoId);
    const item = botaoEl.closest('.activity-item');
    if (item) item.remove();
}

// ---------------------------------------------------------
// 2. Registros de inscrição em aberturas futuras, TODAS as filiais
// ---------------------------------------------------------
// A lista é contexto para conferir a situação da inscrição. Inscrição não
// comprova presença nem declaração de interesse, e quem pediu não contato
// não deve aparecer como sugestão de contato.
const LIMITE_AGENDA_GERAL_LEADS = 50;

function _diasParaAberturaTurma(lead) {
    const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
    let melhor = Infinity;
    (Array.isArray(lead.historico_eventos) ? lead.historico_eventos : []).forEach(ev => {
        if (ev.tipo !== 'Abertura de Turma') return;
        const m = String(ev.data || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/);
        if (!m) return;
        const dataEvento = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
        const dias = Math.round((dataEvento - hoje) / 86400000);
        if (dias >= 0 && dias < melhor) melhor = dias;
    });
    return melhor;
}

async function filtrarNaoContatarAgendaGeral(leads) {
    const ids = [...new Set(leads.map(lead => String(lead.pessoaIdentificador)))];
    const mapa = new Map();
    for (let inicio = 0; inicio < ids.length; inicio += 500) {
        const { data, error } = await window.supabaseClient.from(NOME_TABELA)
            .select('pessoaIdentificador, filial, acompanhamento, tags')
            .in('pessoaIdentificador', ids.slice(inicio, inicio + 500));
        if (error || !Array.isArray(data)) return { leads: [], ocultos: 0, erro: true };
        data.forEach(lead => mapa.set(`${lead.filial}\0${lead.pessoaIdentificador}`, lead));
    }
    const chaveLead = lead => `${lead.filial}\0${lead.pessoaIdentificador}`;
    if (leads.some(lead => !mapa.has(chaveLead(lead)))) return { leads: [], ocultos: 0, erro: true };
    const resultado = [];
    let ocultos = 0;
    leads.forEach(lead => {
        const atual = mapa.get(chaveLead(lead));
        const tags = typeof parseTags === 'function' ? parseTags(atual.tags).map(tag => String(tag).trim().toLocaleLowerCase('pt-BR')) : [];
        const pediuNaoContato = atual.acompanhamento?.contato === 'nao_contatar' || tags.includes('não contatar');
        const alunoAtivo = tags.some(tag => tag === 'ativo' || tag === 'aluno ativo' || tag.startsWith('ativo: '));
        if (pediuNaoContato || alunoAtivo) { ocultos++; return; }
        resultado.push(lead);
    });
    return { leads: resultado, ocultos, erro: false };
}

async function carregarAgendaGeralLeadsPrioritarios() {
    const container = document.getElementById('agendaGeralLeadsPrioritarios');
    if (!container) return;
    container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Carregando...</div>';

    // O RPC devolve inscrições registradas em aberturas de turma. A lista
    // serve para conferir o registro, não para inferir comparecimento ou
    // propensão a matrícula.
    const { data, error } = await window.supabaseClient.rpc('leads_agenda_geral_prioritarios');

    if (error) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Erro ao carregar inscrições registradas — veja o console.</div>';
        console.error(error);
        return;
    }

    // Não repetir no mesmo dia um contato que já foi registrado pela equipe.
    const hojeISO = hojeISOBrasilia();
    let candidatos = (data || [])
        .filter(l => !/matricul/i.test(l.funil_agencia || ''))
        .filter(l => !l.ultimo_contato_em || l.ultimo_contato_em.slice(0, 10) !== hojeISO);

    candidatos.forEach(l => {
        l._diasAbertura = _diasParaAberturaTurma(l);
    });
    candidatos = candidatos.filter(l => l._diasAbertura !== Infinity);

    const filtragemContato = await filtrarNaoContatarAgendaGeral(candidatos);
    if (filtragemContato.erro) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Lista oculta: não foi possível confirmar as preferências de contato.</div>';
        return;
    }
    candidatos = filtragemContato.leads;

    candidatos.sort((a, b) => {
        const diferencaData = a._diasAbertura - b._diasAbertura;
        return diferencaData || String(a.pessoaNome || '').localeCompare(String(b.pessoaNome || ''));
    });

    const top50 = candidatos.slice(0, LIMITE_AGENDA_GERAL_LEADS);

    if (top50.length === 0) {
        container.innerHTML = `<div style="font-size:12px; color:var(--text-muted);">Nenhuma inscrição em abertura futura encontrada.${filtragemContato.ocultos ? ` ${filtragemContato.ocultos} registro(s) com pedido de não contato foram ocultados.` : ''}</div>`;
        return;
    }

    container.innerHTML = top50.map(l => {
        const motivo = `<span class="tag-inscrito-turma" style="display:inline-block; padding:1px 6px; border-radius:4px; font-size:10px;">Inscrição registrada · abertura em ${l._diasAbertura === 0 ? 'hoje' : `${l._diasAbertura}d`}</span>`;
        return `
            <div class="activity-item" style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${l.pessoaIdentificador}')">
                <div class="activity-dot"></div>
                <div>
                    <div><strong>${escapeHTML(l.pessoaNome || 'Lead sem nome')}</strong> ${motivo}</div>
                    <div class="activity-time">${escapeHTML(l.filial || '')} · situação da presença a confirmar</div>
                </div>
            </div>`;
    }).join('') + (filtragemContato.ocultos ? `<div class="activity-time">${filtragemContato.ocultos} registro(s) com pedido de não contato foram ocultados.</div>` : '');
}

// ---------------------------------------------------------
// 3. WhatsApp recente, TODAS as filiais
// ---------------------------------------------------------
async function carregarAgendaGeralWhatsapp() {
    const container = document.getElementById('agendaGeralWhatsapp');
    if (!container) return;
    container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Carregando...</div>';

    const { data: mensagens, error } = await window.supabaseClient
        .from('mensagens_whatsapp')
        .select('pessoaIdentificador, filial, direcao, tipo, corpo_texto, criado_em, atendente_nome')
        .order('criado_em', { ascending: false })
        .limit(20);

    if (error) {
        container.innerHTML = '<div style="font-size:11px; color:var(--text-muted);">Erro ao carregar WhatsApp — veja o console.</div>';
        console.error(error);
        return;
    }

    const ids = [...new Set((mensagens || []).map(m => m.pessoaIdentificador).filter(Boolean))];
    let nomesPorId = new Map();
    if (ids.length > 0) {
        const { data: leads } = await window.supabaseClient
            .from(NOME_TABELA)
            .select('pessoaIdentificador, pessoaNome')
            .in('pessoaIdentificador', ids);
        (leads || []).forEach(l => nomesPorId.set(String(l.pessoaIdentificador), l.pessoaNome));
    }

    if (!mensagens || mensagens.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhuma mensagem de WhatsApp registrada ainda.</div>';
        return;
    }

    container.innerHTML = mensagens.map(m => {
        const nome = nomesPorId.get(String(m.pessoaIdentificador)) || (m.pessoaIdentificador ? 'Lead não carregado' : 'Não identificado');
        const seta = m.direcao === 'saida' ? '<i class="fa-solid fa-arrow-up" style="color:#16a34a;"></i>' : '<i class="fa-solid fa-arrow-down" style="color:#2563eb;"></i>';
        const quando = new Date(m.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
        const clique = m.pessoaIdentificador ? `onclick="abrirResultadoBuscaGlobal('${m.pessoaIdentificador}')" style="cursor:pointer;"` : '';
        return `
            <div class="activity-item" ${clique}>
                <div class="activity-dot"></div>
                <div>
                    <div>${seta} <strong>${escapeHTML(nome)}</strong> <span style="color:var(--text-muted); font-size:11px;">(${escapeHTML(m.filial || '?')})</span></div>
                    <div class="activity-time">${escapeHTML((m.corpo_texto || '').slice(0, 60))} — ${quando}</div>
                </div>
            </div>`;
    }).join('');
}

// ---------------------------------------------------------
// 4. Inscritos em eventos RECENTES (últimos 7 dias) — confirmar presença/feedback
// ---------------------------------------------------------
async function carregarAgendaGeralEventosRecentes() {
    const container = document.getElementById('agendaGeralEventosRecentes');
    if (!container) return;
    container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Carregando...</div>';

    const hoje = new Date();
    const seteDiasAtras = new Date(hoje); seteDiasAtras.setDate(hoje.getDate() - 7);
    const isoHoje = hoje.toISOString().slice(0, 10);
    const isoAtras = seteDiasAtras.toISOString().slice(0, 10);

    const { data: eventos, error: erroEventos } = await window.supabaseClient
        .from('eventos')
        .select('id, nome, data, filial')
        .gte('data', isoAtras)
        .lte('data', isoHoje);

    if (erroEventos || !eventos || eventos.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum evento nos últimos 7 dias, em nenhuma filial.</div>';
        return;
    }

    const idsEventos = eventos.map(e => e.id);
    const { data: vinculos, error: erroVinculos } = await window.supabaseClient
        .from('evento_leads')
        .select('evento_id, pessoaIdentificador, resposta_convite, compareceu')
        .in('evento_id', idsEventos)
        .in('resposta_convite', ['confirmado', 'pendente']);

    if (erroVinculos || !vinculos || vinculos.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Nenhum inscrito vinculado (modal de Participantes) nesses eventos ainda.</div>';
        return;
    }

    const idsLeads = [...new Set(vinculos.map(v => v.pessoaIdentificador))];
    const { data: leads } = await window.supabaseClient
        .from(NOME_TABELA)
        .select('pessoaIdentificador, pessoaNome')
        .in('pessoaIdentificador', idsLeads);
    const nomesPorId = new Map((leads || []).map(l => [String(l.pessoaIdentificador), l.pessoaNome]));
    const eventosPorId = new Map(eventos.map(e => [e.id, e]));

    const linhas = vinculos
        .filter(v => v.compareceu === null || v.compareceu === undefined) // ainda não confirmado — é o que precisa de ação
        .map(v => ({ ...v, evento: eventosPorId.get(v.evento_id), nome: nomesPorId.get(String(v.pessoaIdentificador)) }))
        .filter(v => v.evento)
        .sort((a, b) => new Date(b.evento.data) - new Date(a.evento.data));

    if (linhas.length === 0) {
        container.innerHTML = '<div style="font-size:12px; color:var(--text-muted);">Todo mundo já teve o comparecimento marcado nesses eventos.</div>';
        return;
    }

    container.innerHTML = linhas.map(v => {
        const dataFmt = (typeof formatarDataEvento === 'function') ? formatarDataEvento(v.evento.data) : v.evento.data;
        const badgeResposta = v.resposta_convite === 'confirmado'
            ? '<span style="color:#16a34a; font-size:10px;">confirmado</span>'
            : '<span style="color:#b45309; font-size:10px;">pendente</span>';
        return `
            <div class="activity-item" style="cursor:pointer;" onclick="abrirResultadoBuscaGlobal('${v.pessoaIdentificador}')">
                <div class="activity-dot"></div>
                <div>
                    <div><strong>${escapeHTML(v.nome || 'Lead')}</strong> ${badgeResposta}</div>
                    <div class="activity-time">${escapeHTML(v.evento.nome)} — ${escapeHTML(v.evento.filial)} — ${dataFmt}</div>
                </div>
            </div>`;
    }).join('');
}

// ---------------------------------------------------------
// WhatsApp — últimas 24 horas (30/11/2026, pedido do usuário). Uma consulta só no banco
// (crm_relatorio_whatsapp_24h): sem IA e sem a API da Meta, não tem custo. Atualiza ao abrir a
// Visão Geral, no botão "Atualizar" e sozinho a cada hora.
// ---------------------------------------------------------
const ROTULO_ERRO_WPP_24H = {
    '131049': 'Retidas pela Meta (a pessoa já recebe muitas mensagens de empresas)',
    '131026': 'Número sem WhatsApp',
    '130472': 'Fora por um teste da própria Meta',
    '131042': 'Pagamento pendente na Meta',
    '131047': 'Janela de 24 h fechada',
    '131050': 'A pessoa parou de receber mensagens de marketing',
    '131056': 'Muitas mensagens seguidas para o mesmo número',
    '130429': 'Limite de envio por segundo',
};

function _numero24h(valor, rotulo, detalhe, aoClicar) {
    const clique = aoClicar ? ` role="button" tabindex="0" style="cursor:pointer;" onclick="${aoClicar}"` : '';
    return `<div class="rel24h-numero"${clique}><strong>${valor}</strong><span>${rotulo}</span>${detalhe ? `<small>${detalhe}</small>` : ''}</div>`;
}

async function carregarRelatorio24h() {
    const alvo = document.getElementById('relatorio24hConteudo');
    if (!alvo) return;
    const { data: r, error } = await window.supabaseClient.rpc('crm_relatorio_whatsapp_24h');
    if (error || !r) {
        alvo.innerHTML = `<div style="font-size:12px; color:var(--text-muted);">Não foi possível carregar o relatório${error ? ': ' + escapeHTML(error.message) : ''}.</div>`;
        return;
    }
    const hora = document.getElementById('relatorio24hHora');
    if (hora) hora.textContent = `· atualizado às ${new Date(r.gerado_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
    const st = r.saida_status || {};
    const chegaram = (st.entregue || 0) + (st.lido || 0);
    const robo = r.robo || {};
    const taxa = r.convidados ? Math.round(100 * (r.responderam_convite || 0) / r.convidados) : 0;
    const numeros = [
        _numero24h(r.saida_total || 0, 'enviadas', `${chegaram} chegaram · ${st.lido || 0} lidas · ${st.falhou || 0} falharam`),
        _numero24h(r.recebidas || 0, 'recebidas', `de ${r.pessoas_que_escreveram || 0} pessoas`),
        _numero24h(`${taxa}%`, 'responderam ao convite', `${r.responderam_convite || 0} de ${r.convidados || 0} convidados`),
        _numero24h(robo.respondida || 0, 'respostas do robô', `${robo.sem_resposta || 0} sem resposta · ${robo.resposta_automatica || 0} automáticas`),
        _numero24h(r.esperando_equipe || 0, 'esperando a equipe', r.esperando_equipe ? 'toque para abrir' : 'nenhuma agora', r.esperando_equipe ? 'abrirEsperandoEquipeWpp()' : ''),
    ].join('');

    const avisos = [];
    if (r.fora_do_horario > 0) avisos.push(`${r.fora_do_horario} convite(s) saíram fora do horário das campanhas (antes das 8h ou depois das 20h).`);
    (r.contas || []).forEach(c => {
        if (!c.ok) avisos.push(`Número ${escapeHTML(c.numero || c.phone_number_id)}: ${escapeHTML(String(c.problema || 'com problema').slice(0, 140))}`);
        // UNKNOWN = número novo, a Meta ainda não deu nota (não é vermelho). Só RED/LOW é vermelho (04/12/2026).
        else if (['YELLOW', 'MEDIUM'].includes(c.quality_rating)) avisos.push(`Número ${escapeHTML(c.numero || '')} com qualidade amarela.`);
        else if (['RED', 'LOW'].includes(c.quality_rating)) avisos.push(`Número ${escapeHTML(c.numero || '')} com qualidade vermelha.`);
    });
    const contas = (r.contas || []).filter(c => c.ok).map(c =>
        `${escapeHTML(c.numero || c.phone_number_id)}: ${c.quality_rating === 'GREEN' ? 'qualidade verde' : escapeHTML(c.quality_rating || '?')}, limite ${escapeHTML(String(c.messaging_limit_tier || '').replace('TIER_', '') || '?')}/dia`).join(' · ');

    const linhasOrigem = (r.saida_origem || []).map(o => `<tr><td>${escapeHTML(o.origem)}</td><td>${o.total}</td><td>${o.falhas || 0}</td></tr>`).join('');
    const linhasErro = (r.erros || []).map(e => `<tr><td>${escapeHTML(ROTULO_ERRO_WPP_24H[e.codigo] || 'Erro ' + e.codigo)}</td><td>${e.total}</td></tr>`).join('');
    const linhasEscola = (r.convites_por_escola || []).map(e => `<tr><td>${escapeHTML(e.filial)}</td><td>${e.enviados}</td><td>${e.na_fila}</td><td>${e.cancelados}</td></tr>`).join('');
    const maxHora = Math.max(1, ...(r.saida_por_hora || []).map(h => h.total));
    const barras = (r.saida_por_hora || []).map(h => {
        const hh = String(h.hora).slice(11, 13);
        const fora = Number(hh) < 8 || Number(hh) >= 20;
        return `<div class="rel24h-barra${fora ? ' fora' : ''}" title="${hh}h: ${h.total} enviadas, ${h.falhas} falharam"><div style="height:${Math.round(100 * h.total / maxHora)}%"></div><span>${hh}</span></div>`;
    }).join('');

    alvo.innerHTML = `
        <div class="rel24h-numeros">${numeros}</div>
        ${avisos.length ? `<div class="rel24h-avisos">${avisos.map(a => `<div><i class="fa-solid fa-triangle-exclamation"></i> ${a}</div>`).join('')}</div>` : ''}
        ${contas ? `<div class="rel24h-contas"><i class="fa-solid fa-signal"></i> ${contas}</div>` : ''}
        <div class="rel24h-grade">
            <div><h4>Quem mandou</h4><table class="rel24h-tabela"><tr><th></th><th>Total</th><th>Falhas</th></tr>${linhasOrigem}</table></div>
            <div><h4>Por que falharam</h4>${linhasErro ? `<table class="rel24h-tabela"><tr><th></th><th>Total</th></tr>${linhasErro}</table>` : '<p class="rel24h-vazio">Nenhuma falha.</p>'}</div>
            <div><h4>Convites por escola</h4>${linhasEscola ? `<table class="rel24h-tabela"><tr><th></th><th>Enviados</th><th>Na fila</th><th>Cancelados</th></tr>${linhasEscola}</table>` : '<p class="rel24h-vazio">Nenhum convite.</p>'}</div>
        </div>
        ${barras ? `<h4 style="margin:12px 0 4px; font-size:12px;">Envios por hora (laranja = fora do horário)</h4><div class="rel24h-barras">${barras}</div>` : ''}`;
}

// Atualiza sozinho a cada hora, só com a aba aberta no navegador.
setInterval(() => { if (!document.hidden) carregarRelatorio24h(); }, 60 * 60 * 1000);
