# Conectar um número de disparo do WhatsApp (passo a passo)

Número de disparo é um número de WhatsApp que **não é de nenhuma escola**. Ele só serve para dividir os envios
automáticos (convites das campanhas e avisos do Portal do Aluno) com o número da agência. Cada **portfólio** da Meta
tem o próprio limite diário (começa em 250 pessoas por dia), então cada número em um portfólio diferente soma mais 250.
Dois números no mesmo portfólio dividem os mesmos 250: por isso, de preferência, **um portfólio para cada número**.

Números já criados: +55 62 3193-1307 (portfólio "Nova Acrópole Goiânia", 1648947645391629, conta do WhatsApp
2311148512998676; verificação da empresa em análise). A seguir: 3193-1452 e 3193-1564.
O +55 62 3190-2994 **não é mais usado** (fica desligado; não conectar como número de disparo).

## Parte 1: na Meta (business.facebook.com)

1. **Portfólio.** Use um portfólio que ainda não tenha número de disparo (ou crie um novo em
   Configurações do negócio > Informações do negócio). Quem conecta precisa ter **acesso total** ao portfólio.
2. **Conta do WhatsApp.** Configurações do negócio > Contas > Contas do WhatsApp > Adicionar > Criar uma conta.
   Nome de exibição: "Nova Acrópole" (a Meta analisa o nome).
3. **Número.** No Gerenciador do WhatsApp da conta: Números de telefone > Adicionar número. Escolha verificar
   **por ligação** (os números da BRDID não recebem SMS) e digite o código que a ligação disser.
   **Não instale o WhatsApp no celular com esse número**: ele é só de API.
4. **Cartão.** Configurações do negócio > Cobrança e pagamentos > **Contas de mensagens** > escolha a conta do
   WhatsApp do número > Adicionar forma de pagamento (cartão). Sem cartão, a Meta recusa os envios (erro 131042).
5. (Recomendado) **Verificação da empresa** do portfólio na Central de Segurança: aumenta o limite com o tempo.

## Parte 2: no CRM (Gerenciar Filiais > Números de disparo)

1. Clique em **Conectar número de disparo** e confirme com a sua senha do CRM.
2. Na janela da Meta, escolha o **portfólio**, a **conta do WhatsApp** e o **número** já verificado. Conclua.
3. O número aparece na lista como **Desligado**. Se aparecer "Meta: PENDING", clique em **Registrar na API**.
4. Clique em **Copiar modelos da agência**. Todos os modelos aprovados da agência (inclusive os do Portal:
   portal_contribuicao_disponivel, portal_pix_em_aberto, portal_pix_carrinho_em_aberto, portal_aluno_convite) vão
   para análise na conta do número. Acompanhe em **Ver modelos** (de minutos a 24 h). Modelo que ainda não estava
   aprovado na agência fica de fora; clique de novo depois (os que já existem são pulados).
5. Com os modelos **aprovados** e o **cartão** cadastrado, ligue **Usar nos disparos**.
6. (Opcional) **Teto diário**: quantas pessoas por dia este número pode receber nas campanhas. Em branco, começa no
   teto inicial das campanhas (hoje 200) e sobe 25 por dia depois de 3 dias com qualidade verde.

## Como os envios são divididos

- Campanhas: cada convite sai pelo número com mais folga entre a agência e os números de disparo ligados que têm o
  modelo aprovado. A 2ª tentativa sai pelo mesmo número do convite.
- Avisos do Portal (aviso de pagamento e Pix em aberto): divididos do mesmo jeito, até o limite da Meta de cada
  portfólio.
- **Quem já conversou com a gente por um número continua recebendo por ele** (nos últimos 7 dias, espera vaga nele em
  vez de trocar). As respostas sempre saem pelo número em que a pessoa escreveu.
- Número com qualidade vermelha, fora do ar na Meta ou sem o modelo aprovado fica fora do rodízio sozinho.
- Desligar "Usar nos disparos" para tudo por aquele número, inclusive as respostas a quem escreveu para ele.
