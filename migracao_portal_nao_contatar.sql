-- Lista de exclusão do Portal (30/11/2026, pedido do dono): aluno do Portal que responde pedindo para não receber
-- mais mensagens ("sair", "parar", "não quero receber"...) entra aqui pelo whatsapp-webhook e é pulado em todos os
-- disparos do aviso de pagamento (portal-disparo). Chave = telefone (DDD + 8 últimos dígitos), como portal_contatos.
-- Se a pessoa disser em até 24 h que tocou/escreveu por engano, o webhook tira da lista.
create table if not exists public.portal_nao_contatar (
    chave text primary key,
    telefone text,
    criado_em timestamptz not null default now(),
    trecho text,
    origem text not null default 'whatsapp'
);
-- Sem policy: só as Edge Functions (service_role) leem e escrevem. A tela vê só a contagem (preparar).
alter table public.portal_nao_contatar enable row level security;
