// Servidor dev falso para os testes do supervisor: imprime o pid e fica vivo,
// ou sai com o código pedido (`crash <code>`); `tick` imprime uma linha a cada 40ms.
const [mode = "serve", code = "1"] = process.argv.slice(2);
const name = process.env.FAKE_NAME ?? "server";

if (mode === "crash") {
  console.log(`crash ${name}`);
  process.exit(Number(code));
}

console.log(`up ${name} pid=${process.pid}`);
// Anuncia o host como um dev server real, para o supervisor marcar "rodando".
// Uma linha como a de um dev server real; o host vem da consulta de portas (fake nos testes).
console.log(`${name} ready on http://localhost:${process.env.FAKE_PORT ?? 5000}`);

if (mode === "tick") {
  let i = 0;
  setInterval(() => console.log(`tick ${name} ${++i}`), 40);
} else {
  setInterval(() => {}, 1000);
}
