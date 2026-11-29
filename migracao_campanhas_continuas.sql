-- Campanhas contínuas, uma por escola (29/11/2026, pedido do usuário: "não existe isso de
-- 'termina amanhã'. Nós temos 250 mensagens por dia, e temos que enviar").
-- Cada escola ativa (menos Alto da Glória, por enquanto) tem UMA campanha sem data de fim
-- (config.continua). Todo dia, antes de planejar, o agendador (campanha-whatsapp):
--   * escolhe o assunto: a próxima atividade aberta da escola nos próximos 21 dias (modelo
--     convite_palestra) ou, sem atividade, relacionamento (contato_ulisses para quem foi a um
--     evento, pergunta_presenca_evento para quem se inscreveu e não foi, contato_inicial para
--     os demais);
--   * divide o teto do dia entre as escolas (raiz do tamanho do banco a convidar; escola com
--     atividade pesa 1,5), e o que uma escola não usar passa para as seguintes.
-- Cada pessoa recebe no máximo um convite por campanha contínua (regra de sempre da fila).
alter table campanha_fila add column if not exists evento_id bigint;

-- 250 conversas iniciadas por dia (pedido do usuário). A rampa e os freios de qualidade continuam.
update campanha_parametros set teto_diario = 250, atualizado_em = now() where id = 1;

insert into campanhas_whatsapp
    (slug, nome, evento_id, filiais, template_convite, template_followup, template_idioma, atendente,
     evento_com_artigo, evento_data_curta, cota_diaria, janela_inicio, janela_fim, inicio, fim_convites, fim_followup, ativa, config)
select
    'continua-' || trim(both '-' from regexp_replace(lower(translate(f.nome,
        'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇáàâãäéèêëíìîïóòôõöúùûüç', 'AAAAAEEEEIIIIOOOOOUUUUCaaaaaeeeeiiiiooooouuuuc')), '[^a-z0-9]+', '-', 'g')),
    'Contínua - ' || f.nome,
    null, array[f.nome], 'contato_ulisses', null, 'pt_BR', 'Henrique',
    null, null, 0, '08:30', '20:00',
    -- Garavelo, Barra e Jataí têm campanha de relacionamento até 30/11.
    case when f.nome in ('Goiânia - Garavelo', 'Barra do Garças/MT', 'Jataí') then date '2026-12-01' else current_date end,
    date '2099-12-31', date '2099-12-31', true,
    jsonb_build_object(
        'continua', true,
        'escola', f.nome,
        'modo', 'relacionamento',
        'percentual_maximo_followup', 0,
        'template_sem_presenca', 'pergunta_presenca_evento',
        'template_fallback', 'contato_inicial',
        'presenca_desde', (current_date - 365)::text,
        'padrao_grupo_a', '%filosofia para viver%',
        'corpos', coalesce((select config->'corpos' from campanhas_whatsapp where slug = 'dmf-2026'), '{}'::jsonb)
                  || coalesce((select config->'corpos' from campanhas_whatsapp where slug = 'relacionamento-garavelo-2026-11'), '{}'::jsonb)
                  || jsonb_build_object('contato_inicial', E'Olá, {{1}}! Aqui quem fala é {{2}}, da Nova Acrópole {{3}}. Tudo bem?\n\nEstou entrando em contato pois você sempre demonstrou interesse na Filosofia, nas ideias que a Nova Acrópole tenta trazer através do curso de filosofia, das palestras, dos nossos vídeos no YouTube.')
    )
from filiais f
where f.ativo and f.nome <> 'Goiânia - Alto da Glória'
on conflict do nothing;
