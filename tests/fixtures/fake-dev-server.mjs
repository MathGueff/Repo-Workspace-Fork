// Servidor dev falso para os testes do supervisor: imprime o pid e fica vivo,
// ou sai com o código pedido (`crash <code>`).
const [mode = "serve", code = "1"] = process.argv.slice(2);
const name = process.env.FAKE_NAME ?? "server";

if (mode === "crash") {
  console.log(`crash ${name}`);
  process.exit(Number(code));
}

console.log(`up ${name} pid=${process.pid}`);
setInterval(() => {}, 1000);
