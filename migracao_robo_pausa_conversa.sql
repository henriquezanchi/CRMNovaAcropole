-- Botão "Pausar robô" por conversa (29/11/2026, caso real: Rayssa, 27/11).
-- Ela pediu atendente, o Henrique entrou na conversa e o robô da campanha continuou
-- respondendo: o webhook chama o robô direto (sem passar por esta função) e a regra
-- daqui só olhava a ÚLTIMA mensagem nossa (que voltou a ser do robô depois da 1ª
-- resposta dele).
--   robo_pausado_em/por: preenchido quando alguém da equipe manda mensagem pelo CRM
--   (whatsapp-send), quando o contato pede atendente ou quando o robô passa a conversa
--   para humano; só sai quando alguém da equipe religa o robô na conversa.
alter table leads_inscricoes add column if not exists robo_pausado_em timestamptz;
alter table leads_inscricoes add column if not exists robo_pausado_por text;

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
join leads_inscricoes li on li."pessoaIdentificador" = u.pid
where u.direcao = 'entrada'
  and u.criado_em < now() - make_interval(secs => p_espera_segundos)
  and u.criado_em > now() - interval '23 hours'
  and not exists (select 1 from campanha_respostas_bot r where r.mensagem_id = u.id
                  and not (r.status = 'processando' and r.criado_em < now() - interval '5 minutes'))
  and coalesce(li.ia_sugestao_resposta, true) = true
  and li.robo_pausado_em is null
  -- Qualquer mensagem de uma pessoa da equipe nas últimas 48 h (não só a última nossa).
  and not exists (
      select 1 from mensagens_whatsapp s
      where s."pessoaIdentificador" = u.pid and s.direcao = 'saida'
        and coalesce(s.wa_status, '') <> 'falhou'
        and s.criado_em > now() - interval '48 hours'
        and s.atendente_nome in (select x.nome from usuarios_crm x where x.ativo and x.nome <> 'Scraper Automatico')
  )
order by u.criado_em
limit p_limite
$$;

-- Conversas em que alguém da equipe já escreveu nos últimos 7 dias ficam com o robô
-- pausado (inclui a da Rayssa).
update leads_inscricoes li
set robo_pausado_em = now(), robo_pausado_por = sub.nome
from (
    select distinct on (m."pessoaIdentificador") m."pessoaIdentificador" pid, m.atendente_nome nome
    from mensagens_whatsapp m
    where m.direcao = 'saida' and m.criado_em > now() - interval '7 days'
      and coalesce(m.wa_status, '') <> 'falhou'
      and m.atendente_nome in (select x.nome from usuarios_crm x where x.ativo and x.nome <> 'Scraper Automatico')
    order by m."pessoaIdentificador", m.criado_em desc
) sub
where li."pessoaIdentificador" = sub.pid and li.robo_pausado_em is null;
