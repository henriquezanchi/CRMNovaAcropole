-- Relatório de WhatsApp das últimas 24 h + conversas esperando a equipe (30/11/2026, pedido do usuário).
-- Só consultas no banco: não usa IA nem a API da Meta, não tem custo.

-- Conversas que o robô passou para a equipe (ou em que o contato pediu atendente) e que ninguém da
-- equipe respondeu ainda pelo CRM. Somem da lista quando alguém responde ou religa o robô.
create or replace function crm_conversas_esperando_equipe()
returns table (pessoa text, nome text, filial text, motivo text, desde timestamptz)
language sql stable as $$
select li."pessoaIdentificador"::text, li."pessoaNome", li.filial,
       coalesce(nullif(li.lembrete_nota, ''), li.robo_pausado_por), li.robo_pausado_em
from leads_inscricoes li
where li.robo_pausado_em is not null
  and li.robo_pausado_por in ('Pedido de atendente', 'Passado para atendente')
  and li.lixeira_em is null
  and not exists (
      select 1 from mensagens_whatsapp s
      where s."pessoaIdentificador"::text = li."pessoaIdentificador"::text and s.direcao = 'saida'
        and s.criado_em > li.robo_pausado_em and coalesce(s.wa_status, '') <> 'falhou'
        and s.atendente_nome in (select x.nome from usuarios_crm x where x.ativo and x.nome <> 'Scraper Automatico')
  )
order by li.robo_pausado_em
$$;

create or replace function crm_relatorio_whatsapp_24h()
returns jsonb
language sql stable as $$
with
saida as (
    select m.*, substring(coalesce(m.wa_status_erro::text, '') from '"code": ?([0-9]+)') as codigo
    from mensagens_whatsapp m
    where m.direcao = 'saida' and m.criado_em > now() - interval '24 hours'
),
entrada as (
    select m.* from mensagens_whatsapp m
    where m.direcao = 'entrada' and m.criado_em > now() - interval '24 hours'
),
equipe as (select x.nome from usuarios_crm x where x.ativo and x.nome <> 'Scraper Automatico'),
origem as (
    select case
        when s.atendente_nome ilike 'Campanha%' then 'Convites de campanha'
        when s.atendente_nome ilike 'Parab%' then 'Aniversário'
        when s.atendente_nome ilike 'Rob% do Portal%' then 'Robô do Portal'
        when s.atendente_nome ilike '%IA%' or s.atendente_nome ilike '%bot%' or s.atendente_nome ilike 'Rob%' or s.atendente_nome ilike 'Assistente%' then 'Robô (respostas)'
        when s.atendente_nome in (select nome from equipe) then 'Equipe'
        else 'Outros' end as origem, s.wa_status
    from saida s
),
convites as (
    select f.filial, f.status from campanha_fila f
    where f.tipo = 'convite' and coalesce(f.enviado_em, f.agendado_para) > now() - interval '24 hours'
),
convidados as (
    select distinct f."pessoaIdentificador"::text as pid, f.enviado_em
    from campanha_fila f where f.status = 'enviado' and f.enviado_em > now() - interval '24 hours'
),
saude as (
    select distinct on (h.phone_number_id) h.phone_number_id, h.nome, h.numero, h.status, h.quality_rating,
           h.messaging_limit_tier, h.ok, h.problema, h.verificado_em
    from whatsapp_saude_conta h order by h.phone_number_id, h.verificado_em desc
)
select jsonb_build_object(
    'gerado_em', now(),
    'saida_total', (select count(*) from saida),
    'saida_status', (select coalesce(jsonb_object_agg(st, n), '{}') from (select coalesce(wa_status, '?') st, count(*) n from saida group by 1) a),
    'saida_origem', (select coalesce(jsonb_agg(jsonb_build_object('origem', origem, 'total', n, 'falhas', f) order by n desc), '[]')
                     from (select origem, count(*) n, count(*) filter (where wa_status = 'falhou') f from origem group by 1) a),
    'erros', (select coalesce(jsonb_agg(jsonb_build_object('codigo', codigo, 'total', n) order by n desc), '[]')
              from (select coalesce(codigo, 'sem código') codigo, count(*) n from saida where wa_status = 'falhou' group by 1) a),
    'fora_do_horario', (select count(*) from saida s where s.atendente_nome ilike 'Campanha%'
                        and extract(hour from s.criado_em at time zone 'America/Sao_Paulo') not between 8 and 19),
    'recebidas', (select count(*) from entrada),
    'pessoas_que_escreveram', (select count(distinct coalesce(e."pessoaIdentificador"::text, e.telefone_whatsapp)) from entrada e),
    'responderam_convite', (select count(*) from convidados c where exists (
                              select 1 from mensagens_whatsapp m where m."pessoaIdentificador"::text = c.pid
                                and m.direcao = 'entrada' and m.criado_em > c.enviado_em)),
    'convidados', (select count(*) from convidados),
    'robo', (select coalesce(jsonb_object_agg(status, n), '{}') from (
               select split_part(status, ':', 1) status, count(*) n from campanha_respostas_bot
               where criado_em > now() - interval '24 hours' group by 1) a),
    'passadas_para_equipe_24h', (select count(*) from leads_inscricoes where robo_pausado_em > now() - interval '24 hours'
                                  and robo_pausado_por in ('Pedido de atendente', 'Passado para atendente')),
    'esperando_equipe', (select count(*) from crm_conversas_esperando_equipe()),
    'convites_por_escola', (select coalesce(jsonb_agg(jsonb_build_object('filial', filial, 'enviados', e, 'na_fila', p, 'cancelados', c) order by e desc), '[]')
                            from (select coalesce(filial, '?') filial, count(*) filter (where status = 'enviado') e,
                                         count(*) filter (where status in ('pendente', 'enviando')) p,
                                         count(*) filter (where status = 'cancelado') c from convites group by 1) a),
    'saida_por_hora', (select coalesce(jsonb_agg(jsonb_build_object('hora', h, 'total', n, 'falhas', f) order by h), '[]') from (
                         select to_char(date_trunc('hour', criado_em) at time zone 'America/Sao_Paulo', 'YYYY-MM-DD"T"HH24') h,
                                count(*) n, count(*) filter (where wa_status = 'falhou') f from saida group by 1) a),
    'contas', (select coalesce(jsonb_agg(to_jsonb(saude)), '[]') from saude)
)
$$;

grant execute on function crm_conversas_esperando_equipe() to anon, authenticated;
grant execute on function crm_relatorio_whatsapp_24h() to anon, authenticated;
