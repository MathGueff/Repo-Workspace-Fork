import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createLineSplitter,
  formatNotice,
  formatRuler,
  parseLogFilter,
  sanitizeLine,
  stripAnsi,
} from "../scripts/lib/supervisor-output.mjs";

describe("formatNotice / formatRuler", () => {
  const at = new Date(2026, 11, 11, 10, 11, 9);

  it("sem cor: selo [DEV], horário e ícone do tipo", () => {
    assert.equal(
      formatNotice("action", "reiniciando core…", { color: false, now: at }),
      "[DEV] 10:11:09 ▶ reiniciando core…",
    );
    assert.equal(formatNotice("ok", "x", { color: false, now: at }), "[DEV] 10:11:09 ✔ x");
    assert.equal(formatNotice("error", "x", { color: false, now: at }), "[DEV] 10:11:09 ✖ x");
    assert.equal(formatNotice("warn", "x", { color: false, now: at }), "[DEV] 10:11:09 ⚠ x");
  });

  it("com cor: selo com fundo; crash pinta a linha toda sem reset no meio", () => {
    const normal = formatNotice("ok", "instalado", { now: at });
    assert.match(normal, /^\x1b\[1;30;46m DEV \x1b\[0m/);
    const crash = formatNotice("crash", "core saiu (código 1)", { now: at });
    assert.match(crash, /^\x1b\[1;97;41m DEV {2}10:11:09 ✖ core saiu \(código 1\) \x1b\[0m$/);
    assert.equal(crash.match(/\x1b\[0m/g).length, 1);
  });

  it("régua com título preenche a largura; sem título só fecha", () => {
    assert.equal(formatRuler("ls", 12, false), "── ls ──────");
    assert.equal(formatRuler("", 5, false), "─────");
  });
});

describe("sanitizeLine", () => {
  it("tira o clear-line + cursor do yarn e mantém as cores", () => {
    const raw =
      "\x1b[2K\x1b[1G\x1b[33mwarning\x1b[39m ..\\package.json: No license field";
    assert.equal(
      sanitizeLine(raw),
      "\x1b[33mwarning\x1b[39m ..\\package.json: No license field",
    );
    assert.equal(sanitizeLine("\x1b[2K\x1b[1G$ tsnd source/main.ts"), "$ tsnd source/main.ts");
  });

  it("com \\r no meio fica com o último trecho visível", () => {
    assert.equal(sanitizeLine("[1/5] 10%\r[1/5] 50%\r[1/5] done"), "[1/5] done");
    assert.equal(sanitizeLine("texto\r"), "texto");
  });

  it("remove OSC de título e não mexe em linha comum", () => {
    assert.equal(sanitizeLine("\x1b]0;yarn\x07ok"), "ok");
    assert.equal(sanitizeLine("[INFO] ts-node-dev"), "[INFO] ts-node-dev");
  });
});

describe("stripAnsi / parseLogFilter", () => {
  it("remove códigos ANSI de cor antes da comparação", () => {
    assert.equal(stripAnsi("\x1b[31mERROR\x1b[0m: boom"), "ERROR: boom");
  });

  it("filtra texto simples case-insensitive e regex (/.../) sem flag g stateful", () => {
    const plain = parseLogFilter("http error");
    assert.equal("error" in plain, false);
    assert.equal(plain.filter.test("\x1b[31mHTTP Error\x1b[0m 500"), true);
    assert.equal(plain.filter.test("ok 200"), false);

    const rx = parseLogFilter("/tick alpha [24]/g");
    assert.equal("error" in rx, false);
    assert.equal(rx.filter.test("tick alpha 2"), true);
    assert.equal(rx.filter.test("tick alpha 4"), true);
    assert.equal(rx.filter.test("tick alpha 3"), false);
  });

  it("desativa com vazio, off, clear ou all e rejeita regex inválida", () => {
    assert.deepEqual(parseLogFilter(""), { filter: null });
    assert.deepEqual(parseLogFilter("off"), { filter: null });
    assert.deepEqual(parseLogFilter("CLEAR"), { filter: null });
    assert.deepEqual(parseLogFilter("all"), { filter: null });
    const bad = parseLogFilter("/[unclosed/");
    assert.equal("error" in bad, true);
    assert.match(bad.error, /Regex inválida/);
  });
});

describe("createLineSplitter", () => {
  it("junta chunks quebrados e remove CR", () => {
    const lines = [];
    const s = createLineSplitter((l) => lines.push(l));
    s.push("ab");
    s.push("c\r\nde");
    s.push("f\n");
    s.push("tail");
    s.flush();
    assert.deepEqual(lines, ["abc", "def", "tail"]);
  });
});
