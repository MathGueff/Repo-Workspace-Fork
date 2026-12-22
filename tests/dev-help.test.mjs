import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  HELP_TEXT,
  HELP_WINDOW_TITLE,
  helpWindowSize,
  openHelpWindow,
} from "../scripts/lib/dev-help.mjs";

describe("helpWindowSize", () => {
  it("cabe a linha mais larga e todas as linhas, com margem", () => {
    const { cols, lines } = helpWindowSize("ab\nabcdef\nx");
    assert.equal(cols, 6 + 4);
    assert.equal(lines, 3 + 5);
  });

  it("a ajuda real cabe sem quebrar linha", () => {
    const { cols } = helpWindowSize();
    const widest = Math.max(...HELP_TEXT.split("\n").map((l) => l.length));
    assert.ok(cols > widest);
  });
});

describe("openHelpWindow", { skip: process.platform !== "win32" }, () => {
  const fakeSpawn = (outcome) => {
    const calls = [];
    const fn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const child = new EventEmitter();
      setImmediate(() => {
        if (outcome === "error") child.emit("error", new Error("ENOENT"));
        else child.emit("exit", outcome);
      });
      return child;
    };
    return { fn, calls };
  };

  it("abre com start + node + este módulo, args literais", async () => {
    const { fn, calls } = fakeSpawn(0);
    assert.equal(await openHelpWindow({ spawnFn: fn }), true);
    const [{ cmd, args, opts }] = calls;
    assert.equal(cmd, "cmd.exe");
    assert.deepEqual(args.slice(0, 4), ["/d", "/c", "start", `"${HELP_WINDOW_TITLE}"`]);
    assert.equal(args[4], `"${process.execPath}"`);
    assert.match(args[5], /dev-help\.mjs"$/);
    assert.equal(opts.windowsVerbatimArguments, true);
  });

  it("devolve false se o start falha ou o cmd não existe", async () => {
    assert.equal(await openHelpWindow({ spawnFn: fakeSpawn(1).fn }), false);
    assert.equal(await openHelpWindow({ spawnFn: fakeSpawn("error").fn }), false);
    const throwing = () => {
      throw new Error("boom");
    };
    assert.equal(await openHelpWindow({ spawnFn: throwing }), false);
  });
});

describe("HELP_TEXT", () => {
  it("tem colunas Comando, Alias, Parâmetros e Descrição alinhadas", () => {
    const lines = HELP_TEXT.split("\n");
    assert.match(lines[0], /^ {2}Comando +Alias +Parâmetros +Descrição$/);
    const col = (label) => lines[0].indexOf(label);
    const co = lines.find((l) => l.trimStart().startsWith("switch"));
    assert.equal(co.indexOf("checkout, co"), col("Alias"));
    assert.equal(co.indexOf("<branch> <repo...>"), col("Parâmetros"));
    assert.equal(co.indexOf("troca de branch"), col("Descrição"));
    assert.doesNotMatch(HELP_TEXT, /Pull\/checkout não reiniciam/);
  });

  it("separa Servidores (start..quit) e Saída (focus, filter, clear) na ordem certa", () => {
    const order = ["start", "stop", "restart", "ls", "add", "remove", "quit", "focus", "filter", "clear"];
    const at = order.map((c) => HELP_TEXT.search(new RegExp(`^ {2}${c} `, "m")));
    assert.ok(at.every((i) => i > 0));
    assert.deepEqual([...at].sort((a, b) => a - b), at);
    assert.match(HELP_TEXT, /^Saída:$/m);
  });

  it("todo comando com alias aceito pelo parser aparece na ajuda", () => {
    for (const alias of ["rs", "r", "kill", "up", "ps", "a", "rm", "fl", "grep", "cl", "i", "pl", "co", "checkout", "q", "."]) {
      assert.match(HELP_TEXT, new RegExp(`(?:^|[ ,])${alias.replace("?", "\\?")}(?:,| )`, "m"));
    }
  });
});
