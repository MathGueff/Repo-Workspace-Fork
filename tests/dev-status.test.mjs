import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEPS_MARKER,
  collectRepoInfo,
  collectRepoInfoAsync,
  currentBranch,
  currentBranchAsync,
  dependencyState,
  formatDuration,
  formatStatusLines,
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

  it("subindo até abrir porta ou passar janela de boot; porta fechada acusa erro sem exibir hosts", () => {
    const snapshot = {
      addable: [],
      repos: [
        {
          ...base,
          name: "web",
          status: "running",
          pid: 1,
          listening: true,
          hadPort: true,
        },
        { ...base, name: "api", status: "stopped", listening: false },
        {
          ...base,
          name: "srv",
          status: "running",
          pid: 2,
          startedAt: now - 30_000,
          listening: false,
          hadPort: false,
        },
        {
          ...base,
          name: "old",
          status: "running",
          pid: 3,
          startedAt: now - 10 * 60_000,
          listening: false,
          hadPort: false,
        },
        {
          ...base,
          name: "tsnd",
          status: "running",
          pid: 4,
          listening: false,
          hadPort: true,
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
      "",
      "   2. api   parado",
      "      main",
      "",
      "   3. srv   subindo… pid 2 há 30 s",
      "      main",
      "",
      "   4. old   rodando pid 3 há 10 min",
      "      main",
      "",
      "   5. tsnd  erro pid 4 · porta fechada",
      "      main",
    ]);
    // A janela de boot pode ser sobrescrita via opção.
    const short = formatStatusLines(
      { addable: [], repos: [snapshot.repos[2]] },
      infos,
      { color: false, now, bootWindowMs: 10_000 },
    );
    assert.equal(short[0], "   1. srv  rodando pid 2 há 30 s");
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

  it("acusa erro pelo estado do watcher no SO (watcherIdle) sem depender de log nem exibir hosts", () => {
    const snapshot = {
      addable: [],
      repos: [
        {
          ...base,
          name: "api-server",
          status: "running",
          pid: 13464,
          startedAt: now - 3 * 60_000,
          listening: false,
          hadPort: false,
          watcherIdle: true,
        },
        {
          ...base,
          name: "reloaded",
          status: "running",
          pid: 20,
          startedAt: now - 5 * 60_000,
          listening: false,
          hadPort: true,
          watcherIdle: true,
        },
        {
          ...base,
          name: "booting-core",
          status: "running",
          pid: 25,
          startedAt: now - 60_000,
          listening: false,
          hadPort: false,
          watcherIdle: false,
        },
        {
          ...base,
          name: "healthy",
          status: "running",
          pid: 30,
          listening: true,
          hadPort: true,
          watcherIdle: false,
        },
      ],
    };
    const infos = new Map(snapshot.repos.map((r) => [r.name, info()]));
    const lines = formatStatusLines(snapshot, infos, { color: false, now });
    assert.deepEqual(lines, [
      "   1. api-server    erro pid 13464 há 3 min · aguardando alterações",
      "      main",
      "",
      "   2. reloaded      erro pid 20 há 5 min · porta fechada",
      "      main",
      "",
      "   3. booting-core  subindo… pid 25 há 1 min",
      "      main",
      "",
      "   4. healthy       rodando pid 30",
      "      main",
    ]);
  });
});

describe("currentBranch / collectRepoInfo", () => {
  it("não herda branch nem arquivos alterados de um repositório git pai", async () => {
    const parent = tempRepo();
    const child = path.join(parent, "service-without-git");
    try {
      fs.mkdirSync(child);
      const init = spawnSync("git", ["init"], { cwd: parent, encoding: "utf8" });
      assert.equal(init.status, 0);
      fs.writeFileSync(path.join(parent, "dirty.txt"), "alterado");

      assert.equal(currentBranch(child), null);
      assert.equal(await currentBranchAsync(child), null);
      const info = collectRepoInfo(child);
      assert.equal(info.branch, null);
      assert.equal(info.dirty, 0);
      assert.equal(info.ahead, 0);
      assert.equal(info.behind, 0);
      assert.equal(info.hasUpstream, false);
      assert.deepEqual(await collectRepoInfoAsync(child), info);

      // Também garante paridade em um repositório git real com working tree sujo.
      spawnSync("git", ["config", "user.email", "t@t"], { cwd: parent, encoding: "utf8" });
      spawnSync("git", ["config", "user.name", "t"], { cwd: parent, encoding: "utf8" });
      spawnSync("git", ["add", "dirty.txt"], { cwd: parent, encoding: "utf8" });
      spawnSync("git", ["commit", "-qm", "init"], { cwd: parent, encoding: "utf8" });
      fs.writeFileSync(path.join(parent, "dirty.txt"), "alterado de novo");
      assert.deepEqual(await collectRepoInfoAsync(parent), collectRepoInfo(parent));
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});
