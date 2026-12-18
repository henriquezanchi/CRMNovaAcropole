-- Robô das campanhas: ficha de respostas por escola + inscrição pela conversa (18/12/2026).
-- Pedido do dono: melhorar a comunicação com os leads só pelo robô. Levantamento de 45 dias:
-- quase toda passagem para a equipe era falta de informação cadastrada (curso on-line, outro
-- dia/horário, primeira aula, próxima turma, forma de pagamento, outros cursos), e 82 de 98
-- pessoas que disseram "vou" não fizeram a inscrição no link.

-- 1) Ficha de respostas da escola. Texto livre por pergunta; o robô usa o que estiver preenchido.
--    Chaves: curso_online, outros_horarios, primeira_aula ('sim' | 'nao' | ''), proxima_turma,
--    pagamento, outros_cursos, videos, estacionamento, outras, e
--    aprendido: [{p: pergunta, r: resposta, em, por}] (respostas que a equipe deu e mandou guardar).
alter table public.filiais add column if not exists ficha_robo jsonb not null default '{}'::jsonb;

-- 2) Chave geral da inscrição pela conversa (desligar = o robô volta a só mandar o link).
alter table public.campanha_parametros add column if not exists inscricao_pelo_robo boolean not null default true;

-- 3) Inscrições que o robô fez no Ulisses. Sem policy: tem e-mail; só as Edge Functions leem.
create table if not exists public.robo_inscricoes (
    id bigint generated always as identity primary key,
    criado_em timestamptz not null default now(),
    "pessoaIdentificador" text not null,
    evento_id bigint,
    evento_id_ulisses integer not null,
    filial_id_ulisses integer,
    produto_id_ulisses integer,
    nome text,
    email text,
    status text not null default 'enviando',   -- enviando | feita | feita_sem_localizar | falhou
    erro text,
    email_evento_id bigint
);
alter table public.robo_inscricoes enable row level security;
-- A mesma pessoa não é inscrita duas vezes no mesmo evento (tentativa que falhou pode repetir).
create unique index if not exists ux_robo_inscricoes_pessoa_evento
    on public.robo_inscricoes ("pessoaIdentificador", evento_id_ulisses) where status <> 'falhou';

-- 4) Lembrete do evento por modelo aprovado (para quem está fora da janela de 24 h).
alter table public.evento_leads add column if not exists lembrete_modelo_em timestamptz;

-- 5) Apresentação com pergunta e botões (modelo contato_inicial_pergunta, enviado à Meta em 18/12/2026).
--    Teste A/B nas campanhas contínuas: metade das apresentações gerais usa o modelo novo, mas só
--    depois de aprovado na conta da agência (campanha-whatsapp confere a cada 15 min).
update public.campanhas_whatsapp
   set config = config
       || jsonb_build_object('template_fallback_b', 'contato_inicial_pergunta')
       || jsonb_build_object('corpos', coalesce(config->'corpos', '{}'::jsonb) || jsonb_build_object('contato_inicial_pergunta',
          E'Olá, {{1}}! Aqui quem fala é {{2}}, da Nova Acrópole {{3}}. Tudo bem?\n\nEstou entrando em contato porque você já demonstrou interesse pela Filosofia e pelas atividades da nossa escola.\n\nPosso te contar o que temos de novidade por aqui?'))
 where ativa and config->>'template_fallback' = 'contato_inicial';

-- 6) Lembrete de evento religado (estava pausado desde 30/10/2026). Agora sai para todos os
--    inscritos: texto livre com a janela aberta, modelo "lembrete_evento" fora dela (até 60/dia).
select cron.alter_job((select jobid from cron.job where jobname = 'lembrete-evento-confirmado-diario'), active := true);
