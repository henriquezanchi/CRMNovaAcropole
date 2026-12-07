import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
// Escolha dos meses do Pix (decisão do dono, 07/12/2026): com mais de um mês em aberto o robô pergunta "Só o mais antigo"
// ou "Todos os abertos" (modelo portal_pix_escolha_meses); com um só, ou sem o modelo, segue o Pix do mais antigo.
const {default:ts}=await import(process.env.TYPESCRIPT_MODULE||'/workspace/BPO/node_modules/typescript/lib/typescript.js');
const src=(await readFile('supabase/functions/portal-responder/index.ts','utf8')).replace(/^import .*;\r?\n/gm,'').replace(/^export /gm,'');
const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const importados=['supabaseAdmin','chamarClaude','montarHistoricoWpp','ehRespostaAutomatica','chamarPortal','chaveTelefone','contatoDoPortal','MODELO_PIX_CARRINHO_EM_ABERTO','MODELO_PIX_EM_ABERTO','MODELO_PIX_ESCOLHA_MESES','MODELO_CONTRIBUICAO_RECEBIDA','MODELO_PORTAL','NOME_ROBO_PORTAL','NOME_TABELA_LEADS','NOME_TABELA_MENSAGENS','temTagNaoContatar','GRAPH_VERSION','PHONE_ID_PADRAO','TOKEN_PADRAO','MODELO_CONVITE_PORTAL','enviarModeloPor','escolherNumero','numerosDeEnvio','ultimaConversa'];
const chamadas=[];
const portalFalso=async(caminho,corpo)=>{chamadas.push({caminho,corpo});if(caminho==='/api/crm/pix')return{encontrado:true,emDia:false,mes:corpo.meses==='todos'?'contribuição de outubro, novembro e dezembro de 2026':'outubro/2026',valor:corpo.meses==='todos'?450:150,pix:'000-PIX-TESTE',pendencias:0,carrinho:corpo.meses==='todos'};throw new Error('rota inesperada '+caminho);};
const valores={chamarPortal:portalFalso,MODELO_PIX_ESCOLHA_MESES:'portal_pix_escolha_meses',chaveTelefone:(t)=>String(t).replace(/\D/g,'').slice(-10),contatoDoPortal:async()=>null,PHONE_ID_PADRAO:'111',TOKEN_PADRAO:'t'};
const {intencaoDireta,planoEscolhaMeses,planoPix,DEFINICAO_MODELO_PIX_ESCOLHA,MODELOS_AUTOMATICOS}=new Function('Deno',...importados,js+'; return {intencaoDireta,planoEscolhaMeses,planoPix,DEFINICAO_MODELO_PIX_ESCOLHA,MODELOS_AUTOMATICOS};')({env:{get(){return undefined;}},serve(){}},...importados.map(n=>valores[n]));

test('botões "Só o mais antigo" e "Todos os abertos" viram intenções próprias (também digitados)',()=>{
 assert.equal(intencaoDireta('Só o mais antigo','botao'),'pix_mais_antigo');
 assert.equal(intencaoDireta('Todos os abertos','botao'),'pix_todos');
 assert.equal(intencaoDireta('todos os abertos','texto'),'pix_todos');
 assert.equal(intencaoDireta('Receber código Pix','botao'),'pix');
 assert.equal(intencaoDireta('Não vou pagar este','botao'),'nao_vou_pagar');
});

test('mais de um mês em aberto: pergunta com o modelo (quantidade e total), sem gerar Pix',async()=>{
 chamadas.length=0;
 const p=await planoEscolhaMeses('62999990001','6299990001',{encontrado:true,primeiroNome:'Maria',pelaCora:true,quantidade:3,total:450,meses:[]});
 assert.equal(p.acao,'escolher_meses');assert.equal(p.status,'pix_escolha_enviada');
 assert.deepEqual(p.modelo.params,['Maria','3','R$ 450,00']);assert.equal(p.modelo.nome,'portal_pix_escolha_meses');
 assert.match(p.modelo.texto,/3 meses de contribuição em aberto, somando R\$ 450,00/);
 assert.equal(chamadas.length,0,'não pode gerar Pix na pergunta');
});

test('um mês só, Portal com erro ou escola fora da Cora: Pix do mais antigo, como sempre',async()=>{
 for(const abertos of [{encontrado:true,pelaCora:true,quantidade:1,total:150},{encontrado:true,erro:'falhou'},{encontrado:true,pelaCora:false,quantidade:0,total:0}]){
  chamadas.length=0;
  const p=await planoEscolhaMeses('62999990001','6299990001',abertos);
  assert.equal(p.acao,'pix');assert.equal(p.status,'pix_enviado');
  assert.deepEqual(chamadas[0].corpo,{telefone:'62999990001'});
 }
 const nao=await planoEscolhaMeses('62999990001','6299990001',{encontrado:false});
 assert.equal(nao.acao,'atendente');assert.equal(nao.status,'nao_encontrado');
});

test('"Todos os abertos" pede ao Portal meses:"todos" e fala do Pix único; "Só o mais antigo" pede como sempre',async()=>{
 chamadas.length=0;
 const todos=await planoPix('62999990001',undefined,'todos');
 assert.deepEqual(chamadas[0].corpo,{telefone:'62999990001',meses:'todos'});
 assert.match(todos.mensagens[0],/^Aqui está o seu Pix de contribuição de outubro, novembro e dezembro de 2026: R\$ 450,00\./);
 assert.equal(todos.detalhe.meses,'todos');
 chamadas.length=0;
 const um=await planoPix('62999990001');
 assert.deepEqual(chamadas[0].corpo,{telefone:'62999990001'});
 assert.match(um.mensagens[0],/contribuição de outubro\/2026: R\$ 150,00/);
});

test('modelo: UTILITY, pt_BR, dois botões de resposta rápida, criado pelo mecanismo dos automáticos',()=>{
 assert.equal(DEFINICAO_MODELO_PIX_ESCOLHA.category,'UTILITY');assert.equal(DEFINICAO_MODELO_PIX_ESCOLHA.language,'pt_BR');
 const botoes=DEFINICAO_MODELO_PIX_ESCOLHA.components.find(c=>c.type==='BUTTONS').buttons;
 assert.deepEqual(botoes.map(b=>b.text),['Só o mais antigo','Todos os abertos']);assert.ok(botoes.every(b=>b.type==='QUICK_REPLY'));
 assert.ok(MODELOS_AUTOMATICOS.some(m=>m.definicao.name==='portal_pix_escolha_meses'&&m.apelido==='pix_escolha'));
});
