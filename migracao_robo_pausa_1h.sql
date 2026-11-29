-- Pausa do robô por conversa: volta sozinho depois de 1 h de silêncio (29/11/2026, pedido do usuário).
-- Pausa automática (alguém da equipe escreveu, o contato pediu atendente, o robô passou para
-- humano): vale enquanto a última mensagem da conversa (qualquer lado) tiver menos de 1 h.
-- Passada 1 h sem ninguém escrever, o robô volta e responde o que ficou pendente.
-- Pausa pelo botão do CRM (robo_pausa_manual): só sai quando alguém religa.
alter table leads_inscricoes add column if not exists robo_pausa_manual boolean not null default false;

-- Motivo pelo qual o robô não deve responder agora (null = pode responder).
create or replace function crm_robo_fora_motivo(p_pid text)
returns text language sql stable as $$
with l as (
    select robo_pausado_em, robo_pausa_manual, ia_sugestao_resposta
    from leads_inscricoes where "pessoaIdentificador" = p_pid
),
ult as (
    select max(criado_em) em from mensagens_whatsapp
    where "pessoaIdentificador" = p_pid and coalesce(wa_status, '') <> 'falhou'
),
humano as (
    select exists (
        select 1 from mensagens_whatsapp s
        where s."pessoaIdentificador" = p_pid and s.direcao = 'saida'
          and coalesce(s.wa_status, '') <> 'falhou'
          and s.criado_em > now() - interval '48 hours'
          and s.atendente_nome in (select x.nome from usuarios_crm x where x.ativo and x.nome <> 'Scraper Automatico')
    ) tem
)
select case
    when l.ia_sugestao_resposta = false then 'IA desligada nesta conversa'
    when l.robo_pausado_em is not null and l.robo_pausa_manual then 'robô pausado pelo botão nesta conversa'
    when (l.robo_pausado_em is not null or h.tem) and u.em > now() - interval '1 hour'
        then 'conversa com a equipe (o robô volta depois de 1 h sem mensagens)'
    else null end
from l, ult u, humano h
$$;

create or replace function campanha_conversas_aguardando(p_espera_segundos int, p_limite int)
returns table (pessoa text, mensagem_id bigint, campanha_id bigint, recebida_em timestamptz)
language sql stable as $$
with leads as (
    select distinct on (f."pessoaIdentificador") f."pessoaIdentificador" pid, f.campanha_id
    from campanha_fila f join campanhas_whatsapp c on c.id = f.campanha_id
    where c.ativa and f.status = 'enviado'
    order by f."pessoaIdentificador", f.enviado_em desc
),
ultima as (
    select l.pid, l.campanha_id, m.id, m.direcao, m.criado_em
    from leads l
    cross join lateral (
        select id, direcao, criado_em from mensagens_whatsapp m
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
  and crm_robo_fora_motivo(u.pid) is null
order by u.criado_em
limit p_limite
$$;

-- Pausas já existentes: botão e mensagem da equipe gravavam o mesmo nome, então todas viram
-- automáticas (voltam depois de 1 h sem mensagens).
