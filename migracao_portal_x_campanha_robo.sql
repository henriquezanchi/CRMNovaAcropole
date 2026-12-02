-- Resposta do robô do Portal não decide de quem é a conversa (02/12/2026).
-- Caso real Maria (Setor Universitário): agradeceu o parabéns, o robô do Portal respondeu (antes da regra de 01/12)
-- e essa resposta passou a ser a "última mensagem automática", puxando a conversa para o Portal por 72 h.
-- Agora só decidem as mensagens que nós iniciamos: parabéns/campanha (CRM) e disparo/aviso do Portal (Portal).

create or replace function public.portal_conversa_eh_campanha(p_chave text) returns boolean
language sql stable set search_path = public as $$
    select coalesce((
        select m.atendente_nome = 'Parabéns automático'
            or m.atendente_nome like 'Campanha %'
            or m.atendente_nome like 'Assistente da campanha%'
        from mensagens_whatsapp m
        where m.chave_telefone = p_chave
          and m.direcao = 'saida'
          and m.criado_em > now() - interval '72 hours'
          and coalesce(m.wa_status, '') <> 'falhou'
          and (m.atendente_nome in ('Parabéns automático', 'Disparo do Portal', 'Aviso automático do Portal')
               or m.atendente_nome like 'Campanha %'
               or m.atendente_nome like 'Assistente da campanha%')
        order by m.criado_em desc
        limit 1), false)
$$;
revoke all on function public.portal_conversa_eh_campanha(text) from public, anon, authenticated;
grant execute on function public.portal_conversa_eh_campanha(text) to service_role;

-- Tira a conversa da Maria da seção Portal (volta para a lista geral do WhatsApp).
delete from portal_atendimentos where chave = '6296729453';
