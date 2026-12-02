-- Aviso de Pix em aberto do Portal do Aluno (02/12/2026, autorizado pelo dono). AINDA NÃO RODADA.
--
-- O cron 'portal-responder' (migracao_portal_atendimento.sql) só chama a Edge Function quando há conversa esperando
-- resposta. Por isso o aviso de Pix em aberto (criação única do modelo portal_pix_em_aberto e envio) ganha um cron
-- próprio: a cada 5 min, das 9h às 19h55 de Brasília (12h-22h55 UTC), chama portal-responder {acao:"aviso_pix"}.
-- A função confere de novo o horário, só envia com o modelo APROVADO na Meta e o Portal reserva cada cobrança (um aviso
-- por cobrança). Rodar DEPOIS do deploy do portal-responder e do push do Portal (rotas /api/crm/pix-em-aberto e
-- /api/crm/pix-nao-vou-pagar).
select cron.unschedule('portal-aviso-pix') where exists (select 1 from cron.job where jobname = 'portal-aviso-pix');
select cron.schedule('portal-aviso-pix', '*/5 12-22 * * *', $$
    select public.executar_portal_responder('{"acao":"aviso_pix"}'::jsonb);
$$);

-- Conferência: select jobname, schedule from cron.job where jobname = 'portal-aviso-pix';
-- Para desligar: select cron.unschedule('portal-aviso-pix');
