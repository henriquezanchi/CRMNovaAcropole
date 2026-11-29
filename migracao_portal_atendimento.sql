-- Atendimento do Portal do Aluno pelo WhatsApp (29/11/2026, pedido do usuário).
--
-- Alunos das escolas pagam a contribuição pelo Portal do Aluno (https://portal-na-one.vercel.app, Pix da Cora).
-- Quem é aluno do Portal e escreve no WhatsApp da agência ((62) 3190-0742) cai numa seção própria do CRM
-- ("Portal", aba WhatsApp, só administrador), atendida pelo robô do Portal (Edge Function portal-responder)
-- e não pelo robô das campanhas. Ver CLAUDE.md, "Atendimento do Portal do Aluno".
--
--   portal_chave_telefone()   DDD + 8 últimos dígitos (mesma regra de chaveTelefone() do Portal).
--   mensagens_whatsapp.chave_telefone   coluna GERADA (não dispara gatilhos, não reprocessa nada).
--   portal_contatos           alunos do Portal (sincronizados por portal-sincronizar-contatos, 1x/dia e sob demanda).
--   portal_atendimentos       estado de cada conversa do Portal (robô ligado/desligado, pediu atendente).
--   portal_respostas_bot      reserva por mensagem: o robô nunca responde a mesma mensagem duas vezes.

create or replace function public.portal_chave_telefone(p text) returns text
language sql immutable parallel safe as $$
    select case when length(d) in (10, 11) then left(d, 2) || right(d, 8) end
    from (
        select case when length(x) in (12, 13) and left(x, 2) = '55' then substr(x, 3) else x end as d
        from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') as x) a
    ) b
$$;

-- Coluna gerada: o Postgres reescreve a tabela sem disparar os gatilhos de linha (especialistas, funil).
alter table public.mensagens_whatsapp
    add column if not exists chave_telefone text generated always as (public.portal_chave_telefone(telefone_whatsapp)) stored;
create index if not exists idx_mensagens_chave_telefone on public.mensagens_whatsapp (chave_telefone, criado_em);

create table if not exists public.portal_contatos (
    chave text primary key,
    telefone text,
    nome text,
    matricula text,
    filial text,
    atualizado_em timestamptz not null default now()
);

create table if not exists public.portal_atendimentos (
    chave text primary key,
    telefone text,
    bot_ligado boolean not null default true,
    pediu_atendente_em timestamptz,
    atendente_nome text,
    motivo_atendente text,
    criado_em timestamptz not null default now(),
    atualizado_em timestamptz not null default now()
);

create table if not exists public.portal_respostas_bot (
    mensagem_id bigint primary key,
    chave text not null,
    status text not null default 'processando',
    acao text,
    resposta text,
    detalhe jsonb,
    criado_em timestamptz not null default now(),
    respondido_em timestamptz
);
create index if not exists idx_portal_respostas_chave on public.portal_respostas_bot (chave, criado_em desc);

-- Leitura aberta como o resto do CRM (a tela usa a chave publicável); escrita só pelo servidor e pelas funções abaixo.
alter table public.portal_contatos enable row level security;
alter table public.portal_atendimentos enable row level security;
alter table public.portal_respostas_bot enable row level security;
drop policy if exists portal_contatos_leitura on public.portal_contatos;
create policy portal_contatos_leitura on public.portal_contatos for select using (true);
drop policy if exists portal_atendimentos_leitura on public.portal_atendimentos;
create policy portal_atendimentos_leitura on public.portal_atendimentos for select using (true);
drop policy if exists portal_respostas_bot_leitura on public.portal_respostas_bot;
create policy portal_respostas_bot_leitura on public.portal_respostas_bot for select using (true);

do $$ begin
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'portal_atendimentos') then
        alter publication supabase_realtime add table public.portal_atendimentos;
    end if;
end $$;

-- Lista de conversas da seção Portal: uma linha por aluno que já conversou desde a ligação do robô
-- (ou com quem a equipe abriu conversa pela seção).
create or replace view public.vw_portal_conversas with (security_invoker = true) as
select a.chave, a.bot_ligado, a.pediu_atendente_em, a.atendente_nome, a.motivo_atendente, a.criado_em,
       coalesce(c.nome, a.chave) as nome, c.matricula, c.filial, coalesce(e.telefone_whatsapp, a.telefone, c.telefone) as telefone,
       u.criado_em as ultima_mensagem_em, u.corpo_texto as ultimo_texto, u.direcao as ultima_direcao,
       u.wa_status as ultimo_status, u.tipo as ultimo_tipo, e.criado_em as ultima_entrada_em, p."pessoaIdentificador"
from public.portal_atendimentos a
left join public.portal_contatos c on c.chave = a.chave
left join lateral (
    select m.criado_em, m.corpo_texto, m.direcao, m.wa_status, m.tipo from public.mensagens_whatsapp m
    where m.chave_telefone = a.chave and m.oculta_em is null order by m.criado_em desc limit 1
) u on true
left join lateral (
    select m.telefone_whatsapp, m.criado_em from public.mensagens_whatsapp m
    where m.chave_telefone = a.chave and m.direcao = 'entrada' order by m.criado_em desc limit 1
) e on true
left join lateral (
    select m."pessoaIdentificador" from public.mensagens_whatsapp m
    where m.chave_telefone = a.chave and m."pessoaIdentificador" is not null order by m.criado_em desc limit 1
) p on true;
grant select on public.vw_portal_conversas to anon, authenticated;

-- Conversas do Portal esperando o robô: última mensagem (não falha) é do aluno, nas últimas 23 h, depois de a
-- conversa entrar na seção, robô ligado e mensagem ainda não assumida (reserva presa há 5 min volta).
create or replace function public.portal_conversas_aguardando(p_espera_segundos int, p_limite int)
returns table (chave text, mensagem_id bigint, recebida_em timestamptz)
language sql stable set search_path = public as $$
    select a.chave, u.id, u.criado_em
    from portal_atendimentos a
    cross join lateral (
        select m.id, m.direcao, m.criado_em from mensagens_whatsapp m
        where m.chave_telefone = a.chave and coalesce(m.wa_status, '') <> 'falhou'
        order by m.criado_em desc limit 1
    ) u
    where a.bot_ligado
      and u.direcao = 'entrada'
      and u.criado_em < now() - make_interval(secs => p_espera_segundos)
      and u.criado_em > now() - interval '23 hours'
      and u.criado_em >= a.criado_em - interval '1 minute'
      and not exists (select 1 from portal_respostas_bot r where r.mensagem_id = u.id
                      and not (r.status = 'processando' and r.criado_em < now() - interval '5 minutes'))
    order by u.criado_em
    limit p_limite
$$;
revoke all on function public.portal_conversas_aguardando(int, int) from public, anon, authenticated;
grant execute on function public.portal_conversas_aguardando(int, int) to service_role;

-- Chamadas internas das Edge Functions do Portal (mesmo token do Vault das campanhas).
create or replace function public.executar_portal_responder(p_corpo jsonb) returns bigint
language sql security definer set search_path = public, extensions as $$
    select net.http_post(
        url := 'https://eovgljcowblwoxmobeno.supabase.co/functions/v1/portal-responder',
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-funil-token',
            (select decrypted_secret from vault.decrypted_secrets where name = 'funil_analise_token' limit 1)),
        body := p_corpo, timeout_milliseconds := 140000);
$$;
revoke all on function public.executar_portal_responder(jsonb) from public, anon, authenticated;
grant execute on function public.executar_portal_responder(jsonb) to service_role;

create or replace function public.executar_portal_sincronizar() returns bigint
language sql security definer set search_path = public, extensions as $$
    select net.http_post(
        url := 'https://eovgljcowblwoxmobeno.supabase.co/functions/v1/portal-sincronizar-contatos',
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-funil-token',
            (select decrypted_secret from vault.decrypted_secrets where name = 'funil_analise_token' limit 1)),
        body := '{}'::jsonb, timeout_milliseconds := 120000);
$$;
revoke all on function public.executar_portal_sincronizar() from public, anon, authenticated;
grant execute on function public.executar_portal_sincronizar() to service_role;

-- Botão "Atualizar lista de alunos" da seção Portal (no máximo 1 pedido a cada 2 minutos).
create or replace function public.portal_sincronizar_agora() returns text
language plpgsql security definer set search_path = public as $$
begin
    if exists (select 1 from portal_contatos where atualizado_em > now() - interval '2 minutes') then
        return 'A lista foi atualizada há menos de 2 minutos.';
    end if;
    perform executar_portal_sincronizar();
    return 'Atualização pedida. A lista fica pronta em alguns segundos.';
end $$;
revoke all on function public.portal_sincronizar_agora() from public;
grant execute on function public.portal_sincronizar_agora() to anon, authenticated;

-- Seletor "Robô ligado/desligado" do cabeçalho da conversa e "abrir conversa" com um aluno pela seção Portal.
create or replace function public.portal_definir_robo(p_chave text, p_ligado boolean, p_autor text)
returns void language plpgsql security definer set search_path = public as $$
begin
    if p_chave is null or not exists (select 1 from portal_contatos where chave = p_chave)
       and not exists (select 1 from portal_atendimentos where chave = p_chave) then
        raise exception 'Conversa do Portal não encontrada.';
    end if;
    insert into portal_atendimentos (chave, telefone, bot_ligado, atendente_nome)
    select p_chave, (select telefone from portal_contatos where chave = p_chave), p_ligado, case when p_ligado then null else nullif(p_autor, '') end
    on conflict (chave) do update set
        bot_ligado = excluded.bot_ligado,
        atendente_nome = case when p_ligado then portal_atendimentos.atendente_nome else coalesce(nullif(p_autor, ''), portal_atendimentos.atendente_nome) end,
        pediu_atendente_em = case when p_ligado then null else portal_atendimentos.pediu_atendente_em end,
        motivo_atendente = case when p_ligado then null else portal_atendimentos.motivo_atendente end,
        atualizado_em = now();
    insert into log_atividade (filial, acao, autor, pessoa_ids, detalhes)
    values ('GLOBAL', case when p_ligado then 'portal_robo_ligado' else 'portal_robo_desligado' end,
            coalesce(nullif(p_autor, ''), 'Equipe CRM'), '{}', jsonb_build_object('chave', p_chave));
end $$;
revoke all on function public.portal_definir_robo(text, boolean, text) from public;
grant execute on function public.portal_definir_robo(text, boolean, text) to anon, authenticated;

create or replace function public.portal_abrir_conversa(p_chave text)
returns void language sql security definer set search_path = public as $$
    insert into portal_atendimentos (chave, telefone)
    select chave, telefone from portal_contatos where chave = p_chave
    on conflict (chave) do nothing;
$$;
revoke all on function public.portal_abrir_conversa(text) from public;
grant execute on function public.portal_abrir_conversa(text) to anon, authenticated;

-- O robô das campanhas não responde alunos do Portal (a conversa é do robô do Portal).
create or replace function public.campanha_conversas_aguardando(p_espera_segundos int, p_limite int)
returns table (pessoa text, mensagem_id bigint, campanha_id bigint, recebida_em timestamptz)
language sql stable as $$
with leads as (
    select distinct on (f."pessoaIdentificador") f."pessoaIdentificador" pid, f.campanha_id
    from campanha_fila f join campanhas_whatsapp c on c.id = f.campanha_id
    where c.ativa and f.status = 'enviado'
    order by f."pessoaIdentificador", f.enviado_em desc
),
ultima as (
    select l.pid, l.campanha_id, m.id, m.direcao, m.criado_em, m.chave_telefone
    from leads l
    cross join lateral (
        select id, direcao, criado_em, chave_telefone from mensagens_whatsapp m
        where m."pessoaIdentificador" = l.pid and coalesce(m.wa_status, '') <> 'falhou'
        order by criado_em desc limit 1
    ) m
)
select u.pid, u.id, u.campanha_id, u.criado_em
from ultima u
where u.direcao = 'entrada'
  and u.criado_em < now() - make_interval(secs => p_espera_segundos)
  and u.criado_em > now() - interval '23 hours'
  and not exists (select 1 from campanha_respostas_bot r where r.mensagem_id = u.id
                  and not (r.status = 'processando' and r.criado_em < now() - interval '5 minutes'))
  and coalesce((select l.ia_sugestao_resposta from leads_inscricoes l where l."pessoaIdentificador" = u.pid), true) = true
  and not exists (
      select 1 from mensagens_whatsapp s
      where s."pessoaIdentificador" = u.pid and s.direcao = 'saida'
        and coalesce(s.wa_status, '') <> 'falhou'
        and s.criado_em > now() - interval '48 hours'
        and s.criado_em = (select max(s2.criado_em) from mensagens_whatsapp s2
                           where s2."pessoaIdentificador" = u.pid and s2.direcao = 'saida' and coalesce(s2.wa_status, '') <> 'falhou')
        and s.atendente_nome in (select u.nome from usuarios_crm u where u.ativo and u.nome <> 'Scraper Automatico')
  )
  and not exists (select 1 from portal_contatos pc where pc.chave = u.chave_telefone)
order by u.criado_em
limit p_limite
$$;

-- Agendamentos: robô do Portal a cada minuto (rede de segurança do disparo pelo webhook; só chama a função quando há
-- conversa esperando) e sincronização da lista de alunos todo dia às 06:00 de Brasília.
select cron.unschedule('portal-responder') where exists (select 1 from cron.job where jobname = 'portal-responder');
select cron.schedule('portal-responder', '* * * * *', $$
    select public.executar_portal_responder('{}'::jsonb) where exists (select 1 from public.portal_conversas_aguardando(20, 1));
$$);
select cron.unschedule('portal-sincronizar-contatos') where exists (select 1 from cron.job where jobname = 'portal-sincronizar-contatos');
select cron.schedule('portal-sincronizar-contatos', '0 9 * * *', $$select public.executar_portal_sincronizar();$$);
