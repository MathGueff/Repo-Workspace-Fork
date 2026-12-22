import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ancestry,
  createPortProbe,
  inspectorPort,
  isAuxiliaryCommand,
  isWatcherCommand,
  parseLsof,
  parseNetstat,
  parseProcessTable,
  watcherStates,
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

describe("parseLsof, tabela de processos e inspectorPort", () => {
  it("lê lsof -Fpn de todos os pids", () => {
    assert.deepEqual(parseLsof("p10\nn*:3000\nn[::1]:3001\np99\nn10.0.0.5:4000\n"), [
      { pid: 10, address: "*", port: 3000 },
      { pid: 10, address: "::1", port: 3001 },
      { pid: 99, address: "10.0.0.5", port: 4000 },
    ]);
  });

  it("lê pid, pai e linha de comando, e sobe a cadeia de pais", () => {
    const table = parseProcessTable("1 0\n10 1 cmd.exe /d /s /c yarn dev\n11 10\n12 11 node --inspect app.js\n20 1\n");
    assert.deepEqual(table.get(12), { ppid: 11, command: "node --inspect app.js" });
    assert.deepEqual(table.get(11), { ppid: 10, command: "" });
    assert.deepEqual(ancestry(12, table), [12, 11, 10, 1]);
    assert.deepEqual(ancestry(77, table), [77]);
  });

  it("extrai a porta do inspector pela linha de comando sem rede (IPv4, IPv6 e padrão 9229)", () => {
    assert.equal(inspectorPort("node --inspect app.js"), 9229);
    assert.equal(inspectorPort('"C:\\nodejs\\node.exe" --inspect-brk app.js'), 9229);
    assert.equal(inspectorPort("node --inspect-wait"), 9229);
    assert.equal(inspectorPort("node --inspect=9230 app.js"), 9230);
    assert.equal(inspectorPort("node --inspect=127.0.0.1:9231 app.js"), 9231);
    assert.equal(inspectorPort("node --inspect=[::1]:9232 app.js"), 9232);
    assert.equal(inspectorPort("node --inspect --inspect-port=9235 app.js"), 9235);
    assert.equal(inspectorPort("node --inspect --inspect-port 127.0.0.1:9236 app.js"), 9236);
    assert.equal(inspectorPort("node app.js"), null);
    assert.equal(inspectorPort("node --inspect-port=9230 app.js"), null);
    assert.equal(inspectorPort("node app.js --inspector-ui"), null);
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

describe("isWatcherCommand / isAuxiliaryCommand / watcherStates", () => {
  it("reconhece tsnd, nodemon, tsx watch e node --watch, ignorando shells, filhos e watchers in-process", () => {
    for (const cmd of [
      'node "C:\\repo\\node_modules\\ts-node-dev\\lib\\bin.js" --respawn source/server.ts',
      "node --inspect /app/node_modules/.bin/tsnd --respawn source/server.ts",
      "/usr/bin/env node /app/node_modules/.bin/ts-node-dev source/server.ts",
      "node /app/node_modules/nodemon/bin/nodemon.js build/main.js",
      "nodemon server.js",
      "node /app/node_modules/tsx/dist/cli.mjs watch src/index.ts",
      "tsx watch src/index.ts",
      '"C:\\Program Files\\nodejs\\node.exe" --watch C:\\app\\server.mjs',
      "node -r dotenv/config --watch-path=./src src/server.js",
    ]) {
      assert.equal(isWatcherCommand(cmd), true, `deveria ser watcher: ${cmd}`);
    }

    for (const cmd of [
      '"C:\\Windows\\system32\\cmd.exe" /d /s /c tsnd --respawn source/server.ts',
      "/bin/sh -c nodemon server.js",
      'node "C:\\Program Files\\Yarn\\bin\\yarn.js" dev',
      'C:\\nodejs\\node.exe -r C:/Temp/hook.js "C:\\repo\\node_modules\\ts-node-dev\\lib\\wrap.js" source/server.ts',
      "node --import file:///app/node_modules/tsx/dist/loader.mjs src/index.ts",
      "node /app/node_modules/tsx/dist/cli.mjs src/one-off-script.ts",
      "C:\\nodejs\\node.exe C:\\app\\server.mjs",
      'node "C:\\repo\\node_modules\\typescript\\lib\\tsc.js" --watch',
      "node /app/node_modules/jest/bin/jest.js --watch",
      "node /app/node_modules/vite/bin/vite.js",
    ]) {
      assert.equal(isWatcherCommand(cmd), false, `NÃO deveria ser watcher: ${cmd}`);
    }
  });

  it("marca conhost.exe e esbuild --service como auxiliares para não mascarar filho morto", () => {
    assert.equal(isAuxiliaryCommand("\\??\\C:\\Windows\\system32\\conhost.exe 0x4"), true);
    assert.equal(isAuxiliaryCommand('"/app/node_modules/@esbuild/bin/esbuild" --service=0.21.5 --ping'), true);
    assert.equal(isAuxiliaryCommand("node server.js"), false);

    const table = parseProcessTable(
      [
        "10 1 /bin/sh -c yarn dev",
        "11 10 node /app/node_modules/tsx/dist/cli.mjs watch src/server.ts",
        "12 11 /app/node_modules/@esbuild/linux-x64/bin/esbuild --service=0.21.5 --ping",
      ].join("\n"),
    );
    assert.equal(watcherStates([10], table).get(10), "idle");
  });

  it("reconhece watchers e auxiliares na saída do ps (Unix, sem aspas) quando há espaços no caminho", () => {
    for (const cmd of [
      "/Users/dev/my projects/.nvm/bin/node /Users/dev/my projects/app/node_modules/ts-node-dev/lib/bin.js --respawn source/server.ts",
      "node /Users/dev/my projects/app/node_modules/.bin/tsnd --respawn source/server.ts",
      "node /Users/dev/my projects/app/node_modules/tsx/dist/cli.mjs watch /Users/dev/my projects/app/src/index.ts",
      "/Users/dev/my projects/app/node_modules/.bin/nodemon src/index.js",
    ]) {
      assert.equal(isWatcherCommand(cmd), true, `deveria reconhecer watcher com espaços: ${cmd}`);
    }

    for (const cmd of [
      "/bin/sh -c /Users/dev/my projects/app/node_modules/.bin/tsnd source/server.ts",
      "node -r /Users/dev/my projects/tmp/ts-node-dev-hook.js /Users/dev/my projects/app/node_modules/ts-node-dev/lib/wrap.js source/server.ts",
      "node /Users/dev/my projects/app/node_modules/tsx/dist/cli.mjs /Users/dev/my projects/app/src/one-off.ts",
      "node /Users/dev/my projects/app/node_modules/typescript/lib/tsc.js --watch",
    ]) {
      assert.equal(isWatcherCommand(cmd), false, `NÃO deveria reconhecer como watcher: ${cmd}`);
    }

    assert.equal(
      isAuxiliaryCommand(
        "/Users/dev/my projects/app/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.21.5 --ping",
      ),
      true,
    );
  });
});
