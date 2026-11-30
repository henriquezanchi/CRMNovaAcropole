-- Disparo do aviso de pagamento do Portal do Aluno pelo WhatsApp (30/11/2026).
--
-- Modelo portal_contribuicao_disponivel ("Olá, {{1}}! Sua contribuição de {{2}} na Nova Acrópole {{3}} já pode ser
-- paga pelo Portal do Aluno, por Pix...") para os alunos ativos das escolas da cobrança pela Cora. A lista vem do
-- Portal (GET /api/crm/destinatarios); a Edge Function portal-disparo monta o disparo (preparar), o administrador
-- confere e inicia, e o trabalhador (cron a cada minuto) envia no ritmo configurado, respeitando o limite diário da
-- Meta e parando sozinho se a qualidade cair ou as falhas passarem de 20%.
--
-- Tabelas: portal_disparos (leitura pela tela, sem dados pessoais) e portal_disparo_itens (fechada; a tela lê o
-- progresso pela rpc portal_disparo_progresso, que só devolve números e os 5 primeiros nomes).
-- Ninguém recebe o aviso do MESMO mês duas vezes, mesmo em disparos diferentes: índice único parcial
-- ux_portal_aviso_chave_mes (itens 'enviando'/'enviado' que contam para a repetição).

create table if not exists public.portal_disparos (
    id bigserial primary key,
    criado_em timestamptz not null default now(),
    criado_por text,
    filiais text[] not null default '{}',
    modelo text not null default 'portal_contribuicao_disponivel',
    status text not null default 'preparado' check (status in ('preparado', 'enviando', 'pausado', 'concluido', 'cancelado')),
    total int not null default 0,
    enviados int not null default 0,
    falhas int not null default 0,
    pulados int not null default 0,
    ritmo_por_minuto int not null default 60 check (ritmo_por_minuto between 1 and 120),
    reserva_limite int not null default 10 check (reserva_limite >= 0),
    motivo text,                 -- por que está pausado/cancelado/concluído
    retomar_em timestamptz,      -- pausa automática (limite diário, horário, modelo em análise): volta sozinho
    trabalhando_ate timestamptz, -- trava do trabalhador (uma rodada por vez)
    iniciado_em timestamptz,
    concluido_em timestamptz,
    atualizado_em timestamptz not null default now(),
    excluidos jsonb,             -- contagens do Portal (semWhatsapp, emDia, isentos...)
    por_filial jsonb,            -- {SIGLA: {elegiveis, ativos}}
    teste boolean not null default false
);

create table if not exists public.portal_disparo_itens (
    id bigserial primary key,
    disparo_id bigint not null references public.portal_disparos(id) on delete cascade,
    chave text not null,
    telefone text not null,
    nome text,
    mes text not null,
    filial text,
    filial_nome text,
    matricula text,
    status text not null default 'fila' check (status in ('fila', 'enviando', 'enviado', 'falhou', 'pulado')),
    conta_repeticao boolean not null default true, -- false só no envio de teste ao administrador
    wa_message_id text,
    erro text,
    enviado_em timestamptz,
    unique (disparo_id, chave)
);
create index if not exists idx_portal_disparo_itens_fila on public.portal_disparo_itens (disparo_id, status, id);
create index if not exists idx_portal_disparo_itens_wamid on public.portal_disparo_itens (wa_message_id) where wa_message_id is not null;
create unique index if not exists ux_portal_aviso_chave_mes on public.portal_disparo_itens (chave, mes)
    where status in ('enviando', 'enviado') and conta_repeticao;

alter table public.portal_disparos enable row level security;
alter table public.portal_disparo_itens enable row level security;
drop policy if exists portal_disparos_leitura on public.portal_disparos;
create policy portal_disparos_leitura on public.portal_disparos for select using (true);
-- portal_disparo_itens: sem policy (telefones). Só as Edge Functions (service_role) e a rpc abaixo leem.

-- Progresso de um disparo para a tela: só números (entregues/lidos pelos status do webhook em mensagens_whatsapp).
create or replace function public.portal_disparo_progresso(p_id bigint) returns jsonb
language sql stable security definer set search_path = public as $$
    select jsonb_build_object(
        'fila', count(*) filter (where i.status in ('fila', 'enviando')),
        'enviados', count(*) filter (where i.status = 'enviado'),
        'entregues', count(*) filter (where i.status = 'enviado' and m.wa_status in ('entregue', 'lido')),
        'lidos', count(*) filter (where i.status = 'enviado' and m.wa_status = 'lido'),
        'falhas', count(*) filter (where i.status = 'falhou' or (i.status = 'enviado' and m.wa_status = 'falhou')),
        'pulados', count(*) filter (where i.status = 'pulado'),
        'total', count(*)
    )
    from portal_disparo_itens i
    left join lateral (
        select wa_status from mensagens_whatsapp mw where mw.wa_message_id = i.wa_message_id order by mw.id desc limit 1
    ) m on i.wa_message_id is not null
    where i.disparo_id = p_id;
$$;
revoke all on function public.portal_disparo_progresso(bigint) from public;
grant execute on function public.portal_disparo_progresso(bigint) to anon, authenticated, service_role;

-- Pessoas diferentes que receberam modelo nosso nas últimas 24 h por um número (mesma conta de
-- iniciadasUltimas24h do campanha-whatsapp; falha da Meta não conta). Linhas sem número são da agência.
create or replace function public.portal_disparo_iniciadas_24h(p_phone text) returns int
language sql stable security definer set search_path = public as $$
    select count(distinct coalesce("pessoaIdentificador", telefone_whatsapp))::int
    from mensagens_whatsapp
    where direcao = 'saida' and tipo = 'template' and criado_em > now() - interval '24 hours'
      and coalesce(wa_status, '') <> 'falhou'
      and (phone_number_id_meta = p_phone or phone_number_id_meta is null);
$$;
revoke all on function public.portal_disparo_iniciadas_24h(text) from public, anon, authenticated;
grant execute on function public.portal_disparo_iniciadas_24h(text) to service_role;

-- Chamada pelo banco (cron e iniciar) com o token interno guardado no Vault.
create or replace function public.executar_portal_disparo(p_corpo jsonb) returns bigint
language sql security definer set search_path = public, extensions as $$
    select net.http_post(
        url := 'https://eovgljcowblwoxmobeno.supabase.co/functions/v1/portal-disparo',
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-funil-token',
            (select decrypted_secret from vault.decrypted_secrets where name = 'funil_analise_token' limit 1)),
        body := p_corpo, timeout_milliseconds := 140000);
$$;
revoke all on function public.executar_portal_disparo(jsonb) from public, anon, authenticated;
grant execute on function public.executar_portal_disparo(jsonb) to service_role;

-- Trabalhador: a cada minuto, só chama a função se houver disparo enviando ou pausa automática vencida.
select cron.unschedule('portal-disparo') where exists (select 1 from cron.job where jobname = 'portal-disparo');
select cron.schedule('portal-disparo', '* * * * *', $$
    select public.executar_portal_disparo('{"acao":"trabalhar"}'::jsonb)
    where exists (select 1 from public.portal_disparos
                  where status = 'enviando' or (status = 'pausado' and retomar_em is not null and retomar_em <= now()));
$$);
