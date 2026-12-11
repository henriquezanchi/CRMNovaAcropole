import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
// Varredura do Portal (10/12/2026, bloco D): "como pago?" não é "já paguei"; valores por mês vêm do Portal.
const {default:ts}=await import(process.env.TYPESCRIPT_MODULE||'/workspace/BPO/node_modules/typescript/lib/typescript.js');
const bruto=await readFile('supabase/functions/portal-responder/index.ts','utf8');
// Nomes importados lidos do próprio fonte (11/12/2026): a lista fixa ficava para trás a cada import novo e o teste quebrava.
const importados=[...bruto.matchAll(/^import\s*\{([^}]*)\}\s*from/gm)].flatMap((m)=>m[1].split(',').map((x)=>x.trim().replace(/^type\s+/,'').split(/\s+as\s+/).pop()).filter(Boolean));
const src=bruto.replace(/^import .*;\r?\n/gm,'').replace(/^export /gm,'');
const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {intencaoDireta,emAbertoDoAluno,promptDinamico}=new Function('Deno',...importados,js+'; return {intencaoDireta,emAbertoDoAluno,promptDinamico};')({env:{get(){return undefined;}},serve(){}},...importados.map(()=>undefined));

test('"já paguei" continua direto; pergunta sobre como pagar vai para a IA',()=>{
 for(const t of ['já paguei','Paguei ontem','ja pago','quitado','paguei mas ainda aparece em aberto']) assert.equal(intencaoDireta(t,'texto'),'ja_pagou',t);
 for(const t of ['como pago?','onde pago?','Posso pagar amanhã?','quando pago','tem como pagar na escola?','dá pra pagar em duas vezes?']) assert.equal(intencaoDireta(t,'texto'),null,t);
});

test('valores por mês do Portal (desconto/juros) substituem "meses × contribuição"; sem a lista, vale o de antes',()=>{
 const novo=emAbertoDoAluno({contribuicaoMensal:150,mesesEmAtraso:['outubro/2026'],proximoMesParaPagar:'dezembro/2026',totalPendencias:0,
  mesesEmAbertoComValor:[{mes:'outubro/2026',valor:153},{mes:'novembro/2026',valor:151.5},{mes:'dezembro/2026',valor:135}]});
 assert.equal(novo.parcial,439.5);assert.equal(novo.total,439.5);
 assert.match(novo.linha,/outubro\/2026: R\$ 153,00; novembro\/2026: R\$ 151,50; dezembro\/2026: R\$ 135,00 \| TOTAL sem pagamento localizado: R\$ 439,50/);
 const antigo=emAbertoDoAluno({contribuicaoMensal:150,mesesEmAtraso:['outubro/2026'],proximoMesParaPagar:'dezembro/2026',totalPendencias:20});
 assert.equal(antigo.parcial,300);assert.equal(antigo.total,320);
});

test('prompt diz onde o Pix cai conforme o Portal',()=>{
 assert.match(promptDinamico({nome:'Ana',pixCaiEm:'escola'},''),/Onde cai o Pix: na conta da própria escola/);
 assert.match(promptDinamico({nome:'Ana',pixCaiEm:'centralizadora'},''),/Onde cai o Pix: na conta centralizadora do Portal \(Nova Acrópole Barra do Garças\)/);
 assert.match(promptDinamico({nome:'Ana'},''),/Onde cai o Pix: \(não informado\)/);
});
