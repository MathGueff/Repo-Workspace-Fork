import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  ancestry,
  createPortProbe,
  displayHost,
  enablesInspector,
  hostPorts,
  isDevtoolsEndpoint,
  parseLsof,
  parseNetstat,
  parseProcessTable,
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

describe("parseLsof e tabela de processos", () => {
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

  it("reconhece as flags que ligam o inspector", () => {
    for (const cmd of [
      "node --inspect app.js",
      "node --inspect=127.0.0.1:9230 app.js",
      '"C:\\nodejs\\node.exe" --inspect-brk app.js',
      "node --inspect-wait",
    ]) {
      assert.equal(enablesInspector(cmd), true, cmd);
    }
    for (const cmd of ["node app.js", "node --inspect-port=9230 app.js", "node app.js --inspector-ui"]) {
      assert.equal(enablesInspector(cmd), false, cmd);
    }
  });
});

describe("hosts exibidos", () => {
  it("local vira localhost; IP específico aparece como é", () => {
    assert.equal(displayHost("0.0.0.0"), "localhost");
    assert.equal(displayHost("::"), "localhost");
    assert.equal(displayHost("*"), "localhost");
    assert.equal(displayHost("127.0.0.5"), "localhost");
    assert.equal(displayHost("::1"), "localhost");
    assert.equal(displayHost("10.10.0.87"), "10.10.0.87");
    assert.equal(displayHost("fe80::1"), "[fe80::1]");
  });

  it("uma entrada por porta, em ordem, sem filtrar nenhuma", () => {
    assert.deepEqual(
      hostPorts([
        { address: "127.0.0.1", port: 3015 },
        { address: "10.0.0.5", port: 3000 },
        { address: "::", port: 3000 },
        { address: "0.0.0.0", port: 52000 },
        { address: "10.0.0.5", port: 8080 },
      ]),
      [
        { host: "localhost", port: 3000 },
        { host: "localhost", port: 3015 },
        { host: "10.0.0.5", port: 8080 },
        { host: "localhost", port: 52000 },
      ],
    );
  });
});

describe("isDevtoolsEndpoint", () => {
  const serve = (handler) =>
    new Promise((resolve) => {
      const server = http.createServer(handler);
      server.listen(0, "127.0.0.1", () => resolve(server));
    });

  it("reconhece o /json/version do inspector numa porta qualquer", async () => {
    const server = await serve((_req, res) =>
      res.end(JSON.stringify({ Browser: "node.js/v22.12.0", "Protocol-Version": "1.1" })),
    );
    try {
      assert.equal(await isDevtoolsEndpoint("localhost", server.address().port), true);
    } finally {
      server.close();
    }
  });

  it("app comum (404, HTML, JSON sem a assinatura) não é inspector", async () => {
    const server = await serve((req, res) => {
      if (req.url === "/json/version") {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "not found" }));
      } else res.end("<html></html>");
    });
    try {
      assert.equal(await isDevtoolsEndpoint("localhost", server.address().port), false);
    } finally {
      server.close();
    }
  });
});

describe("createPortProbe", () => {
  const netstat = (rows) =>
    rows.map(([addr, pid]) => `  TCP    ${addr}    0.0.0.0:0    LISTENING    ${pid}`).join("\n");

  it("atribui as portas ao servidor pela árvore e só lê a tabela com pid novo", async () => {
    let listing = netstat([
      ["127.0.0.1:3009", 101],
      ["127.0.0.1:3000", 101],
      ["0.0.0.0:4000", 201],
      ["0.0.0.0:135", 7],
      ["127.0.0.1:9229", 101],
    ]);
    let tables = 0;
    const asked = [];
    const probe = createPortProbe({
      platform: "win32",
      run: async (file) => {
        if (file === "netstat") return listing;
        tables += 1;
        // 100 (shell do core) → 101 (node com --inspect); 200 (shell do web) → 201; 7 é de fora.
        return "100 1 cmd /c yarn dev\n101 100 node --inspect main.js\n200 1 cmd /c vite\n201 200 node vite.js\n7 1 svchost\n";
      },
      isInspector: async (_host, port) => {
        asked.push(port);
        return port === 9229;
      },
    });

    const first = await probe([100, 200]);
    assert.deepEqual(first.get(100), [
      { host: "localhost", port: 3000 },
      { host: "localhost", port: 3009 },
    ]);
    assert.deepEqual(first.get(200), [{ host: "localhost", port: 4000 }]);
    assert.equal(tables, 1);
    assert.deepEqual(asked.sort(), [3000, 3009, 9229], "só o processo com --inspect é perguntado");

    await probe([100, 200]);
    assert.equal(tables, 1, "pids conhecidos não leem a tabela de novo");
    assert.equal(asked.length, 3, "resultado do inspector fica em cache");

    // Consulta só com um servidor não estraga o cache para a consulta com todos.
    assert.deepEqual([...(await probe([200])).keys()], [200]);
    assert.deepEqual((await probe([100, 200])).get(100).length, 2);

    listing = netstat([["0.0.0.0:4000", 201]]);
    assert.deepEqual((await probe([100, 200])).get(100), [], "porta fechada some");
  });
});
