import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEPS_MARKER,
  collectRepoInfo,
  currentBranch,
  dependencyState,
  extractLogError,
  formatDuration,
  formatStatusLines,
  isLogRestart,
  markDependenciesInstalled,
} from "../scripts/lib/dev-status.mjs";

const tempRepo = () => fs.mkdtempSync(path.join(os.tmpdir(), "dev-status-"));
const setMtime = (file, secondsAgo) => {
  const t = new Date(Date.now() - secondsAgo * 1000);
  fs.utimesSync(file, t, t);
};

describe("dependencyState", () => {
  it("n/a sem package.json e missing sem node_modules", () => {
    const dir = tempRepo();
    try {
      assert.equal(dependencyState(dir), "n/a");
      fs.writeFileSync(path.join(dir, "package.json"), "{}");
      assert.equal(dependencyState(dir), "missing");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compara o mtime do yarn.lock com o .yarn-integrity", () => {
    const dir = tempRepo();
    try {
      fs.writeFileSync(path.join(dir, "package.json"), "{}");
      fs.writeFileSync(path.join(dir, "yarn.lock"), "a");
      fs.mkdirSync(path.join(dir, "node_modules"));
      assert.equal(dependencyState(dir), "unknown");
      const integrity = path.join(dir, "node_modules", ".yarn-integrity");
      fs.writeFileSync(integrity, "{}");
      setMtime(path.join(dir, "yarn.lock"), 60);
      assert.equal(dependencyState(dir), "ok");
      setMtime(integrity, 120);
      assert.equal(dependencyState(dir), "stale");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marcador do dev vale pelo conteúdo, não pelo mtime", () => {
    const dir = tempRepo();
    try {
      fs.writeFileSync(path.join(dir, "package.json"), '{"dependencies":{"a":"1"}}');
      fs.writeFileSync(path.join(dir, "yarn.lock"), "a");
      fs.mkdirSync(path.join(dir, "node_modules"));
      const integrity = path.join(dir, "node_modules", ".yarn-integrity");
      fs.writeFileSync(integrity, "{}");
      setMtime(integrity, 120);
      markDependenciesInstalled(dir);
      assert.ok(fs.existsSync(path.join(dir, "node_modules", DEPS_MARKER)));
      // Checkout que volta ao mesmo lockfile: mtime novo, conteúdo igual.
      fs.writeFileSync(path.join(dir, "yarn.lock"), "a");
      assert.equal(dependencyState(dir), "ok");
      fs.writeFileSync(path.join(dir, "yarn.lock"), "b");
      assert.equal(dependencyState(dir), "stale");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("formatDuration", () => {
  it("segundos, minutos e horas", () => {
    assert.equal(formatDuration(45_000), "45 s");
    assert.equal(formatDuration(12 * 60_000), "12 min");
    assert.equal(formatDuration(65 * 60_000), "1 h 05 min");
  });
});

describe("formatStatusLines", () => {
  const now = new Date(2026, 11, 11, 10, 50).getTime();
  const base = {
    cwd: "x",
    pid: null,
    startedAt: null,
    restarts: 0,
    lastExit: null,
    branchAtStart: null,
    activity: null,
    hidden: false,
  };
  const info = (o = {}) => ({
    branch: "main",
    ahead: 0,
    behind: 0,
    hasUpstream: true,
    dirty: 0,
    deps: "ok",
    ...o,
  });

  it("mostra queda, reinícios, branch trocada e deps", () => {
    const snapshot = {
      addable: ["gamma"],
      repos: [
        {
          ...base,
          name: "core",
          status: "running",
          pid: 10,
          startedAt: now - 12 * 60_000,
          restarts: 3,
          branchAtStart: "main",
        },
        {
          ...base,
          name: "server",
          status: "stopped",
          lastExit: { text: "código 1", at: new Date(2026, 11, 11, 10, 42).getTime(), crashed: true },
        },
      ],
    };
    const infos = new Map([
      ["core", info({ branch: "feat/x", dirty: 1, deps: "missing" })],
      ["server", info({ hasUpstream: false, ahead: 0 })],
    ]);
    const lines = formatStatusLines(snapshot, infos, { color: false, now });
    assert.deepEqual(lines, [
      "   1. core    rodando pid 10 há 12 min · 3 reinícios",
      "      feat/x · ● 1 alterado · ⚠ sem node_modules: rode install core · ⚠ subiu em main: rs core",
      "",
      "   2. server  caiu (código 1) às 10:42",
      "      main sem upstream",
      "",
      "  Dica: adicione novos repositórios com add <repo>",
    ]);
  });

  it("subindo até anunciar o host; host só com o servidor rodando", () => {
    const snapshot = {
      addable: [],
      repos: [
        {
          ...base,
          name: "web",
          status: "running",
          pid: 1,
          hosts: [
            { url: "http://localhost:3000", label: "app" },
            { url: "http://localhost:3015", label: null },
          ],
          ready: true,
        },
        { ...base, name: "api", status: "stopped", hosts: [{ url: "http://localhost:3000", label: null }] },
        {
          ...base,
          name: "srv",
          status: "running",
          pid: 2,
          startedAt: now - 30_000,
          hosts: [],
          ready: false,
        },
        {
          ...base,
          name: "old",
          status: "running",
          pid: 3,
          startedAt: now - 10 * 60_000,
          hosts: [],
          ready: false,
        },
        {
          ...base,
          name: "tsnd",
          status: "running",
          pid: 4,
          hosts: [],
          ready: true,
        },
      ],
    };
    const infos = new Map([
      ["web", info()],
      ["api", info()],
      ["srv", info()],
      ["old", info()],
      ["tsnd", info()],
    ]);
    const lines = formatStatusLines(snapshot, infos, { color: false, now });
    assert.deepEqual(lines, [
      "   1. web   rodando pid 1",
      "      main",
      "      host app http://localhost:3000 · http://localhost:3015",
      "",
      "   2. api   parado",
      "      main",
      "",
      "   3. srv   subindo… pid 2 há 30 s",
      "      main",
      "",
      "   4. old   rodando pid 3 há 10 min · host não detectado",
      "      main",
      "",
      "   5. tsnd  rodando pid 4 · host fechado",
      "      main",
    ]);
    // A janela de boot vem da config.
    const short = formatStatusLines(
      { addable: [], repos: [snapshot.repos[2]] },
      infos,
      { color: false, now, bootWindowMs: 10_000 },
    );
    assert.equal(short[0], "   1. srv  rodando pid 2 há 30 s · host não detectado");
  });

  it("parada pedida, atividade e oculto pelo focus", () => {
    const snapshot = {
      addable: [],
      repos: [
        {
          ...base,
          name: "core",
          status: "stopped",
          lastExit: { text: "código 1", at: new Date(2026, 11, 11, 10, 40).getTime(), crashed: false },
          activity: "instalando",
          hidden: true,
        },
      ],
    };
    const lines = formatStatusLines(snapshot, new Map([["core", null]]), { color: false, now });
    assert.deepEqual(lines, [
      "   1. core  parado às 10:40 · instalando… · oculto pelo focus",
      "      git indisponível",
    ]);
  });

  it("usa watcherIdle (SO) para acusar erro e o log só para detalhar (sem falso positivo)", () => {
    const snapshot = {
      addable: [],
      repos: [
        {
          ...base,
          name: "indiky-server",
          status: "running",
          pid: 13464,
          startedAt: now - 3 * 60_000,
          hosts: [],
          ready: false,
          watcherIdle: true,
          lastError: "Error: listen EADDRNOTAVAIL: address not available 10.10.0.44:5008",
        },
        {
          ...base,
          name: "silent-crash",
          status: "running",
          pid: 15,
          startedAt: now - 3 * 60_000,
          hosts: [],
          ready: false,
          watcherIdle: true,
          lastError: null,
        },
        {
          ...base,
          name: "reloaded",
          status: "running",
          pid: 20,
          startedAt: now - 5 * 60_000,
          hosts: [],
          ready: true,
          watcherIdle: true,
          lastError: "SyntaxError: Unexpected token '}'",
        },
        {
          ...base,
          name: "booting-core",
          status: "running",
          pid: 25,
          startedAt: now - 60_000,
          hosts: [],
          ready: false,
          watcherIdle: false,
          lastError: "Error: optional cache unavailable during boot",
        },
        {
          ...base,
          name: "healthy",
          status: "running",
          pid: 30,
          hosts: [{ url: "http://localhost:4000", label: null }],
          ready: true,
          watcherIdle: false,
          lastError: "Error: ignore me while port is open",
        },
      ],
    };
    const infos = new Map(snapshot.repos.map((r) => [r.name, info()]));
    const lines = formatStatusLines(snapshot, infos, { color: false, now });
    assert.deepEqual(lines, [
      "   1. indiky-server  erro pid 13464 há 3 min · aguardando alterações",
      "      main",
      "      erro Error: listen EADDRNOTAVAIL: address not available 10.10.0.44:5008",
      "",
      "   2. silent-crash   erro pid 15 há 3 min · aguardando alterações",
      "      main",
      "",
      "   3. reloaded       erro pid 20 há 5 min · host fechado",
      "      main",
      "      erro SyntaxError: Unexpected token '}'",
      "",
      "   4. booting-core   subindo… pid 25 há 1 min",
      "      main",
      "",
      "   5. healthy        rodando pid 30",
      "      main",
      "      host http://localhost:4000",
    ]);
  });
});

describe("extractLogError / isLogRestart", () => {
  it("extrai mensagens de erro de tsnd, exceções do Node/TS e remove ANSI sem pegar stack trace", () => {
    assert.equal(
      extractLogError("\x1b[31m[ERROR] 19:24:17 Error: listen EADDRNOTAVAIL: address not available 10.10.0.44:5008\x1b[0m"),
      "Error: listen EADDRNOTAVAIL: address not available 10.10.0.44:5008",
    );
    assert.equal(
      extractLogError("TypeError: Cannot read properties of undefined (reading 'port')"),
      "TypeError: Cannot read properties of undefined (reading 'port')",
    );
    assert.equal(
      extractLogError("source/server.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'."),
      "source/server.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    );
    assert.equal(extractLogError("    at Server.setupListenHandle [as _listen2] (node:net:1886:21)"), null);
    assert.equal(extractLogError("Server running on port 3000"), null);
  });

  it("trunca mensagens muito longas", () => {
    const long = `[ERROR] 12:00:00 ${"x".repeat(120)}`;
    const parsed = extractLogError(long);
    assert.equal(parsed.length, 90);
    assert.ok(parsed.endsWith("…"));
  });

  it("reconhece reinício de ts-node-dev, nodemon e node --watch", () => {
    assert.equal(isLogRestart("\x1b[32m[INFO] 19:25:00 Restarting: source/server.ts has been modified\x1b[0m"), true);
    assert.equal(isLogRestart("[nodemon] restarting due to changes..."), true);
    assert.equal(isLogRestart("Restarting 'source/server.ts'"), true);
    assert.equal(isLogRestart("[INFO] 19:25:00 ts-node-dev ver. 2.0.0"), false);
  });
});

describe("currentBranch / collectRepoInfo", () => {
  it("não herda branch nem arquivos alterados de um repositório git pai", () => {
    const parent = tempRepo();
    const child = path.join(parent, "service-without-git");
    try {
      fs.mkdirSync(child);
      const init = spawnSync("git", ["init"], { cwd: parent, encoding: "utf8" });
      assert.equal(init.status, 0);
      fs.writeFileSync(path.join(parent, "dirty.txt"), "alterado");

      assert.equal(currentBranch(child), null);
      const info = collectRepoInfo(child);
      assert.equal(info.branch, null);
      assert.equal(info.dirty, 0);
      assert.equal(info.ahead, 0);
      assert.equal(info.behind, 0);
      assert.equal(info.hasUpstream, false);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});
