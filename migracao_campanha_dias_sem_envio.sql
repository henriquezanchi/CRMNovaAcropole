-- Dias sem envio de campanha (pedido do dono, 19/12/2026): Natal e Ano-Novo.
-- campanha-whatsapp não planeja nem envia convite nesses dias; o que estiver na fila vai para o próximo dia com envio.
alter table campanha_parametros add column if not exists dias_sem_envio date[] not null default '{}';
update campanha_parametros set dias_sem_envio = array['2026-12-24','2026-12-25','2026-12-31','2027-01-01']::date[] where id = 1;
