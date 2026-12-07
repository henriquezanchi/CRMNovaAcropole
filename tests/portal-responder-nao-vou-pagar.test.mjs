import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
// Botão "Não vou pagar este" (decisão do dono, 02/12/2026): a resposta é sempre "cancelado", no Pix avulso e no do
// carrinho, sem falar em "vencer sozinho" (confunde). Por dentro o Portal só marca "expirado" (nada é cancelado na Cora).
const {default:ts}=await import(process.env.TYPESCRIPT_MODULE||'/workspace/BPO/node_modules/typescript/lib/typescript.js');
const src=(await readFile('supabase/functions/portal-responder/index.ts','utf8')).replace(/^import .*;\r?\n/gm,'').replace(/^export /gm,'');
const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const importados=['supabaseAdmin','chamarClaude','montarHistoricoWpp','ehRespostaAutomatica','chamarPortal','chaveTelefone','contatoDoPortal','MODELO_PIX_CARRINHO_EM_ABERTO','MODELO_PIX_EM_ABERTO','MODELO_PIX_ESCOLHA_MESES','MODELO_CONTRIBUICAO_RECEBIDA','MODELO_PORTAL','NOME_ROBO_PORTAL','NOME_TABELA_LEADS','NOME_TABELA_MENSAGENS','temTagNaoContatar','GRAPH_VERSION','PHONE_ID_PADRAO','TOKEN_PADRAO','MODELO_CONVITE_PORTAL','enviarModeloPor','escolherNumero','numerosDeEnvio','ultimaConversa'];
const naoChamar=async()=>{throw new Error('não deveria chamar o Portal no teste');};
const planoNaoVouPagar=new Function('Deno',...importados,js+'; return planoNaoVouPagar;')({env:{get(){return undefined;}},serve(){}},...importados.map(n=>n==='chamarPortal'?naoChamar:undefined));
const TEXTO='Pronto, cancelado! Quando quiser pagar, é só pedir um novo Pix por aqui ou pelo Portal.';

test('"Não vou pagar este" no Pix avulso responde "cancelado"',async()=>{
 const p=await planoNaoVouPagar('62999990001',{ok:true,mes:'dezembro/2026'});
 assert.equal(p.acao,'nao_vou_pagar');assert.deepEqual(p.mensagens,[TEXTO]);assert.equal(p.status,'nao_vou_pagar');
});

test('"Não vou pagar este" no Pix do carrinho responde o mesmo texto, sem "vencer sozinho"',async()=>{
 const p=await planoNaoVouPagar('62999990001',{ok:true,carrinho:true,mes:'contribuição de dezembro/2026 e Seminário A'});
 assert.deepEqual(p.mensagens,[TEXTO]);assert.equal(p.detalhe.carrinho,true);
 assert.doesNotMatch(p.mensagens[0],/vencer/);
});

test('"Não vou pagar este" sem Pix em aberto: mesma resposta; erro do Portal chama atendente',async()=>{
 const sem=await planoNaoVouPagar('62999990001',{ok:false,semPix:true});
 assert.deepEqual(sem.mensagens,[TEXTO]);assert.equal(sem.status,'nao_vou_pagar_sem_pix');
 const erro=await planoNaoVouPagar('62999990001',{erro:'falhou'});
 assert.equal(erro.acao,'atendente');
});
