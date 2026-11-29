-- Modelo "Você conseguiu ir?" (pergunta_presenca_evento, aprovado na Meta em 29/11/2026)
-- para quem se inscreveu num evento e não teve presença registrada.
update campanhas_whatsapp
set config = coalesce(config, '{}'::jsonb)
  || jsonb_build_object('template_sem_presenca', 'pergunta_presenca_evento')
  || jsonb_build_object('corpos', coalesce(config->'corpos', '{}'::jsonb) || jsonb_build_object(
       'pergunta_presenca_evento',
       E'Oi, {{1}}! Aqui é {{2}}, da Nova Acrópole {{3}}, tudo bem?\n\nVi que você se inscreveu {{4}} {{5}}. Você conseguiu ir?\n\nSe foi, conta pra gente o que achou. Se não deu, sem problema, te aviso das próximas atividades.'))
where slug in ('relacionamento-barra-2026-11', 'relacionamento-garavelo-2026-11', 'relacionamento-jatai-2026-11');

select slug, config->>'template_sem_presenca' as modelo, config->'corpos' ? 'pergunta_presenca_evento' as tem_corpo
from campanhas_whatsapp where config ? 'template_sem_presenca';
