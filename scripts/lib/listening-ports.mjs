import { execFile } from "node:child_process";
import http from "node:http";

/**
 * Tempos da detecção de host; o `repos.config.json` sobrescreve em `hostDetection`.
 * - throttleMs: intervalo mínimo entre duas consultas ao SO.
 * - idleMs: sem log novo por esse tempo, consulta uma última vez.
 * - bootWindowMs: depois disso, log deixa de disparar consulta e o servidor
 *   sem porta vira "host não detectado".
 */
export const DEFAULT_HOST_DETECTION = Object.freeze({
  throttleMs: 1000,
  idleMs: 2000,
  bootWindowMs: 3 * 60_000,
});

/** @typedef {{ pid: number, address: string, port: number }} Listener */
/** @typedef {{ host: string, port: number }} HostPort */

/** "host:porta" do SO, com IPv6 entre colchetes. @returns {{ address: string, port: number } | null} */
function splitAddress(text) {
  const m = /^(.*):(\d+)$/.exec(text);
  if (!m) return null;
  return { address: m[1].replace(/^\[|\]$/g, "").replace(/%.*$/, ""), port: Number(m[2]) };
}

/**
 * Sockets TCP em LISTEN de `netstat -ano`. Reconhece o LISTEN pelo endereço
 * remoto de porta 0, não pelo texto do estado (que muda com o idioma do Windows).
 *
 * @param {string} text
 * @returns {Listener[]}
 */
export function parseNetstat(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP/i.test(cols[0])) continue;
    const local = splitAddress(cols[1]);
    const remote = splitAddress(cols[2]);
    const pid = Number(cols[cols.length - 1]);
    if (!local || !remote || remote.port !== 0 || !Number.isInteger(pid)) continue;
    out.push({ pid, address: local.address, port: local.port });
  }
  return out;
}

/**
 * Sockets em LISTEN de `lsof -nP -iTCP -sTCP:LISTEN -Fpn`.
 *
 * @param {string} text
 * @returns {Listener[]}
 */
export function parseLsof(text) {
  const out = [];
  let pid = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null) {
      const local = splitAddress(line.slice(1));
      if (local) out.push({ pid, ...local });
    }
  }
  return out;
}

/** @typedef {Map<number, { ppid: number, command: string }>} ProcessTable */

/**
 * Tabela de processos a partir de linhas "<pid> <ppid> [linha de comando]".
 *
 * @param {string} text
 * @returns {ProcessTable}
 */
export function parseProcessTable(text) {
  const table = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(.*?))?\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), command: m[3] ?? "" });
  }
  return table;
}

/**
 * `pid` e seus ancestrais, do próprio até a raiz da tabela.
 *
 * @param {number} pid
 * @param {ProcessTable} table
 * @returns {number[]}
 */
export function ancestry(pid, table) {
  const chain = [];
  let current = pid;
  while (current !== undefined && current > 0 && !chain.includes(current)) {
    chain.push(current);
    current = table.get(current)?.ppid;
  }
  return chain;
}

/**
 * A linha de comando liga o inspector do Node (`--inspect`, `--inspect-brk`,
 * `--inspect-wait`, com ou sem `=host:porta`)? Só esses processos recebem a
 * checagem por HTTP; os outros nunca têm requisição feita nas portas deles.
 *
 * @param {string} command
 */
export function enablesInspector(command) {
  return /(?:^|\s)--inspect(?:-brk|-wait)?(?:[=\s]|$)/.test(command);
}

/**
 * Host para exibir: endereço não especificado (0.0.0.0, ::, *) ou loopback
 * vira `localhost`; outro IP aparece como é (IPv6 entre colchetes).
 *
 * @param {string} address
 */
export function displayHost(address) {
  const a = address.toLowerCase();
  if (a === "*" || a === "0.0.0.0" || a === "::" || a === "::1" || a === "localhost") {
    return "localhost";
  }
  if (/^127\./.test(a) || /^::ffff:127\./.test(a)) return "localhost";
  return a.includes(":") ? `[${a}]` : a;
}

/**
 * Uma entrada por porta, em ordem crescente; se a porta está em mais de um
 * endereço e algum é local, fica `localhost`.
 *
 * @param {Array<{ address: string, port: number }>} listeners
 * @returns {HostPort[]}
 */
export function hostPorts(listeners) {
  const byPort = new Map();
  for (const { address, port } of listeners) {
    const host = displayHost(address);
    if (!byPort.has(port) || host === "localhost") byPort.set(port, host);
  }
  return [...byPort.entries()].sort(([a], [b]) => a - b).map(([port, host]) => ({ host, port }));
}

/**
 * A porta responde como endpoint do DevTools (`--inspect` do Node)? Pergunta
 * `/json/version` e procura `Protocol-Version`, a assinatura do protocolo.
 *
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function isDevtoolsEndpoint(host, port, timeoutMs = 500) {
  const target = host === "localhost" ? "127.0.0.1" : host.replace(/^\[|\]$/g, "");
  return new Promise((resolve) => {
    const req = http.get({ host: target, port, path: "/json/version", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
        if (body.length > 4096) req.destroy();
      });
      res.on("end", () => {
        try {
          resolve(Boolean(JSON.parse(body)["Protocol-Version"]));
        } catch {
          resolve(false);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

/** @returns {Promise<string>} stdout, ou "" se o comando falhar. */
const runCommand = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: 5000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolve(error && !stdout ? "" : String(stdout)),
    );
  });

const WINDOWS_PROCESS_TABLE = Buffer.from(
  `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine -replace '[\\r\\n]+', ' ')" }`,
  "utf16le",
).toString("base64");

/**
 * Consulta de portas para vários servidores de uma vez. Guarda em cache, para
 * cada pid em LISTEN, a cadeia de ancestrais e se ele liga o inspector (nada
 * disso muda enquanto ele vive), e quais portas são inspector: em regime normal custa só o `netstat`/`lsof`; a tabela de
 * processos só é lida quando aparece um pid em LISTEN ainda desconhecido.
 *
 * @param {{
 *   run?: (file: string, args: string[]) => Promise<string>,
 *   platform?: NodeJS.Platform,
 *   isInspector?: (host: string, port: number) => Promise<boolean>,
 * }} [deps]
 * @returns {(rootPids: number[]) => Promise<Map<number, HostPort[]>>}
 */
export function createPortProbe(deps = {}) {
  const run = deps.run ?? runCommand;
  const platform = deps.platform ?? process.platform;
  const isInspector = deps.isInspector ?? isDevtoolsEndpoint;
  /** pid em LISTEN → ele e seus ancestrais, e se foi iniciado com `--inspect`. */
  /** @type {Map<number, { chain: number[], inspect: boolean }>} */
  const known = new Map();
  /** "pid:porta" → é inspector. */
  const inspectors = new Map();

  const listeners = async () =>
    platform === "win32"
      ? parseNetstat(await run("netstat", ["-ano"]))
      : parseLsof(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]));

  const processTable = async () =>
    parseProcessTable(
      platform === "win32"
        ? await run("powershell.exe", [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            WINDOWS_PROCESS_TABLE,
          ])
        : await run("ps", ["-A", "-o", "pid=,ppid=,args="]),
    );

  return async (rootPids) => {
    const roots = new Set(rootPids.filter((p) => Number.isInteger(p) && p > 0));
    /** @type {Map<number, HostPort[]>} */
    const result = new Map([...roots].map((r) => [r, []]));
    if (roots.size === 0) return result;

    const open = await listeners();
    const alive = new Set(open.map((l) => l.pid));
    for (const pid of known.keys()) if (!alive.has(pid)) known.delete(pid);
    for (const key of inspectors.keys()) if (!alive.has(Number(key.split(":")[0]))) inspectors.delete(key);

    const unknown = [...alive].filter((pid) => !known.has(pid));
    if (unknown.length) {
      const table = await processTable();
      for (const pid of unknown) {
        known.set(pid, {
          chain: ancestry(pid, table),
          inspect: enablesInspector(table.get(pid)?.command ?? ""),
        });
      }
    }

    const mine = new Map();
    for (const l of open) {
      const owner = known.get(l.pid)?.chain.find((pid) => roots.has(pid));
      if (owner === undefined) continue;
      const list = mine.get(owner) ?? [];
      list.push(l);
      mine.set(owner, list);
    }

    for (const [root, list] of mine) {
      const hosts = [];
      for (const hp of hostPorts(list)) {
        const pid = list.find((l) => l.port === hp.port).pid;
        // Só pergunta a quem foi iniciado com --inspect: o app comum não recebe requisição.
        if (known.get(pid)?.inspect) {
          const key = `${pid}:${hp.port}`;
          if (!inspectors.has(key)) inspectors.set(key, await isInspector(hp.host, hp.port));
          if (inspectors.get(key)) continue;
        }
        hosts.push(hp);
      }
      result.set(root, hosts);
    }
    return result;
  };
}
