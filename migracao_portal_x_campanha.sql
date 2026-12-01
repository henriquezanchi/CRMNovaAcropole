-- Resposta de campanha/aniversário de aluno do Portal fica com o robô da campanha (01/12/2026).
-- Caso real (30/11): Maria, aluna do Setor Universitário, agradeceu o parabéns e quem respondeu foi o robô do Portal,
-- porque o telefone dela está na lista do Portal. Regra: olha a última mensagem AUTOMÁTICA que mandamos para esse
-- telefone nas últimas 72 h. Se foi de campanha ou parabéns, a conversa é da campanha; se foi do Portal (ou não há
-- nenhuma), segue para o Portal. Mensagens da equipe não decidem (a equipe responde nas duas seções).

create or replace function public.portal_conversa_eh_campanha(p_chave text) returns boolean
language sql stable set search_path = public as $$
    select coalesce((
        select m.atendente_nome = 'Parabéns automático'
            or m.atendente_nome like 'Campanha %'
            or m.atendente_nome like 'Assistente da campanha%'
        from mensagens_whatsapp m
        where m.chave_telefone = p_chave
          and m.direcao = 'saida'
          and m.criado_em > now() - interval '72 hours'
          and coalesce(m.wa_status, '') <> 'falhou'
          and (m.atendente_nome in ('Parabéns automático', 'Robô do Portal', 'Disparo do Portal')
               or m.atendente_nome like 'Campanha %'
               or m.atendente_nome like 'Assistente da campanha%')
        order by m.criado_em desc
        limit 1), false)
$$;
revoke all on function public.portal_conversa_eh_campanha(text) from public, anon, authenticated;
grant execute on function public.portal_conversa_eh_campanha(text) to service_role;

-- Varredura do robô do Portal: não responde conversa que é da campanha.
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
      and not portal_conversa_eh_campanha(a.chave)
    order by u.criado_em
    limit p_limite
$$;
revoke all on function public.portal_conversas_aguardando(int, int) from public, anon, authenticated;
grant execute on function public.portal_conversas_aguardando(int, int) to service_role;

-- Varredura do robô das campanhas: não responde conversa que está na seção Portal (aluno falando do Portal).
create or replace function public.campanha_conversas_aguardando(p_espera_segundos integer, p_limite integer)
returns table(pessoa text, mensagem_id bigint, campanha_id bigint, recebida_em timestamp with time zone)
language sql stable as $function$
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
  and crm_robo_fora_motivo(u.pid) is null
  and not (exists (select 1 from portal_atendimentos pa where pa.chave = u.chave_telefone)
           and not portal_conversa_eh_campanha(u.chave_telefone))
order by u.criado_em
limit p_limite
$function$;
