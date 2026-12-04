import {test} from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
// Rodízio dos envios automáticos entre a agência e os números de disparo (04/12/2026): limite por portfólio e
// "conversa não troca de número" (supabase/functions/_shared/numeros-disparo.ts).
const {default:ts}=await import(process.env.TYPESCRIPT_MODULE||'/workspace/BPO/node_modules/typescript/lib/typescript.js');
const src=(await readFile('supabase/functions/_shared/numeros-disparo.ts','utf8')).replace(/^import [\s\S]*?;\r?\n/gm,'').replace(/^export /gm,'');
const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {escolherNumero,vagasDoNumero,vagasTotais}=new Function('Deno','supabaseAdmin','NOME_TABELA_MENSAGENS','decifrarToken','GRAPH_VERSION','PHONE_ID_PADRAO','TOKEN_PADRAO',
 js+'; return {escolherNumero,vagasDoNumero,vagasTotais};')({env:{get(){return undefined;}}},undefined,'mensagens_whatsapp',undefined,'v21.0','AG','tok');

const n=(id,portfolio,limite,usados24h)=>({id,nome:id,extra:id!=='AG',waba:null,token:'t',portfolio,limite,qualidade:'GREEN',status:'CONNECTED',usados24h});
const diasAtras=(d)=>new Date(Date.now()-d*24*3600*1000).toISOString();

test('vagas são do portfólio: dois números no mesmo portfólio dividem o limite',()=>{
 const pool=[n('AG','aletheia',250,100),n('D1','goiania',250,200),n('D2','goiania',250,40)];
 assert.equal(vagasDoNumero(pool[1],pool,10),0);
 assert.equal(vagasDoNumero(pool[2],pool,10),0);
 assert.equal(vagasTotais(pool,10),140);
});

test('sem conversa: vai pelo número de mais folga',()=>{
 const pool=[n('AG','a',250,200),n('D1','b',250,10)];
 assert.equal(escolherNumero(pool,null,10).id,'D1');
});

test('conversa recente fica no mesmo número; sem vaga nele, espera (não troca)',()=>{
 const pool=[n('AG','a',250,240),n('D1','b',250,10)];
 assert.equal(escolherNumero(pool,{phoneId:'AG',em:diasAtras(1)},5).id,'AG');
 assert.equal(escolherNumero(pool,{phoneId:'AG',em:diasAtras(1)},10),null);
});

test('conversa antiga com número cheio: vai por outro; número fora do rodízio: vai por outro',()=>{
 const pool=[n('AG','a',250,240),n('D1','b',250,10)];
 assert.equal(escolherNumero(pool,{phoneId:'AG',em:diasAtras(10)},10).id,'D1');
 assert.equal(escolherNumero(pool,{phoneId:'X9',em:diasAtras(1)},10).id,'D1');
});

test('nenhum número com vaga: espera',()=>{
 const pool=[n('AG','a',250,245),n('D1','b',250,250)];
 assert.equal(escolherNumero(pool,null,10),null);
});
