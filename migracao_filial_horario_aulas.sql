-- Horário das aulas do Curso de Filosofia para Viver, por escola (30/11/2026, pedido do usuário).
-- O robô usa este texto quando a pessoa pergunta dias/horários, mesmo sem turma aberta.
alter table filiais add column if not exists horario_aulas text;

update filiais set horario_aulas = 'durante a semana, à noite, das 20h às 22h'
where horario_aulas is null and nome not in ('Catalão', 'Barra do Garças/MT');

update filiais set horario_aulas = 'durante a semana, à noite, das 19h30 às 21h30'
where horario_aulas is null and nome in ('Catalão', 'Barra do Garças/MT');

select nome, horario_aulas from filiais where ativo order by nome;
