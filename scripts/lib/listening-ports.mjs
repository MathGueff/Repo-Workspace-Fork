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

const SHELL_EXES = new Set(["cmd", "sh", "bash", "zsh", "dash", "ksh", "powershell", "pwsh"]);

/** Flags da CLI do Node que consomem o próximo argumento antes do script de entrada. */
const NODE_FLAGS_WITH_ARG = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--inspect-port",
  "--title",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--heapsnapshot-signal",
]);

const NODE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

/**
 * Divide uma linha de comando em tokens preservando trechos entre aspas (sem
 * tratar `\` como escape, para não quebrar caminhos do Windows).
 *
 * @param {string} command
 * @returns {string[]}
 */
export function tokenizeCommand(command) {
  const matches = String(command).match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) return [];
  return matches.map((token) => token.replace(/["']/g, ""));
}

/** @param {string} token */
function exeName(token) {
  const base = token.split(/[\\/]/).pop() ?? "";
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

/**
 * Processo auxiliar do SO/ferramenta que não conta como instância viva da
 * aplicação supervisionada (ex.: `conhost.exe` no Windows ou daemon `--service`
 * do esbuild).
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isAuxiliaryCommand(command) {
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) return false;
  const exe = exeName(tokens[0]);
  if (exe === "conhost") return true;
  if (exe === "esbuild" && tokens.slice(1).some((t) => t.startsWith("--service"))) return true;
  return false;
}

/**
 * Reconhece processos de watcher que sobem a aplicação como processo filho e
 * permanecem vivos aguardando alterações quando o filho morre (`ts-node-dev`,
 * `node-dev`, `nodemon`, `tsx watch`, `node --watch`). Exclui shells,
 * gerenciadores de pacote, wrappers do filho (`wrap.js`) e watchers in-process
 * (`vite`, `tsc --watch`, `jest --watch`).
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isWatcherCommand(command) {
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) return false;

  let i = 0;
  if (exeName(tokens[i]) === "env") {
    i += 1;
    while (
      i < tokens.length &&
      (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))
    ) {
      i += 1;
    }
  }
  if (i >= tokens.length) return false;

  const exe = exeName(tokens[i]);
  if (SHELL_EXES.has(exe)) return false;
  if (exe === "tsnd" || exe === "ts-node-dev" || exe === "node-dev" || exe === "nodemon") {
    return true;
  }
  if (exe === "tsx") {
    const dashDash = tokens.indexOf("--", i + 1);
    const slice = tokens.slice(i + 1, dashDash === -1 ? undefined : dashDash);
    return slice.includes("watch");
  }
  if (exe !== "node" && exe !== "nodejs") return false;

  let entry = "";
  let entryIdx = -1;
  for (let j = i + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (
      tok === "--watch" ||
      tok === "--watch-path" ||
      tok.startsWith("--watch=") ||
      tok.startsWith("--watch-path=")
    ) {
      return true;
    }
    if (NODE_EVAL_FLAGS.has(tok)) return false;
    if (NODE_FLAGS_WITH_ARG.has(tok)) {
      j += 1;
      continue;
    }
    if (tok === "--") {
      entry = tokens[j + 1] ?? "";
      entryIdx = j + 1;
      break;
    }
    if (tok.startsWith("-")) continue;
    entry = tok;
    entryIdx = j;
    break;
  }
  if (!entry) return false;

  const norm = entry.replace(/\\/g, "/").toLowerCase();
  if (/(?:^|\/)(?:yarn|npm|pnpm|corepack)(?:\/|-[a-z]+|\.[cm]?js$|$)/.test(norm)) return false;
  if (/(?:^|\/)(?:ts-node-dev|node-dev)\/lib\/wrap\.js$/.test(norm)) return false;
  if (
    /(?:^|\/)(?:ts-node-dev|node-dev)\//.test(norm) ||
    /\/\.bin\/(?:tsnd|ts-node-dev|node-dev)$/.test(norm)
  ) {
    return true;
  }
  if (/(?:^|\/)nodemon\//.test(norm) || /\/\.bin\/nodemon$/.test(norm)) return true;
  if (/(?:^|\/)tsx\/.*cli\.[cm]?js$/.test(norm) || /\/\.bin\/tsx$/.test(norm)) {
    const dashDash = tokens.indexOf("--", entryIdx + 1);
    const slice = tokens.slice(entryIdx + 1, dashDash === -1 ? undefined : dashDash);
    return slice.includes("watch");
  }
  return false;
}

/** @typedef {"active" | "idle" | "none"} WatcherState */

/**
 * Para cada `rootPid`, verifica na tabela de processos se há um watcher
 * (`tsnd`, `nodemon`, `tsx watch`, `node --watch`) na árvore dele e se esse
 * watcher ainda tem processo filho da aplicação rodando (`"active"`) ou se o
 * filho já morreu e o watcher está só aguardando arquivo (`"idle"`). Se o
 * servidor não usa watcher com processo filho (ex.: `vite`, `node app.js`),
 * devolve `"none"`.
 *
 * @param {Iterable<number>} rootPids
 * @param {ProcessTable} table
 * @returns {Map<number, WatcherState>}
 */
export function watcherStates(rootPids, table) {
  const roots = new Set([...rootPids].filter((p) => Number.isInteger(p) && p > 0));
  /** @type {Map<number, WatcherState>} */
  const out = new Map([...roots].map((r) => [r, "none"]));
  if (roots.size === 0 || table.size === 0) return out;

  /** @type {Map<number, Set<number>>} */
  const membersByRoot = new Map([...roots].map((r) => [r, new Set()]));
  /** @type {Map<number, number[]>} */
  const childrenOf = new Map();

  for (const [pid, info] of table) {
    const owner = ancestry(pid, table).find((p) => roots.has(p));
    if (owner === undefined) continue;
    membersByRoot.get(owner).add(pid);
    if (pid !== owner) {
      const list = childrenOf.get(info.ppid) ?? [];
      list.push(pid);
      childrenOf.set(info.ppid, list);
    }
  }

  const descendantsOf = (startPid) => {
    const desc = [];
    const queue = [...(childrenOf.get(startPid) ?? [])];
    const seen = new Set([startPid]);
    while (queue.length) {
      const pid = queue.shift();
      if (seen.has(pid)) continue;
      seen.add(pid);
      desc.push(pid);
      const kids = childrenOf.get(pid);
      if (kids) queue.push(...kids);
    }
    return desc;
  };

  for (const [root, members] of membersByRoot) {
    const watchers = [...members].filter((pid) =>
      isWatcherCommand(table.get(pid)?.command ?? ""),
    );
    if (watchers.length === 0) continue;
    const watcherSet = new Set(watchers);
    // Se um watcher envolver outro, avalia o mais interno (o que supervisiona o app).
    const leafWatchers = watchers.filter(
      (w) => !descendantsOf(w).some((d) => watcherSet.has(d)),
    );
    const hasActiveChild = leafWatchers.some((w) =>
      descendantsOf(w).some((d) => !isAuxiliaryCommand(table.get(d)?.command ?? "")),
    );
    out.set(root, hasActiveChild ? "active" : "idle");
  }

  return out;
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
 * @typedef {{
 *   ports: HostPort[],
 *   watcher?: WatcherState,
 * }} ServerProbeEntry
 */

/**
 * Consulta de portas para vários servidores de uma vez. Guarda em cache, para
 * cada pid em LISTEN, a cadeia de ancestrais e se ele liga o inspector (nada
 * disso muda enquanto ele vive), e quais portas são inspector: em regime normal custa só o `netstat`/`lsof`; a tabela de
 * processos só é lida quando aparece um pid em LISTEN ainda desconhecido (ou
 * quando `scan(pids, { inspectTree: true })` precisa checar se um watcher sem
 * porta aberta ainda tem processo filho da aplicação rodando).
 *
 * @param {{
 *   run?: (file: string, args: string[]) => Promise<string>,
 *   platform?: NodeJS.Platform,
 *   isInspector?: (host: string, port: number) => Promise<boolean>,
 * }} [deps]
 * @returns {((rootPids: number[]) => Promise<Map<number, HostPort[]>>) & {
 *   scan: (rootPids: number[], opts?: { inspectTree?: boolean }) => Promise<Map<number, ServerProbeEntry>>,
 * }}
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

  /**
   * @param {number[]} rootPids
   * @param {{ inspectTree?: boolean }} [opts]
   * @returns {Promise<Map<number, ServerProbeEntry>>}
   */
  const scan = async (rootPids, { inspectTree = false } = {}) => {
    const roots = new Set(rootPids.filter((p) => Number.isInteger(p) && p > 0));
    /** @type {Map<number, ServerProbeEntry>} */
    const result = new Map([...roots].map((r) => [r, { ports: [] }]));
    if (roots.size === 0) return result;

    const open = await listeners();
    const alive = new Set(open.map((l) => l.pid));
    for (const pid of known.keys()) if (!alive.has(pid)) known.delete(pid);
    for (const key of inspectors.keys()) if (!alive.has(Number(key.split(":")[0]))) inspectors.delete(key);

    /** @type {ProcessTable | null} */
    let table = null;
    const unknown = [...alive].filter((pid) => !known.has(pid));
    if (unknown.length) {
      table = await processTable();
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
      result.get(root).ports = hosts;
    }

    if (inspectTree && !table && [...result.values()].some((e) => e.ports.length === 0)) {
      table = await processTable();
    }
    if (table) {
      for (const [root, state] of watcherStates(roots, table)) {
        const entry = result.get(root);
        if (entry) entry.watcher = state;
      }
    }
    return result;
  };

  const probe = async (rootPids) => {
    const detailed = await scan(rootPids);
    return new Map([...detailed].map(([root, entry]) => [root, entry.ports]));
  };
  probe.scan = scan;
  return probe;
}
