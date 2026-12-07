-- Painel de resultados: cada link de escola passa a mostrar todas as campanhas da escola
-- (contínua, turma, eventos, relacionamento, aniversário), não só as de novembro (07/12/2026).
-- Contínua primeiro (a campanha do dia a dia), depois as demais da mais nova para a mais antiga.
-- O link da coordenação (todas as escolas) ganha as campanhas que faltavam.
with por_link as (
  select l.id,
    (select array_agg(c.slug order by (c.config->>'continua') is not null desc, c.inicio desc nulls last, c.id desc)
       from campanhas_whatsapp c
      where (l.filiais is null or c.filiais && l.filiais)
        and (c.ativa or exists (select 1 from campanha_fila f where f.campanha_id = c.id and f.status = 'enviado'))) slugs
  from painel_resultados_links l
  where l.revogado_em is null and (l.filiais is null or array_length(l.filiais, 1) = 1)
)
update painel_resultados_links l set campanhas = coalesce(p.slugs, '{}')
from por_link p where p.id = l.id;

insert into log_atividade (filial, acao, autor, detalhes)
values ('GLOBAL', 'painel_links_todas_campanhas', 'Claude', jsonb_build_object('motivo', 'links das escolas sem as campanhas contínuas'));
