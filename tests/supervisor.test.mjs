import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  createLineSplitter,
  parseControlCommand,
  reposWithDependencyChanges,
  trackDependencyChanges,
  HELP_TEXT,
  formatNotice,
  formatRuler,
  resolveTargets,
  sanitizeLine,
  superviseCommands as rawSuperviseCommands,
} from "../scripts/lib/supervisor.mjs";

const activeSupervisors = [];
afterEach(async () => {
  while (activeSupervisors.length) {
    const entry = activeSupervisors.pop();
    if (entry.finished) continue;
    entry.input?.write("q\n");
    entry.input?.end();
    await entry.done.catch(() => {});
  }
});

// Garante encerramento de supervisores mesmo quando um assert/waitFor falha no meio do teste.
function superviseCommands(descriptors, options = {}) {
  const entry = { input: options.input, finished: false, done: null };
  entry.done = rawSuperviseCommands(descriptors, options).finally(() => {
    entry.finished = true;
  });
  activeSupervisors.push(entry);
  return entry.done;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// Sem consultar o SO de verdade: nenhum teste abre porta.
const noPorts = async () => new Map();
/** Consulta fake: toda raiz consultada responde essas portas. */
const portsFor = (...ports) => async (pids) =>
  new Map(pids.map((pid) => [pid, ports.map((port) => ({ host: "localhost", port }))]));
const fixture = path.join(here, "fixtures", "fake-dev-server.mjs");

describe("parseControlCommand", () => {
  it("normaliza aliases e separa alvos", () => {
    assert.deepEqual(parseControlCommand("rs core web"), {
      action: "restart",
      targets: ["core", "web"],
    });
    assert.equal(parseControlCommand("  STOP core ").action, "stop");
    assert.equal(parseControlCommand("up core").action, "start");
    assert.equal(parseControlCommand("ls").action, "status");
    assert.equal(parseControlCommand("q").action, "quit");
    assert.equal(parseControlCommand("i core").action, "install");
    assert.equal(parseControlCommand("pull").action, "pull");
    assert.deepEqual(parseControlCommand("co main core"), {
      action: "switch",
      targets: ["main", "core"],
    });
    assert.equal(parseControlCommand("checkout main core").action, "switch");
    assert.equal(parseControlCommand("r core").action, "restart");
    assert.equal(parseControlCommand(".").action, "quit");
    assert.equal(parseControlCommand("rm core").action, "remove");
    assert.equal(parseControlCommand("cb feat/x main core").action, "create-branch");
    assert.equal(parseControlCommand("test core").action, "test");
    assert.equal(parseControlCommand("open").action, "open");
    assert.equal(parseControlCommand("sync main all").action, "sync");
    assert.equal(parseControlCommand("br").action, "branches");
  });

  it("marca linha vazia e comando desconhecido", () => {
    assert.equal(parseControlCommand("   ").action, "empty");
    assert.deepEqual(parseControlCommand("deploy core"), {
      action: "unknown",
      targets: ["core"],
      raw: "deploy",
    });
  });
});

describe("resolveTargets", () => {
  const names = ["core", "indiky-server", "indiky-shorten", "uxvision-web"];

  it("aceita nome exato, prefixo único, número e all", () => {
    assert.deepEqual(resolveTargets(["core"], names).matched, ["core"]);
    assert.deepEqual(resolveTargets(["ux"], names).matched, ["uxvision-web"]);
    assert.deepEqual(resolveTargets(["2"], names).matched, ["indiky-server"]);
    assert.deepEqual(resolveTargets(["all"], names).matched, names);
  });

  it("recusa prefixo ambíguo, número fora da lista e nome desconhecido", () => {
    const { matched, errors } = resolveTargets(["indiky", "9", "nope"], names);
    assert.deepEqual(matched, []);
    assert.equal(errors.length, 3);
    assert.match(errors[0], /ambíguo/);
  });

  it("não duplica alvos repetidos", () => {
    assert.deepEqual(resolveTargets(["core", "1"], names).matched, ["core"]);
  });
});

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

  it("servidores na ordem start, stop, restart, ls, add, remove, focus, quit", () => {
    const order = ["start", "stop", "restart", "ls", "add", "remove", "focus", "quit"];
    const at = order.map((c) => HELP_TEXT.search(new RegExp(`^ {2}${c} `, "m")));
    assert.ok(at.every((i) => i > 0));
    assert.deepEqual([...at].sort((a, b) => a - b), at);
  });

  it("todo comando com alias aceito pelo parser aparece na ajuda", () => {
    for (const alias of ["rs", "r", "kill", "up", "ps", "rm", "i", "co", "checkout", "cb", "br", "q", "."]) {
      assert.match(HELP_TEXT, new RegExp(`(?:^|[ ,])${alias.replace("?", "\\?")}(?:,| )`, "m"));
    }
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

function captureOutput() {
  let text = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString();
      cb();
    },
  });
  return { stream, read: () => text };
}

async function waitFor(predicate, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("timeout esperando condição");
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function descriptor(name, args = "") {
  return {
    name,
    command: `"${process.execPath}" "${fixture}" ${args}`.trim(),
    cwd: here,
    env: { ...process.env, FAKE_NAME: name },
  };
}

const pidsOf = (text, name) =>
  [...text.matchAll(new RegExp(`up ${name} pid=(\\d+)`, "g"))].map((m) =>
    Number(m[1]),
  );

describe("superviseCommands", () => {
  it("para e sobe um servidor sem derrubar o outro; q para todos", async () => {
    const input = new PassThrough();
    const out = captureOutput();
    const done = superviseCommands([descriptor("alpha"), descriptor("beta")], {
      input,
      output: out.stream,
      terminal: false,
      exitWhenAllStopped: false,
      color: false,
      handleProcessSignals: false,
      probeServers: portsFor(5000),
    });

    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    await waitFor(() => pidsOf(out.read(), "beta").length === 1);
    const [alpha1] = pidsOf(out.read(), "alpha");
    const [beta] = pidsOf(out.read(), "beta");

    input.write("stop alpha\n");
    await waitFor(() => /alpha parado\./.test(out.read()));
    await waitFor(() => !isAlive(alpha1));
    assert.equal(isAlive(beta), true, "beta deveria seguir rodando");

    await waitFor(() => /beta no ar/.test(out.read()));
    input.write("ls\n");
    await waitFor(() => /Status dos Servidores[\s\S]*alpha\s+parado/.test(out.read()));
    assert.match(out.read(), /beta\s+rodando/);

    input.write("start alpha\n");
    await waitFor(() => pidsOf(out.read(), "alpha").length === 2);
    const alpha2 = pidsOf(out.read(), "alpha")[1];

    input.write("rs b\n");
    await waitFor(() => pidsOf(out.read(), "beta").length === 2);
    assert.equal(isAlive(beta), false, "rs deveria matar o beta antigo");
    const beta2 = pidsOf(out.read(), "beta")[1];

    input.write("q\n");
    const result = await done;
    assert.deepEqual(result, { interrupted: true, repos: ["alpha", "beta"] });
    await waitFor(() => !isAlive(alpha2) && !isAlive(beta2));
  });

  it("avisa quando um servidor cai e segue com os outros", async () => {
    const input = new PassThrough();
    const out = captureOutput();
    const done = superviseCommands(
      [descriptor("ok"), descriptor("boom", "crash 3")],
      {
        input,
        output: out.stream,
        terminal: false,
        exitWhenAllStopped: false,
        color: false,
        handleProcessSignals: false,
      probeServers: noPorts,
      },
    );

    await waitFor(() => /saiu \(código 3\)/.test(out.read()));
    assert.match(out.read(), /rs boom/);
    await waitFor(() => pidsOf(out.read(), "ok").length === 1);
    assert.equal(isAlive(pidsOf(out.read(), "ok")[0]), true);

    input.write("q\n");
    assert.equal((await done).interrupted, true);
  });

  it("sem controle interativo, encerra sozinho quando todos saem", async () => {
    const out = captureOutput();
    const result = await superviseCommands([descriptor("boom", "crash 0")], {
      input: new PassThrough(),
      output: out.stream,
      terminal: false,
      exitWhenAllStopped: true,
      color: false,
      handleProcessSignals: false,
      probeServers: noPorts,
    });
    assert.deepEqual(result, { interrupted: false, repos: ["boom"] });
  });
});

function fakeOps(overrides = {}) {
  const calls = [];
  const result = { okCount: 1, errorCount: 0, skippedCount: 0, depsChanged: [] };
  return {
    calls,
    ops: {
      installCommand: () => null,
      branches: (repos, log) => {
        calls.push(["branches", repos]);
        repos.forEach((r) => log(`${r}  main`));
      },
      pull: (repos, log) => {
        calls.push(["pull", repos]);
        log("Resumo: ok");
        return result;
      },
      checkout: (branch, repos) => {
        calls.push(["checkout", branch, repos]);
        return result;
      },
      sync: (branch, repos) => {
        calls.push(["sync", branch, repos]);
        return result;
      },
      ...overrides,
    },
  };
}

function startSupervisor(descriptors, ops, catalog) {
  const input = new PassThrough();
  const out = captureOutput();
  const done = superviseCommands(descriptors, {
    input,
    output: out.stream,
    terminal: false,
    exitWhenAllStopped: false,
    color: false,
    handleProcessSignals: false,
      probeServers: noPorts,
    ops,
    catalog,
  });
  return { input, out, done };
}

describe("superviseCommands: operações de repo", () => {
  it("install para o servidor, roda o comando e sobe de novo", async () => {
    const installCmd = `"${process.execPath}" "${fixture}" crash 0`;
    const { ops } = fakeOps({
      installCommand: (repo) => (repo === "alpha" ? installCmd : null),
    });
    const { input, out, done } = startSupervisor(
      [descriptor("alpha"), descriptor("beta")],
      ops,
    );
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    await waitFor(() => pidsOf(out.read(), "beta").length === 1);
    const [alpha1] = pidsOf(out.read(), "alpha");
    const [beta] = pidsOf(out.read(), "beta");

    input.write("install alpha\n");
    await waitFor(() => /alpha: dependências instaladas/.test(out.read()));
    await waitFor(() => pidsOf(out.read(), "alpha").length === 2);
    assert.equal(isAlive(alpha1), false);
    assert.equal(isAlive(beta), true, "beta não deveria ser tocado");

    input.write("install beta\n");
    await waitFor(() => /beta: sem package\.json/.test(out.read()));

    input.write("q\n");
    assert.equal((await done).interrupted, true);
  });

  it("install que falha deixa o servidor parado", async () => {
    const { ops } = fakeOps({
      installCommand: () => `"${process.execPath}" "${fixture}" crash 2`,
    });
    const { input, out, done } = startSupervisor([descriptor("alpha")], ops);
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);

    input.write("i alpha\n");
    await waitFor(() => /falhou \(código 2\)/.test(out.read()));
    input.write("ls\n");
    await waitFor(() => /alpha\s+parado/.test(out.read()));
    assert.equal(pidsOf(out.read(), "alpha").length, 1);

    input.write("q\n");
    await done;
  });

  it("pull sem repo vai em todos; switch exige branch e repo e instala deps que mudaram", async () => {
    const installCmd = `"${process.execPath}" "${fixture}" crash 0`;
    const { ops, calls } = fakeOps({
      installCommand: (repo) => (repo === "alpha" ? installCmd : null),
      checkout: (branch, repos) => {
        calls.push(["checkout", branch, repos]);
        return { okCount: 1, errorCount: 0, skippedCount: 0, depsChanged: repos };
      },
    });
    const { input, out, done } = startSupervisor(
      [descriptor("alpha"), descriptor("beta")],
      ops,
    );
    await waitFor(() => pidsOf(out.read(), "beta").length === 1);
    const [alpha] = pidsOf(out.read(), "alpha");

    input.write("pull\n");
    await waitFor(() => calls.some((c) => c[0] === "pull"));
    assert.deepEqual(calls.find((c) => c[0] === "pull"), [
      "pull",
      ["alpha", "beta"],
    ]);
    await waitFor(() => /Resumo: ok/.test(out.read()));

    input.write("checkout main\n");
    await waitFor(() => /Uso: switch <branch> <repo\.\.\.>/.test(out.read()));

    input.write("co feat/x al\n");
    await waitFor(() => calls.some((c) => c[0] === "checkout"));
    assert.deepEqual(calls.find((c) => c[0] === "checkout"), [
      "checkout",
      "feat/x",
      ["alpha"],
    ]);
    await waitFor(() => /dependências mudaram em alpha: instalando…/.test(out.read()));
    await waitFor(() => /alpha: dependências instaladas\./.test(out.read()));
    await waitFor(() => pidsOf(out.read(), "alpha").length === 2);
    await waitFor(() => !isAlive(alpha));

    input.write("br beta\n");
    await waitFor(() => /beta {2}main/.test(out.read()));

    input.write("q\n");
    await done;
  });
});

describe("superviseCommands: add", () => {
  it("sobe um repo que ficou fora sem mexer nos que já rodam", async () => {
    const catalog = {
      available: () => ["alpha", "gamma", "nodev"],
      describe: (name) =>
        name === "nodev" ? { error: "sem script yarn dev." } : descriptor(name),
    };
    const { input, out, done } = startSupervisor([descriptor("alpha")], null, catalog);
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    const [alpha] = pidsOf(out.read(), "alpha");

    input.write("ls\n");
    await waitFor(() => /Dica: adicione novos repositórios com add <repo>/.test(out.read()));

    input.write("add alpha\n");
    await waitFor(() => /alpha já está no dev/.test(out.read()));

    input.write("add ga nodev\n");
    await waitFor(() => pidsOf(out.read(), "gamma").length === 1);
    await waitFor(() => /nodev: sem script yarn dev\./.test(out.read()));
    assert.equal(isAlive(alpha), true);
    assert.equal(pidsOf(out.read(), "alpha").length, 1, "alpha não reiniciou");

    input.write("rs gamma\n");
    await waitFor(() => pidsOf(out.read(), "gamma").length === 2);

    input.write("q\n");
    const result = await done;
    assert.deepEqual(result, { interrupted: true, repos: ["alpha", "gamma"] });
    const gamma2 = pidsOf(out.read(), "gamma")[1];
    await waitFor(() => !isAlive(gamma2));
  });
});

describe("superviseCommands: menu de repos", () => {
  it("add/remove sem repo abrem o menu e seguram a saída enquanto ele está aberto", async () => {
    const catalog = {
      available: () => ["alpha", "gamma", "delta"],
      describe: (name) => descriptor(name),
    };
    /** @type {Array<{ candidates: string[], message: string }>} */
    const calls = [];
    let answer = (/** @type {string[] | null} */ _v) => {};
    const input = new PassThrough();
    const out = captureOutput();
    const done = superviseCommands([descriptor("alpha", "tick")], {
      input,
      output: out.stream,
      terminal: false,
      exitWhenAllStopped: false,
      color: false,
      handleProcessSignals: false,
      probeServers: noPorts,
      catalog,
      pickRepos: (candidates, message) => {
        calls.push({ candidates, message });
        return new Promise((r) => {
          answer = r;
        });
      },
    });
    await waitFor(() => /tick alpha 2/.test(out.read()));

    input.write("add\n");
    await waitFor(() => calls.length === 1);
    assert.deepEqual(calls[0], {
      candidates: ["gamma", "delta"],
      message: "Repos para adicionar ao dev",
    });
    // Com o menu aberto nada é escrito, mesmo com o alpha imprimindo.
    const frozen = out.read();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(out.read(), frozen);

    answer(["gamma"]);
    await waitFor(() => pidsOf(out.read(), "gamma").length === 1);
    // O que ficou guardado aparece depois, em ordem.
    const after = out.read().slice(frozen.length);
    const ticks = [...after.matchAll(/tick alpha (\d+)/g)].map((m) => Number(m[1]));
    assert.ok(ticks.length >= 3, "ticks guardados durante o menu");
    assert.deepEqual(ticks, [...ticks].sort((a, b) => a - b));

    input.write("rm\n");
    await waitFor(() => calls.length === 2);
    assert.deepEqual(calls[1], {
      candidates: ["alpha", "gamma"],
      message: "Repos para tirar do dev",
    });
    answer(null);
    await waitFor(() => /nada removido\./.test(out.read()));

    input.write("q\n");
    const result = await done;
    assert.deepEqual(result, { interrupted: true, repos: ["alpha", "gamma"] });
  });
});

describe("superviseCommands: menu nos comandos que exigem repo", () => {
  it("start/stop/restart, switch e focus sem repo abrem o menu certo", async () => {
    const { ops, calls: opCalls } = fakeOps({ gitRepos: () => ["alpha", "beta", "zeta"] });
    /** @type {Array<{ candidates: string[], message: string, opts?: any }>} */
    const calls = [];
    /** @type {Array<string[] | null>} */
    const answers = [];
    const input = new PassThrough();
    const out = captureOutput();
    const done = superviseCommands([descriptor("alpha"), descriptor("beta")], {
      input,
      output: out.stream,
      terminal: false,
      exitWhenAllStopped: false,
      color: false,
      handleProcessSignals: false,
      probeServers: noPorts,
      ops,
      pickRepos: async (candidates, message, opts) => {
        calls.push({ candidates, message, opts });
        return answers.shift() ?? null;
      },
    });
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    await waitFor(() => pidsOf(out.read(), "beta").length === 1);

    // stop: só os que estão rodando.
    answers.push(["beta"]);
    input.write("stop\n");
    await waitFor(() => /beta parado\./.test(out.read()));
    assert.deepEqual(calls.at(-1)?.candidates, ["alpha", "beta"]);
    assert.equal(calls.at(-1)?.message, "Servidores para parar");

    // start: só os parados.
    answers.push(["beta"]);
    input.write("start\n");
    await waitFor(() => pidsOf(out.read(), "beta").length === 2);
    assert.deepEqual(calls.at(-1)?.candidates, ["beta"]);

    // restart cancelado não mexe em nada.
    input.write("rs\n");
    await waitFor(() => /nada feito\./.test(out.read()));
    assert.equal(calls.at(-1)?.message, "Servidores para reiniciar");

    // switch com branch e sem repo: menu só com os do dev (zeta fica de fora).
    answers.push(["beta", "alpha"]);
    input.write("co main\n");
    await waitFor(() => opCalls.some((c) => c[0] === "checkout"));
    assert.deepEqual(calls.at(-1)?.candidates, ["alpha", "beta"]);
    assert.equal(calls.at(-1)?.message, "Repos para trocar para main");
    assert.deepEqual(opCalls.find((c) => c[0] === "checkout"), ["checkout", "main", ["beta", "alpha"]]);

    // switch sem branch: nada de menu, só o uso.
    const before = calls.length;
    input.write("switch\n");
    await waitFor(() => /Uso: switch <branch> <repo\.\.\.>/.test(out.read()));
    assert.equal(calls.length, before);

    // focus: abre marcado com o foco atual; nenhum marcado = todos.
    answers.push(["beta"]);
    input.write("focus\n");
    await waitFor(() => /mostrando só beta/.test(out.read()));
    answers.push([]);
    input.write("f\n");
    await waitFor(() => /mostrando todos os servidores\./.test(out.read()));
    assert.deepEqual([...calls.at(-1)?.opts.preselected], ["beta"]);
    assert.equal(calls.at(-1)?.opts.min, 0);

    input.write("q\n");
    await done;
  });
});

describe("superviseCommands: focus", () => {
  it("esconde os outros repos, mantém avisos e reexibe o que ficou oculto", async () => {
    const { input, out, done } = startSupervisor([
      descriptor("alpha", "tick"),
      descriptor("beta", "tick"),
    ]);
    await waitFor(() => /tick beta 2/.test(out.read()));

    input.write("focus al\n");
    await waitFor(() => /mostrando só alpha/.test(out.read()));
    const mark = out.read().length;
    await new Promise((r) => setTimeout(r, 400));
    const whileFocused = out.read().slice(mark);
    assert.match(whileFocused, /\[alpha\] tick alpha/);
    assert.doesNotMatch(whileFocused, /\[beta\]/, "beta deveria estar oculto");

    input.write("ls\n");
    await waitFor(() => /beta .*· oculto pelo focus/.test(out.read()));

    input.write("stop beta\n");
    await waitFor(() => /■ beta parado\./.test(out.read()));

    input.write("focus all\n");
    await waitFor(() => /── beta: \d+ linhas enquanto oculto/.test(out.read()));
    const replay = out.read().split("── beta:")[1];
    assert.match(replay, /\[beta\] tick beta/);

    input.write("q\n");
    await done;
  });

  it("focus sem argumento informa o estado; repo desconhecido não muda nada", async () => {
    const { input, out, done } = startSupervisor([descriptor("alpha")]);
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    input.write("focus\n");
    await waitFor(() => /Mostrando todos/.test(out.read()));
    input.write("focus nope\n");
    await waitFor(() => /Repo desconhecido: nope/.test(out.read()));
    assert.doesNotMatch(out.read(), /mostrando só/);
    input.write("q\n");
    await done;
  });
});

describe("superviseCommands: help", () => {
  const run = async (openHelp, line) => {
    const input = new PassThrough();
    const out = captureOutput();
    const done = superviseCommands([descriptor("alpha")], {
      input,
      output: out.stream,
      terminal: false,
      exitWhenAllStopped: false,
      color: false,
      handleProcessSignals: false,
      probeServers: noPorts,
      openHelp,
    });
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    input.write(`${line}\n`);
    await waitFor(() => /ajuda aberta|── help/.test(out.read()));
    input.write("q\n");
    await done;
    return out.read();
  };

  it("abre a janela e não imprime a tabela no terminal", async () => {
    let calls = 0;
    const text = await run(async () => {
      calls += 1;
      return true;
    }, "help");
    assert.equal(calls, 1);
    assert.match(text, /ajuda aberta em outra janela/);
    assert.doesNotMatch(text, /── help/);
  });

  it("cai para o terminal se a janela não abre, e help -i força o terminal", async () => {
    assert.match(await run(async () => false, "help"), /── help[\s\S]*Comando +Alias/);
    let calls = 0;
    const forced = await run(async () => {
      calls += 1;
      return true;
    }, "help -i");
    assert.equal(calls, 0);
    assert.match(forced, /── help/);
  });
});

describe("reposWithDependencyChanges", () => {
  const git = (cwd, ...args) =>
    spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

  it("aponta só o repo em que package.json/yarn.lock mudou", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sup-deps-"));
    try {
      const before = new Map();
      for (const name of ["deps", "code"]) {
        const repo = path.join(root, name);
        fs.mkdirSync(repo);
        git(repo, "init", "-q");
        git(repo, "config", "user.email", "t@t");
        git(repo, "config", "user.name", "t");
        fs.writeFileSync(path.join(repo, "package.json"), "{}");
        fs.writeFileSync(path.join(repo, "index.js"), "1");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "init");
        before.set(name, git(repo, "rev-parse", "HEAD"));
      }
      fs.writeFileSync(path.join(root, "deps", "package.json"), '{"a":1}');
      git(path.join(root, "deps"), "commit", "-qam", "deps");
      fs.writeFileSync(path.join(root, "code", "index.js"), "2");
      git(path.join(root, "code"), "commit", "-qam", "code");

      assert.deepEqual(reposWithDependencyChanges(before, root), ["deps"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trackDependencyChanges devolve o resultado da operação e os repos com deps novas", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sup-track-"));
    try {
      const repo = path.join(root, "deps");
      fs.mkdirSync(repo);
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "t@t");
      git(repo, "config", "user.name", "t");
      fs.writeFileSync(path.join(repo, "yarn.lock"), "a");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "init");

      const result = trackDependencyChanges(["deps"], root, () => {
        fs.writeFileSync(path.join(repo, "yarn.lock"), "b");
        git(repo, "commit", "-qam", "lock");
        return { exitCode: 0 };
      });
      assert.deepEqual(result, { exitCode: 0, depsChanged: ["deps"] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trackDependencyChanges inclui repo com deps já desatualizadas, mesmo sem mudança agora", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sup-stale-"));
    try {
      const repo = path.join(root, "old");
      fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "t@t");
      git(repo, "config", "user.name", "t");
      fs.writeFileSync(path.join(repo, "package.json"), "{}");
      fs.writeFileSync(path.join(repo, "yarn.lock"), "a");
      fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "init");
      // install antigo: o marcador do yarn é mais velho que o lockfile
      const integrity = path.join(repo, "node_modules", ".yarn-integrity");
      fs.writeFileSync(integrity, "x");
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(integrity, old, old);

      const result = trackDependencyChanges(["old"], root, () => ({ exitCode: 0 }));
      assert.deepEqual(result.depsChanged, ["old"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("superviseCommands: ls", () => {
  it("mostra processo, branch, atrás/à frente, alterações e deps", async () => {
    const input = new PassThrough();
    const out = captureOutput();
    const done = superviseCommands([descriptor("alpha")], {
      input,
      output: out.stream,
      terminal: false,
      exitWhenAllStopped: false,
      color: false,
      handleProcessSignals: false,
      repoInfo: () => ({
        branch: "feat/x",
        ahead: 1,
        behind: 3,
        hasUpstream: true,
        dirty: 2,
        deps: "stale",
      }),
      branchOf: () => "main",
      probeServers: portsFor(5000),
    });
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    await waitFor(() => /alpha no ar/.test(out.read()));
    input.write("ls\n");
    await waitFor(() => /⚠ subiu em main/.test(out.read()));
    input.write("q\n");
    await done;
    const text = out.read();
    assert.match(text, /alpha no ar em http:\/\/localhost:5000\./);
    assert.match(text, /alpha\s+rodando pid \d+ há \d+ s/);
    assert.match(text, /\n\s+host http:\/\/localhost:5000\n/);
    assert.match(
      text,
      /feat\/x ↓3 ↑1 · ● 2 alterados · ⚠ deps mudaram: rode install alpha · ⚠ subiu em main: rs alpha/,
    );
  });
});

describe("superviseCommands: detecção de host", () => {
  const options = (input, out, extra) => ({
    input,
    output: out.stream,
    terminal: false,
    exitWhenAllStopped: false,
    color: false,
    handleProcessSignals: false,
    hostTimings: { throttleMs: 10, idleMs: 20, bootWindowMs: 60_000 },
    ...extra,
  });

  it("junta servidores numa consulta, aplica rótulo/ignore e para quando estabiliza", async () => {
    const input = new PassThrough();
    const out = captureOutput();
    const calls = [];
    const probe = portsFor(3000, 3011, 4000);
    const alpha = {
      ...descriptor("alpha", "tick"),
      hostConfig: { labels: { 3000: "app" }, ignore: [3011] },
    };
    const done = superviseCommands(
      [alpha, descriptor("beta", "tick")],
      options(input, out, {
        probeServers: async (pids) => {
          calls.push(pids.length);
          return probe(pids);
        },
      }),
    );
    try {
      await waitFor(() => /alpha no ar em app http:\/\/localhost:3000, http:\/\/localhost:4000\./.test(out.read()));
      await waitFor(() =>
        /beta no ar em http:\/\/localhost:3000, http:\/\/localhost:3011, http:\/\/localhost:4000\./.test(out.read()),
      );
      // Os dois seguem logando a cada 40 ms, mas as portas repetiram: sem consulta nova.
      await new Promise((r) => setTimeout(r, 150));
      const settled = calls.length;
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(calls.length, settled, "não consulta mais depois de estabilizar");
      input.write("ls\n");
      await waitFor(() => /host app http:\/\/localhost:3000 · http:\/\/localhost:4000\n/.test(out.read()));
      assert.equal(calls.length, settled + 1, "o ls consulta na hora");
      assert.equal(calls.at(-1), 2, "uma consulta só para os dois servidores");
    } finally {
      input.write("q\n");
      await done;
    }
  });

  it("ls mostra host fechado quando a porta some com o processo vivo", async () => {
    const input = new PassThrough();
    const out = captureOutput();
    let open = true;
    const probe = portsFor(5000);
    const done = superviseCommands(
      [descriptor("alpha")],
      options(input, out, { probeServers: async (pids) => (open ? probe(pids) : new Map()) }),
    );
    try {
      await waitFor(() => /alpha no ar em http:\/\/localhost:5000\./.test(out.read()));
      open = false;
      input.write("ls\n");
      await waitFor(() => /alpha\s+rodando pid \d+ há \d+ s · host fechado/.test(out.read()));
    } finally {
      input.write("q\n");
      await done;
    }
  });
});

describe("superviseCommands: remove", () => {
  it("para e tira o repo do dev; add sobe de novo", async () => {
    const catalog = {
      available: () => ["alpha", "beta"],
      describe: (name) => descriptor(name),
    };
    const { input, out, done } = startSupervisor(
      [descriptor("alpha"), descriptor("beta")],
      null,
      catalog,
    );
    await waitFor(() => pidsOf(out.read(), "beta").length === 1);
    const [alpha] = pidsOf(out.read(), "alpha");
    const [beta] = pidsOf(out.read(), "beta");

    input.write("rm be\n");
    await waitFor(() => /beta saiu do dev \("add beta" sobe de novo\)/.test(out.read()));
    await waitFor(() => !isAlive(beta));
    assert.equal(isAlive(alpha), true);

    input.write("ls\n");
    await waitFor(() => /Dica: adicione novos repositórios com add <repo>/.test(out.read()));
    const ls = out.read().slice(out.read().lastIndexOf("── Status dos Servidores"));
    assert.doesNotMatch(ls, /beta/);

    input.write("add beta\n");
    await waitFor(() => pidsOf(out.read(), "beta").length === 2);
    input.write(".\n");
    const result = await done;
    assert.deepEqual(result, { interrupted: true, repos: ["alpha", "beta"] });
  });
});

describe("superviseCommands: comandos do hub", () => {
  it("aceita repos fora do dev e roda test, create-branch e open", async () => {
    const node = `"${process.execPath}" "${fixture}"`;
    const { ops, calls } = fakeOps({
      gitRepos: () => ["alpha", "zeta"],
      packageRepos: () => ["alpha", "zeta"],
      testCommand: (repo) => `${node} crash ${repo === "alpha" ? 0 : 1}`,
      taskTarget: (repo) => ({ name: repo, cwd: here, env: process.env }),
      createBranch: (nova, origem, repos) => {
        calls.push(["create-branch", nova, origem, repos]);
        return { okCount: repos.length, errorCount: 0, skippedCount: 0 };
      },
      open: (repos, log) => {
        calls.push(["open", repos]);
        log("Source Control: ok");
      },
    });
    const { input, out, done } = startSupervisor([descriptor("alpha")], ops);
    await waitFor(() => pidsOf(out.read(), "alpha").length === 1);
    const [alpha] = pidsOf(out.read(), "alpha");

    input.write("pull zeta\n");
    await waitFor(() => calls.some((c) => c[0] === "pull"));
    assert.deepEqual(calls.find((c) => c[0] === "pull"), ["pull", ["zeta"]]);

    input.write("pull nope\n");
    await waitFor(() => /Repo desconhecido: nope/.test(out.read()));

    input.write("cb feat/x main zeta 1\n");
    await waitFor(() => calls.some((c) => c[0] === "create-branch"));
    assert.deepEqual(calls.find((c) => c[0] === "create-branch"), [
      "create-branch",
      "feat/x",
      "main",
      ["zeta", "alpha"],
    ]);

    input.write("open\n");
    await waitFor(() => calls.some((c) => c[0] === "open"));
    assert.deepEqual(calls.find((c) => c[0] === "open"), ["open", ["alpha"]]);

    input.write("test alpha zeta\n");
    await waitFor(() => /zeta: testes falharam \(código 1\)/.test(out.read()));
    assert.match(out.read(), /alpha: testes passaram/);
    assert.equal(isAlive(alpha), true, "test não para o servidor");
    assert.equal(pidsOf(out.read(), "alpha").length, 1);

    input.write("q\n");
    await done;
  });
});
