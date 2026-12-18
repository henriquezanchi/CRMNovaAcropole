// Rodar: deno run tests/robo-escola.deno.ts (regras fixas do robô: ficha da escola, vaga no Ulisses, validação de nome/e-mail).
import { emailValido, nomeCompletoValido, ditoPelaPessoa, nucleoFilial, vagaDaEscola, textoFichaEscola } from "../supabase/functions/_shared/robo-escola.ts";
const ok = (c: boolean, m: string) => { if (!c) throw new Error("FALHOU: " + m); };
ok(emailValido("maria.g@gmail.com"), "email ok"); ok(!emailValido("maria@gmail"), "sem tld"); ok(!emailValido("a b@x.com"), "espaço");
ok(nomeCompletoValido("Maria das Graças Silva"), "nome"); ok(!nomeCompletoValido("Maria"), "só 1"); ok(!nomeCompletoValido("Maria 123"), "número");
ok(ditoPelaPessoa("Maria.G@gmail.com", "Lead: meu email é maria.g@gmail.com"), "dito"); ok(!ditoPelaPessoa("x@y.com", "Lead: oi"), "não dito");
const ev = { filiaisEventos: [
 { ativo: true, filial: { id: 15, labelBotaoLandingPage: "Goiânia - Jardim América" }, produtos: [{ id: 1, dataEvento: Date.parse("2027-01-20T23:00:00Z") }] },
 { ativo: true, filial: { id: 14, labelBotaoLandingPage: "Ap. de Goiânia - Garavelo" }, produtos: [{ id: 2, dataEvento: Date.parse("2027-01-21T23:00:00Z") }] },
 { ativo: true, filial: { id: 65, labelBotaoLandingPage: "Goiânia - Goiania 2" }, produtos: [{ id: 3, dataEvento: Date.parse("2027-01-19T23:00:00Z") }] },
 { ativo: true, filial: { id: 16, labelBotaoLandingPage: "Goiânia - Setor Universitário" }, produtos: [{ id: 4, dataEvento: Date.parse("2027-01-19T23:00:00Z") }] },
 { ativo: true, filial: { id: 132, labelBotaoLandingPage: "Goiânia - Setor Oeste" }, produtos: [{ id: 5, dataEvento: Date.parse("2027-01-20T22:00:00Z") }] } ] };
ok(vagaDaEscola(ev, "Goiânia - Jardim América", "2027-01-20")?.produtoId === 1, "JA");
ok(vagaDaEscola(ev, "Goiânia - Garavelo", "2027-01-21")?.produtoId === 2, "GAR");
ok(vagaDaEscola(ev, "Goiânia II", "2027-01-19")?.produtoId === 3, "GY2");
ok(vagaDaEscola(ev, "Goiânia - Setor Oeste", "2027-01-20")?.produtoId === 5, "STO");
ok(vagaDaEscola(ev, "Goiânia - Jardim América", "2027-01-21") === null, "data diferente");
ok(vagaDaEscola(ev, "Catalão", "2027-01-19") === null, "escola fora");
ok(textoFichaEscola({}) === "" && /Cartão/.test(textoFichaEscola({ pagamento: "Cartão e Pix", primeira_aula: "sim" })), "ficha");
console.log("ok", nucleoFilial("Goiânia - Setor Oeste"));
