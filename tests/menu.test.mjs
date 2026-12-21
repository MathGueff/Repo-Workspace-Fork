import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import {
  menuRadioSymbols,
  terminalMultiselect,
  visibleLength,
} from "../scripts/lib/menu.mjs";

function setup(opts = {}, columns = 120, rows = undefined) {
  const input = new EventEmitter();
  let text = "";
  const output = Object.assign(
    new Writable({
      write(chunk, _enc, cb) {
        text += chunk.toString();
        cb();
      },
    }),
    rows === undefined ? { columns } : { columns, rows },
  );
  const promptKeys = [];
  const readlineKey = (s) => promptKeys.push(s);
  input.on("keypress", readlineKey);
  const result = terminalMultiselect({
    input,
    output,
    candidates: ["core", "server", "web"],
    message: "Repos",
    color: false,
    ...opts,
  });
  /** @param {...string} names */
  const press = (...names) =>
    names.forEach((name) =>
      input.emit("keypress", name.length === 1 ? name : undefined, {
        name,
        ctrl: false,
      }),
    );
  return { input, result, press, promptKeys, read: () => text };
}

describe("terminalMultiselect", () => {
  it("toma as teclas do readline enquanto aberto e devolve ao fechar", async () => {
    const { input, result, press, promptKeys } = setup();
    press("down", "space", "down", "space", "return");
    assert.deepEqual(await result, ["server", "web"]);
    assert.deepEqual(promptKeys, [], "o prompt não recebeu as teclas do menu");
    input.emit("keypress", "x", { name: "x" });
    assert.deepEqual(promptKeys, ["x"], "teclas voltam para o prompt");
  });

  it("terminal estreito: dica em linha própria e o redesenho sobe as linhas certas", async () => {
    const { result, press, read } = setup({ message: "Repos para instalar dependências" }, 40);
    const first = read();
    const lines = first.replace(/\x1b\[\?25[lh]/g, "").split("\n").slice(0, -1);
    assert.equal(lines.length, 5, "título, dica e 3 repos");
    lines.forEach((l) => assert.ok(visibleLength(l) < 40, `não quebra: ${l}`));
    press("down");
    assert.match(read().slice(first.length), /^\x1b\[5A/, "sobe as 5 linhas desenhadas");
    press("escape");
    await result;
  });

  it("conta linhas que quebram mesmo assim (nome de repo longo)", async () => {
    const { result, press, read } = setup({ candidates: ["x".repeat(70)] }, 40);
    const first = read();
    press("down");
    // título+dica (2) + repo de 74 colunas (2 linhas de tela)
    assert.match(read().slice(first.length), /^\x1b\[4A/);
    press("escape");
    await result;
  });

  it("→ marca e ← desmarca, sem alternar", async () => {
    const { result, press } = setup();
    press("right", "right", "down", "right", "down", "right", "left", "return");
    assert.deepEqual(await result, ["core", "server"]);
  });

  it("Enter sem marcar avisa; Esc cancela", async () => {
    const { result, press, read } = setup();
    press("return");
    assert.match(read(), /Marque ao menos um/);
    press("escape");
    assert.equal(await result, null);
    assert.match(read(), /× Repos » cancelado/);
  });

  it("Ctrl+C cancela", async () => {
    const { input, result } = setup();
    input.emit("keypress", "\x03", { name: "c", ctrl: true });
    assert.equal(await result, null);
  });

  it("abre com pré-marcados; com min 0 confirma vazio; a alterna todos", async () => {
    const pre = setup({ preselected: new Set(["web"]), min: 0 });
    pre.press("space", "return");
    assert.deepEqual(await pre.result, ["core", "web"]);

    const none = setup({ preselected: new Set(["web"]), min: 0 });
    none.press("up", "space", "return");
    assert.deepEqual(await none.result, []);

    const all = setup();
    all.press("a", "return");
    assert.deepEqual(await all.result, ["core", "server", "web"]);
  });

  it("AbortSignal cancela o menu, restaura o cursor visível e devolve listeners de keypress", async () => {
    const controller = new AbortController();
    const { input, result, promptKeys, read } = setup({
      color: true,
      signal: controller.signal,
    });
    assert.match(read(), /\x1b\[\?25l/, "esconde o cursor ao abrir");

    controller.abort();
    assert.equal(await result, null);
    assert.match(read(), /\x1b\[\?25h/, "reexibe o cursor ao abortar");

    input.emit("keypress", "z", { name: "z" });
    assert.deepEqual(promptKeys, ["z"], "devolveu o listener original ao stdin");
  });

  it("terminal baixo não estoura a altura visível (rows - 1) mesmo com dica quebrada, paginação e erro", async () => {
    const rows = 9;
    const width = 40;
    const { result, press, read } = setup(
      {
        candidates: ["r1", "r2", "r3", "r4", "r5", "r6"],
        message: "Repos para instalar dependências",
      },
      width,
      rows,
    );
    const beforeEnter = read().length;
    // Dispara erro de validação (2 linhas em 40 colunas) + paginação + cabeçalho de 2 linhas.
    press("return");
    const frameWithError = read()
      .slice(beforeEnter)
      .replace(/^\x1b\[\d+A\x1b\[1G\x1b\[0J/, "");
    const lines = frameWithError.split("\n").slice(0, -1);
    const drawnRows = lines.reduce(
      (n, l) => n + Math.max(1, Math.ceil(visibleLength(l) / width)),
      0,
    );
    assert.ok(
      drawnRows <= rows - 1,
      `esperava <= ${rows - 1} linhas de tela, desenhou ${drawnRows}`,
    );

    // Navegar até o último item mantém o cursor visível dentro do limite.
    const beforeEnd = read().length;
    press("end");
    const radio = menuRadioSymbols();
    assert.ok(
      read().slice(beforeEnd).includes(`❯ ${radio.off} r6`),
      `esperava marcador "${radio.off}" em r6`,
    );

    press("escape");
    assert.equal(await result, null);
  });

  it("usa marcadores ASCII no Windows e círculos Unicode fora do Windows", async () => {
    const win = setup({ platform: "win32" });
    assert.ok(win.read().includes("❯ ( ) core"));
    win.press("space");
    assert.ok(win.read().includes("❯ (*) core"));
    win.press("escape");
    await win.result;

    const unix = setup({ platform: "linux" });
    assert.ok(unix.read().includes("❯ ◯ core"));
    unix.press("space");
    assert.ok(unix.read().includes("❯ ◉ core"));
    unix.press("escape");
    await unix.result;
  });

  it("lista de candidatos vazia resolve sem travar nem dividir por zero", async () => {
    const withMin1 = setup({ candidates: [], min: 1 });
    assert.equal(await withMin1.result, null);

    const withMin0 = setup({ candidates: [], min: 0 });
    assert.deepEqual(await withMin0.result, []);
  });
});
