-- PIN provisório do diretor (07/12/2026): o PIN definido pelo administrador vale só para o
-- primeiro acesso; o painel obriga o diretor a criar o PIN dele antes de liberar os dados.
alter table painel_resultados_links add column if not exists pin_trocar boolean not null default false;

create or replace function painel_definir_pin(p_filial text, p_pin text, p_usuario text, p_senha_hash text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_link bigint;
begin
    if not exists (select 1 from usuarios_crm u where u.nome = p_usuario and u.senha_hash = p_senha_hash and u.eh_admin and u.ativo) then
        return jsonb_build_object('ok', false, 'erro', 'Usuário ou senha incorretos, ou sem permissão de administrador.');
    end if;
    if p_pin !~ '^[0-9]{6}$' then
        return jsonb_build_object('ok', false, 'erro', 'O PIN precisa ter exatamente 6 números.');
    end if;
    select id into v_link from painel_resultados_links
    where revogado_em is null and filiais = array[p_filial] order by id limit 1;
    if v_link is null then
        return jsonb_build_object('ok', false, 'erro', 'Esta escola ainda não tem painel.');
    end if;
    update painel_resultados_links
       set pin_hash = encode(extensions.digest(v_link::text || ':' || p_pin, 'sha256'), 'hex'),
           pin_definido_em = now(), pin_tentativas = 0, pin_bloqueado_ate = null,
           pin_trocar = true -- PIN do administrador é provisório: o diretor cria o dele no 1º acesso
     where id = v_link;
    delete from painel_sessoes where link_id = v_link; -- PIN novo derruba sessões antigas
    insert into log_atividade (filial, acao, autor, pessoa_ids, detalhes)
    values (p_filial, 'painel_pin_definido', p_usuario, '[]'::jsonb, jsonb_build_object('link_id', v_link, 'provisorio', true));
    return jsonb_build_object('ok', true, 'definido_em', now());
end $$;
revoke all on function painel_definir_pin(text, text, text, text) from public;
grant execute on function painel_definir_pin(text, text, text, text) to anon, authenticated, service_role;
