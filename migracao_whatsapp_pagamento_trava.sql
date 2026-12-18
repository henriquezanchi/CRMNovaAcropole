-- Trava de pagamento do WhatsApp (18/12/2026). Quando a Meta recusa modelos por pagamento pendente
-- (erro 131042), o estado de cada número fica gravado aqui e os envios automáticos (campanhas e
-- parabéns) param. Um envio de teste sai a cada 30 min por número; quando um modelo volta a ser
-- entregue, o número é liberado sozinho.
create table if not exists whatsapp_pagamento (
    phone_number_id text primary key,
    bloqueado boolean not null default false,
    bloqueado_desde timestamptz,
    ultimo_erro_msg_em timestamptz,   -- criado_em da mensagem mais nova que falhou por pagamento
    proximo_teste_em timestamptz,
    liberado_em timestamptz,
    avisado boolean,                  -- último estado já avisado ao administrador
    atualizado_em timestamptz not null default now()
);
alter table whatsapp_pagamento enable row level security;
drop policy if exists "leitura whatsapp_pagamento" on whatsapp_pagamento;
create policy "leitura whatsapp_pagamento" on whatsapp_pagamento for select using (true);

create or replace function tg_whatsapp_pagamento() returns trigger language plpgsql security definer set search_path = public as $$
declare
    v_phone text := coalesce(new.phone_number_id_meta, '1326399560550543'); -- sem número = agência
begin
    if new.direcao <> 'saida' or new.tipo <> 'template' then return new; end if;
    if new.wa_status = 'falhou' and coalesce(new.wa_status_erro::text, '') like '%131042%' then
        insert into whatsapp_pagamento as t (phone_number_id, bloqueado, bloqueado_desde, ultimo_erro_msg_em, proximo_teste_em)
        values (v_phone, true, now(), new.criado_em, now() + interval '30 minutes')
        on conflict (phone_number_id) do update set
            bloqueado = true,
            bloqueado_desde = case when t.bloqueado then t.bloqueado_desde else now() end,
            proximo_teste_em = case when t.bloqueado then t.proximo_teste_em else now() + interval '30 minutes' end,
            ultimo_erro_msg_em = greatest(coalesce(t.ultimo_erro_msg_em, new.criado_em), new.criado_em),
            atualizado_em = now();
    elsif new.wa_status in ('entregue', 'lido') then
        -- Só libera um modelo enviado DEPOIS da última falha por pagamento (entrega atrasada de antes não conta).
        update whatsapp_pagamento set bloqueado = false, liberado_em = now(), atualizado_em = now()
        where phone_number_id = v_phone and bloqueado and new.criado_em > coalesce(ultimo_erro_msg_em, '-infinity');
    end if;
    return new;
exception when others then
    raise warning 'tg_whatsapp_pagamento: %', sqlerrm;
    return new;
end $$;

drop trigger if exists whatsapp_pagamento_estado on mensagens_whatsapp;
create trigger whatsapp_pagamento_estado after insert or update of wa_status, wa_status_erro on mensagens_whatsapp
    for each row execute function tg_whatsapp_pagamento();

-- Reserva o envio de teste do número (um a cada 30 min). Devolve true para quem pode testar agora.
create or replace function whatsapp_pagamento_reservar_teste(p_phone text) returns boolean
language plpgsql security definer set search_path = public as $$
declare v_ok boolean;
begin
    update whatsapp_pagamento set proximo_teste_em = now() + interval '30 minutes', atualizado_em = now()
    where phone_number_id = p_phone and bloqueado and coalesce(proximo_teste_em, now()) <= now()
    returning true into v_ok;
    return coalesce(v_ok, false);
end $$;
revoke all on function whatsapp_pagamento_reservar_teste(text) from public, anon, authenticated;

-- Estado de hoje: números cujo último modelo com resultado foi falha por pagamento.
insert into whatsapp_pagamento (phone_number_id, bloqueado, bloqueado_desde, ultimo_erro_msg_em, proximo_teste_em, avisado)
select f.phone, true, f.desde, f.ultimo, now(), true
from (
    select coalesce(phone_number_id_meta, '1326399560550543') phone, min(criado_em) desde, max(criado_em) ultimo
    from mensagens_whatsapp
    where direcao = 'saida' and tipo = 'template' and wa_status = 'falhou' and wa_status_erro::text like '%131042%'
      and criado_em > now() - interval '3 days'
    group by 1
) f
where not exists (
    select 1 from mensagens_whatsapp m
    where coalesce(m.phone_number_id_meta, '1326399560550543') = f.phone and m.direcao = 'saida' and m.tipo = 'template'
      and m.wa_status in ('entregue', 'lido') and m.criado_em > f.ultimo
)
on conflict (phone_number_id) do nothing;
