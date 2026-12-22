import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createPortProbe,
  parseLsof,
  parseNetstat,
} from "../scripts/lib/listening-ports.mjs";

describe("parseNetstat", () => {
  it("pega LISTEN de IPv4 e IPv6 pela porta remota 0, em qualquer idioma", () => {
    const text = [
      "Conexões ativas",
      "  Proto  Endereço local         Endereço externo       Estado           PID",
      "  TCP    0.0.0.0:4000           0.0.0.0:0              LISTENING       5776",
      "  TCP    127.0.0.1:3009         0.0.0.0:0              ESCUTANDO       812",
      "  TCP    127.0.0.1:3009         127.0.0.1:51000        ESTABLISHED     812",
      "  TCP    [::]:3002              [::]:0                 LISTENING       90",
      "  TCP    [::1]:5173             [::]:0                 LISTENING       91",
      "  UDP    0.0.0.0:5353           *:*                                    1200",
    ].join("\r\n");
    assert.deepEqual(parseNetstat(text), [
      { pid: 5776, address: "0.0.0.0", port: 4000 },
      { pid: 812, address: "127.0.0.1", port: 3009 },
      { pid: 90, address: "::", port: 3002 },
      { pid: 91, address: "::1", port: 5173 },
    ]);
  });
});

describe("parseLsof", () => {
  it("lê lsof -Fpn de todos os pids", () => {
    assert.deepEqual(parseLsof("p10\nn*:3000\nn[::1]:3001\np99\nn10.0.0.5:4000\n"), [
      { pid: 10, address: "*", port: 3000 },
      { pid: 10, address: "::1", port: 3001 },
      { pid: 99, address: "10.0.0.5", port: 4000 },
    ]);
  });
});

describe("createPortProbe", () => {
  const netstat = (rows) =>
    rows.map(([addr, pid]) => `  TCP    ${addr}    0.0.0.0:0    LISTENING    ${pid}`).join("\n");

  it("identifica porta de aplicação aberta ignorando a porta do --inspect (inclusive IPv6)", async () => {
    let listing = netstat([
      ["127.0.0.1:9229", 101],
      ["[::1]:9230", 201],
      ["0.0.0.0:4000", 201],
      ["0.0.0.0:135", 7],
    ]);
    const procText = [
      "100 1 cmd /c yarn dev",
      "101 100 node --inspect main.js",
      "200 1 cmd /c vite",
      "201 200 node --inspect=[::1]:9230 vite.js",
      "7 1 svchost",
    ].join("\n");

    const probe = createPortProbe({
      platform: "win32",
      run: async (file) => (file === "netstat" ? listing : procText),
    });

    const first = await probe([100, 200]);
    assert.deepEqual(first.get(100), { listening: false, watcher: "none" }, "9229 do --inspect não conta como app");
    assert.deepEqual(first.get(200), { listening: true, watcher: "none" }, "4000 conta como app");

    listing = netstat([
      ["127.0.0.1:9229", 101],
      ["127.0.0.1:3000", 101],
    ]);
    const second = await probe([100, 200]);
    assert.deepEqual(second.get(100), { listening: true, watcher: "none" });
    assert.deepEqual(second.get(200), { listening: false, watcher: "none" });
  });

  it("detecta watcher sem filho (idle) vs com filho vivo (active) e recuperação após fix", async () => {
    const listing = netstat([["0.0.0.0:4000", 301]]);
    let procText = [
      // 100: tsnd vivo, filho wrap.js já morreu; conhost continua vivo no Windows
      '100 1 "C:\\Windows\\system32\\cmd.exe" /d /s /c yarn dev',
      "101 100 \\??\\C:\\Windows\\system32\\conhost.exe 0x4",
      '102 100 node "C:\\repo\\node_modules\\ts-node-dev\\lib\\bin.js" --respawn source/server.ts',
      // 200: tsnd vivo e filho wrap.js ainda subindo sem porta aberta
      '200 1 "C:\\Windows\\system32\\cmd.exe" /d /s /c yarn dev',
      '202 200 node "C:\\core\\node_modules\\ts-node-dev\\lib\\bin.js" --respawn source/main.ts',
      '203 202 C:\\nodejs\\node.exe -r C:/Temp/ts-node-dev-hook.js "C:\\core\\node_modules\\ts-node-dev\\lib\\wrap.js" source/main.ts',
      // 300: vite com porta 4000 aberta
      '300 1 "C:\\Windows\\system32\\cmd.exe" /d /s /c vite',
      "301 300 node C:\\web\\node_modules\\vite\\bin\\vite.js",
    ].join("\n");

    const probe = createPortProbe({
      platform: "win32",
      run: async (file) => (file === "netstat" ? listing : procText),
    });

    const res = await probe([100, 200, 300]);
    assert.deepEqual(res.get(100), { listening: false, watcher: "idle" });
    assert.deepEqual(res.get(200), { listening: false, watcher: "active" });
    assert.deepEqual(res.get(300), { listening: true, watcher: "none" });

    // Se o usuário corrige o arquivo e o tsnd do 100 sobe novo filho wrap.js, vira active.
    procText +=
      '\n104 102 C:\\nodejs\\node.exe -r C:/Temp/hook.js "C:\\repo\\node_modules\\ts-node-dev\\lib\\wrap.js" source/server.ts';
    const afterFix = await probe([100]);
    assert.deepEqual(afterFix.get(100), { listening: false, watcher: "active" });
  });
});
