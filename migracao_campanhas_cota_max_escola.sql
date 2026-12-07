-- 07/12/2026, pedido do dono: cota máxima diária de convites por escola, para que no máximo 40% da receita
-- mensal da escola (fixo R$4,96/membro + média de comissões ago-nov) vá para a Meta (60% de folga).
-- Conta: máximo/dia = receita/mês x 0,4 / (30 dias x 85% entregues x R$0,35). Setor Universitário fica fora.
update public.campanhas_whatsapp c
   set config = coalesce(c.config,'{}'::jsonb) || jsonb_build_object('cota_max', v.max)
  from (values
    ('continua-goiania-jardim-america', 73), ('continua-rio-verde', 30), ('continua-jatai', 4),
    ('continua-goiania-ii', 19), ('continua-goiania-eldorado', 12), ('continua-goiania-setor-oeste', 12),
    ('continua-goiania-cidade-jardim', 10), ('continua-goiania-garavelo', 9), ('continua-barra-do-garcas-mt', 9),
    ('continua-catalao', 7)) as v(slug, max)
 where c.slug = v.slug;
update public.campanhas_whatsapp set cota_diaria = least(cota_diaria, (config->>'cota_max')::int)
 where config ? 'cota_max';
update public.campanha_parametros set teto_total_campanhas = 200, atualizado_em = now() where id = 1;

-- Hoje: corta o que ainda está na fila acima da cota de cada escola (volta a ser candidato amanhã).
with hoje as (select (date_trunc('day', now() at time zone 'America/Sao_Paulo')) at time zone 'America/Sao_Paulo' as ini),
enviados as (
  select f.campanha_id, count(*) n from public.campanha_fila f, hoje
   where f.agendado_para >= hoje.ini and f.status = 'enviado' group by 1),
pend as (
  select f.id, f.campanha_id, row_number() over (partition by f.campanha_id order by f.agendado_para, f.id) rn
    from public.campanha_fila f, hoje where f.agendado_para >= hoje.ini and f.status = 'pendente')
update public.campanha_fila f set status = 'cancelado', motivo = 'cota máxima da escola (40% da receita)'
  from pend p join public.campanhas_whatsapp c on c.id = p.campanha_id
  left join enviados e on e.campanha_id = p.campanha_id
 where f.id = p.id and c.config ? 'cota_max'
   and p.rn > greatest(0, (c.config->>'cota_max')::int - coalesce(e.n, 0));

insert into public.log_atividade (filial, acao, autor, detalhes)
values ('GLOBAL', 'campanhas_cota_max_escola', 'Claude (pedido do usuário)',
 jsonb_build_object('folga', '60%', 'teto_total', 200, 'preco_estimado', 0.35, 'entrega', 0.85));
