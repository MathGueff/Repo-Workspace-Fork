import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEPS_MARKER,
  dependencyState,
  extractLocalUrls,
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

describe("extractLocalUrls", () => {
  it("lê URLs locais com cor no meio e normaliza 0.0.0.0", () => {
    assert.deepEqual(
      extractLocalUrls("  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m"),
      ["http://localhost:5173"],
    );
    assert.deepEqual(extractLocalUrls("Listening on http://0.0.0.0:8000/"), [
      "http://localhost:8000",
    ]);
    assert.deepEqual(extractLocalUrls("Network: http://192.168.0.10:5173/"), []);
    assert.deepEqual(extractLocalUrls("GET https://api.example.com/x 200"), []);
  });

  it("cai para a porta quando o servidor não imprime URL", () => {
    assert.deepEqual(extractLocalUrls("Server listening on port 3000"), [
      "http://localhost:3000",
    ]);
    assert.deepEqual(extractLocalUrls("connected to mongo, pool size 10"), []);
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
          urls: ["http://localhost:5173"],
          ready: true,
        },
        { ...base, name: "api", status: "stopped", urls: ["http://localhost:3000"] },
        {
          ...base,
          name: "srv",
          status: "running",
          pid: 2,
          startedAt: now - 30_000,
          urls: [],
          ready: false,
        },
        {
          ...base,
          name: "old",
          status: "running",
          pid: 3,
          startedAt: now - 10 * 60_000,
          urls: [],
          ready: false,
        },
      ],
    };
    const infos = new Map([
      ["web", info()],
      ["api", info()],
      ["srv", info()],
      ["old", info()],
    ]);
    const lines = formatStatusLines(snapshot, infos, { color: false, now });
    assert.deepEqual(lines, [
      "   1. web  rodando pid 1",
      "      main",
      "      host http://localhost:5173",
      "",
      "   2. api  parado",
      "      main",
      "",
      "   3. srv  subindo… pid 2 há 30 s",
      "      main",
      "",
      "   4. old  rodando pid 3 há 10 min · host não detectado",
      "      main",
    ]);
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
});
