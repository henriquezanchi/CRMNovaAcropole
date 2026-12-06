-- 06/12/2026, pedido do usuário: "Mande 1.000 mensagens por dia [para as escolas], distribuindo de acordo com os
-- critérios e os números disponíveis. O restante será utilizado pelo Portal."
-- Teto total das campanhas (soma de todos os números) + tetos por número para chegar lá:
--   agência (TIER_250, portfólio Aletheia; também usado pelo Portal): mantém a rampa (hoje 100)
--   +55 62 3193-1452 (TIER_250, portfólio LUIZ HENRIQUE): 240
--   +55 62 3193-1307 (TIER_2K, portfólio novo): 660
--   +55 62 3193-1564 (TIER_2K, mesmo portfólio): ainda desligado ("Usar nos disparos"); quando ligar, entra na soma,
--     começando na rampa (teto_inicial), e o teto total segura em 1.000.
-- Os freios de qualidade continuam valendo por número (amarelo = 30%, vermelho/retenções = para; fora do verde o teto
-- volta a teto_inicial no ajuste do dia seguinte).
alter table public.campanha_parametros add column if not exists teto_total_campanhas integer;
update public.campanha_parametros set teto_total_campanhas = 1000, atualizado_em = now() where id = 1;
update public.whatsapp_conexoes set teto_campanha = 240, teto_ajustado_em = (now() at time zone 'America/Sao_Paulo')::date
 where phone_number_id = '1421016817770965';
update public.whatsapp_conexoes set teto_campanha = 660, teto_ajustado_em = (now() at time zone 'America/Sao_Paulo')::date
 where phone_number_id = '1508658578993889';
insert into public.log_atividade (filial, acao, autor, detalhes)
values ('GLOBAL', 'campanhas_teto_total', 'Claude (pedido do usuário)',
 jsonb_build_object('teto_total_campanhas', 1000, '1421016817770965', 240, '1508658578993889', 660));
