-- Chamados do atendimento do Portal do Aluno + gaveta de concluídos (02/12/2026, pedido do dono):
-- "permita guardar um atendimento na gaveta, lá no crm, marcando ele como concluído (coloque esses índices visíveis -
-- algo como a quantidade de atendimentos realizados, quantos estão em aberto, e quantos foram concluídos, como se
-- fossem chamados)".
--
-- Cada atendimento humano de uma conversa da seção Portal é um CHAMADO (portal_chamados). No máximo 1 aberto por
-- conversa (chave = DDD + 8 dígitos, a mesma de portal_atendimentos).
--   Abre sozinho (gatilho em portal_atendimentos, sem mudar Edge Function):
--     - o robô passa para atendente (pediu_atendente_em preenchido/alterado)            -> origem 'pediu atendente'
--     - uma pessoa da equipe assume (bot_ligado true -> false com atendente_nome)        -> origem 'equipe'
--       (whatsapp-send ao mandar mensagem, portal_definir_robo pelo seletor, portal-responder ao ver humano)
--   Abre de novo quando a pessoa escreve depois de a conversa ir para a gaveta (gatilho em mensagens_whatsapp,
--   só mensagem recebida, mais nova que a conclusão)                                     -> origem 'mensagem'
--   Fecha pelo botão "Concluir" (rpc portal_chamado_concluir).
--   Gaveta = conversa sem chamado aberto e com chamado concluído (view vw_portal_chamado_estado).
-- Índices do topo da seção: rpc portal_chamados_indices('hoje' | '7d' | 'mes').
-- Nada aqui muda o robô: concluir não liga nem desliga o robô da conversa.
--
-- Só ACRESCENTA objetos (tabela, índices, funções, gatilhos, policy, view). Os gatilhos nunca derrubam a gravação da
-- mensagem nem a do atendimento: qualquer erro vira WARNING.
-- Rodar manualmente: npx supabase db query --linked --file migracao_portal_chamados.sql

create table if not exists public.portal_chamados (
    id bigserial primary key,
    chave text not null,
    aberto_em timestamptz not null default now(),
    origem text not null default 'equipe',
    atendente_nome text,
    concluido_em timestamptz,
    concluido_por text,
    nota text
);
-- No máximo 1 chamado aberto por conversa (também é o que torna a abertura idempotente).
create unique index if not exists uq_portal_chamados_aberto on public.portal_chamados (chave) where concluido_em is null;
create index if not exists idx_portal_chamados_chave on public.portal_chamados (chave, aberto_em desc);
create index if not exists idx_portal_chamados_aberto_em on public.portal_chamados (aberto_em);
create index if not exists idx_portal_chamados_concluido_em on public.portal_chamados (concluido_em) where concluido_em is not null;

-- Mesmo modelo de portal_atendimentos: leitura aberta (tela usa a chave publicável); escrita só pelas funções abaixo.
alter table public.portal_chamados enable row level security;
do $$ begin
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'portal_chamados' and policyname = 'portal_chamados_leitura') then
        create policy portal_chamados_leitura on public.portal_chamados for select using (true);
    end if;
end $$;

do $$ begin
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'portal_chamados') then
        alter publication supabase_realtime add table public.portal_chamados;
    end if;
end $$;

-- Abre (se não houver um aberto) e devolve o id do chamado aberto da conversa.
create or replace function public.portal_chamado_garantir_aberto(p_chave text, p_origem text, p_atendente text, p_quando timestamptz default now())
returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
    if p_chave is null then return null; end if;
    insert into portal_chamados (chave, aberto_em, origem, atendente_nome)
    values (p_chave, coalesce(p_quando, now()), coalesce(nullif(p_origem, ''), 'equipe'), nullif(p_atendente, ''))
    on conflict (chave) where concluido_em is null do nothing
    returning id into v_id;
    if v_id is null then
        select id into v_id from portal_chamados where chave = p_chave and concluido_em is null;
        -- Chamado aberto sem atendente ganha o nome de quem assumiu.
        if nullif(p_atendente, '') is not null then
            update portal_chamados set atendente_nome = p_atendente where id = v_id and atendente_nome is null;
        end if;
    end if;
    return v_id;
end $$;
revoke all on function public.portal_chamado_garantir_aberto(text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.portal_chamado_garantir_aberto(text, text, text, timestamptz) to service_role;

-- Gatilho em portal_atendimentos: passou para atendente ou a equipe assumiu -> chamado aberto.
create or replace function public.portal_chamado_tg_atendimento() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    begin
        if new.pediu_atendente_em is not null
           and (tg_op = 'INSERT' or old.pediu_atendente_em is distinct from new.pediu_atendente_em) then
            perform portal_chamado_garantir_aberto(new.chave, 'pediu atendente', new.atendente_nome);
        elsif tg_op = 'UPDATE' and old.bot_ligado and not new.bot_ligado and nullif(new.atendente_nome, '') is not null then
            perform portal_chamado_garantir_aberto(new.chave, 'equipe', new.atendente_nome);
        elsif tg_op = 'UPDATE' and nullif(new.atendente_nome, '') is not null
              and old.atendente_nome is distinct from new.atendente_nome then
            update portal_chamados set atendente_nome = new.atendente_nome
            where chave = new.chave and concluido_em is null and atendente_nome is null;
        end if;
    exception when others then
        raise warning 'portal_chamado_tg_atendimento (%): %', new.chave, sqlerrm;
    end;
    return null;
end $$;

do $$ begin
    if not exists (select 1 from pg_trigger where tgname = 'tg_portal_chamado_atendimento' and tgrelid = 'public.portal_atendimentos'::regclass) then
        create trigger tg_portal_chamado_atendimento
            after insert or update of pediu_atendente_em, bot_ligado, atendente_nome on public.portal_atendimentos
            for each row execute function public.portal_chamado_tg_atendimento();
    end if;
end $$;

-- Gatilho em mensagens_whatsapp: a pessoa escreveu e a conversa está na gaveta -> chamado novo (sai da gaveta).
-- Só mensagem recebida, de conversa da seção Portal, mais nova que a última conclusão (importação de conversa antiga
-- não reabre). Idempotente: várias mensagens seguidas abrem um só chamado.
create or replace function public.portal_chamado_tg_mensagem() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_concluido timestamptz;
begin
    if new.direcao is distinct from 'entrada' or new.chave_telefone is null then return null; end if;
    begin
        if not exists (select 1 from portal_chamados where chave = new.chave_telefone and concluido_em is null) then
            select max(concluido_em) into v_concluido from portal_chamados where chave = new.chave_telefone;
            if v_concluido is not null and coalesce(new.criado_em, now()) > v_concluido
               and exists (select 1 from portal_atendimentos where chave = new.chave_telefone) then
                perform portal_chamado_garantir_aberto(new.chave_telefone, 'mensagem', null, coalesce(new.criado_em, now()));
            end if;
        end if;
    exception when others then
        raise warning 'portal_chamado_tg_mensagem: %', sqlerrm;
    end;
    return null;
end $$;

do $$ begin
    if not exists (select 1 from pg_trigger where tgname = 'tg_portal_chamado_mensagem' and tgrelid = 'public.mensagens_whatsapp'::regclass) then
        create trigger tg_portal_chamado_mensagem
            after insert on public.mensagens_whatsapp
            for each row execute function public.portal_chamado_tg_mensagem();
    end if;
end $$;

-- Botão "Concluir". Sem chamado aberto (conversa só com o robô), abre e conclui na hora.
create or replace function public.portal_chamado_concluir(p_chave text, p_autor text, p_nota text default null)
returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint; v_autor text := coalesce(nullif(trim(p_autor), ''), 'Equipe CRM');
begin
    if p_chave is null or not exists (select 1 from portal_atendimentos where chave = p_chave) then
        raise exception 'Conversa do Portal não encontrada.';
    end if;
    v_id := portal_chamado_garantir_aberto(p_chave, 'equipe', v_autor);
    update portal_chamados
       set concluido_em = now(), concluido_por = v_autor, nota = nullif(left(trim(coalesce(p_nota, '')), 500), ''),
           atendente_nome = coalesce(atendente_nome, v_autor)
     where id = v_id;
    insert into log_atividade (filial, acao, autor, pessoa_ids, detalhes)
    values ('GLOBAL', 'portal_chamado_concluido', v_autor, '{}', jsonb_build_object('chave', p_chave, 'chamado', v_id));
    return v_id;
end $$;
revoke all on function public.portal_chamado_concluir(text, text, text) from public;
grant execute on function public.portal_chamado_concluir(text, text, text) to anon, authenticated;

-- Botão "Reabrir" na gaveta: reabre o último chamado concluído (continua sendo o mesmo atendimento).
create or replace function public.portal_chamado_reabrir(p_chave text, p_autor text)
returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint; v_autor text := coalesce(nullif(trim(p_autor), ''), 'Equipe CRM');
begin
    select id into v_id from portal_chamados where chave = p_chave and concluido_em is null;
    if v_id is not null then return v_id; end if;
    select id into v_id from portal_chamados where chave = p_chave and concluido_em is not null order by concluido_em desc limit 1;
    if v_id is null then raise exception 'Esta conversa não está na gaveta.'; end if;
    update portal_chamados set concluido_em = null, concluido_por = null where id = v_id;
    insert into log_atividade (filial, acao, autor, pessoa_ids, detalhes)
    values ('GLOBAL', 'portal_chamado_reaberto', v_autor, '{}', jsonb_build_object('chave', p_chave, 'chamado', v_id));
    return v_id;
end $$;
revoke all on function public.portal_chamado_reabrir(text, text) from public;
grant execute on function public.portal_chamado_reabrir(text, text) to anon, authenticated;

-- Estado do chamado por conversa (lista da seção e gaveta). na_gaveta = sem chamado aberto e com chamado concluído.
create or replace view public.vw_portal_chamado_estado with (security_invoker = true) as
select c.chave,
       a.id as aberto_id, a.aberto_em, a.origem as aberto_origem, a.atendente_nome as aberto_atendente,
       u.concluido_em as ultimo_concluido_em, u.concluido_por as ultimo_concluido_por, u.nota as ultima_nota,
       (a.id is null and u.concluido_em is not null) as na_gaveta
from (select distinct chave from public.portal_chamados) c
left join public.portal_chamados a on a.chave = c.chave and a.concluido_em is null
left join lateral (
    select p.concluido_em, p.concluido_por, p.nota from public.portal_chamados p
    where p.chave = c.chave and p.concluido_em is not null order by p.concluido_em desc limit 1
) u on true;
grant select on public.vw_portal_chamado_estado to anon, authenticated;

-- Índices do topo da seção Portal. Período em horário de Brasília: 'hoje', '7d' (últimos 7 dias) ou 'mes' (mês atual).
create or replace function public.portal_chamados_indices(p_periodo text default 'mes')
returns table (realizados bigint, em_aberto bigint, concluidos bigint, desde timestamptz)
language sql stable security definer set search_path = public as $$
    with d as (
        select case p_periodo
            when 'hoje' then date_trunc('day', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo'
            when '7d' then now() - interval '7 days'
            else date_trunc('month', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo'
        end as desde
    )
    select (select count(*) from portal_chamados where aberto_em >= d.desde),
           (select count(*) from portal_chamados where concluido_em is null),
           (select count(*) from portal_chamados where concluido_em >= d.desde),
           d.desde
    from d
$$;
revoke all on function public.portal_chamados_indices(text) from public;
grant execute on function public.portal_chamados_indices(text) to anon, authenticated;

-- Carga inicial: só quem está esperando uma pessoa agora (robô desligado e pediu atendente nos últimos 7 dias).
insert into public.portal_chamados (chave, aberto_em, origem, atendente_nome)
select a.chave, a.pediu_atendente_em, 'pediu atendente', a.atendente_nome
from public.portal_atendimentos a
where not a.bot_ligado
  and a.pediu_atendente_em > now() - interval '7 days'
on conflict (chave) where concluido_em is null do nothing;
