-- Escola que só responde (04/12/2026, pedido do dono): Alto da Glória não recebe nenhuma mensagem por
-- iniciativa nossa (convite, parabéns, modelo, reengajamento). Se a pessoa escrever, o robô responde e
-- indica o contato direto da escola (contato_escola).
alter table public.filiais add column if not exists somente_responder boolean not null default false;
alter table public.filiais add column if not exists contato_escola text;

update public.filiais
   set somente_responder = true,
       ia_reengajamento_janela_habilitado = false
 where nome = 'Goiânia - Alto da Glória';

-- Campanhas dela continuam ativas só para o robô responder quem já foi convidado; nenhuma cota.
update public.campanhas_whatsapp set cota_diaria = 0 where slug = 'turma-alto-da-gloria-2026';
