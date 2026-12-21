import { execFile } from "node:child_process";

/**
 * Janela máxima em que um servidor recém-iniciado sem porta aberta ainda
 * aparece como "subindo…" no `ls`; depois disso passa a contar como "rodando"
 * (ex.: workers/consumers que não abrem porta TCP).
 */
export const BOOT_WINDOW_MS = 3 * 60_000;

/** @typedef {{ pid: number, address: string, port: number }} Listener */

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

/**
 * Extrai a porta numérica de um valor `[host:]porta` (inclusive IPv6 `[::1]:9229`).
 *
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parseHostOrPortValue(raw) {
  if (!raw) return null;
  const m = /^(?:(?:\[[^\]]+\]|[^:]+):)?(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
}

/**
 * Porta do debugger `--inspect` configurada na linha de comando do processo
 * (`9229` por padrão quando `--inspect`/`--inspect-brk`/`--inspect-wait` está
 * ativo sem porta explícita), ou `null` quando o inspector não foi ligado.
 * Não faz nenhuma requisição de rede nas portas da aplicação.
 *
 * @param {string} command
 * @returns {number | null}
 */
export function inspectorPort(command) {
  const tokens = tokenizeCommand(command);
  let enabled = false;
  let port = 9229;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === "--") break;
    const inspectMatch = /^--inspect(?:-brk|-wait)?(?:=(.+))?$/.exec(tok);
    if (inspectMatch) {
      enabled = true;
      if (inspectMatch[1] !== undefined) {
        const parsed = parseHostOrPortValue(inspectMatch[1]);
        if (parsed !== null) port = parsed;
      }
      continue;
    }
    const portMatch = /^--inspect-port(?:=(.+))?$/.exec(tok);
    if (portMatch) {
      const value = portMatch[1] ?? tokens[i + 1];
      if (portMatch[1] === undefined) i += 1;
      const parsed = parseHostOrPortValue(value);
      if (parsed !== null) port = parsed;
    }
  }

  return enabled && port > 0 ? port : null;
}

/** @param {string} token */
function exeName(token) {
  const base = token.split(/[\\/]/).pop() ?? "";
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

const KNOWN_EXES = new Set([
  ...SHELL_EXES,
  "env",
  "node",
  "nodejs",
  "tsnd",
  "ts-node-dev",
  "node-dev",
  "nodemon",
  "tsx",
  "conhost",
  "esbuild",
]);

const IS_FS_PATH = /^(?:\/|\.\.?[\\/]|~[\\/]|file:\/\/|[A-Za-z]:[\\/])/;
const STARTS_NEW_ARG = /^(?:-|\/|file:\/\/|[A-Za-z]:[\\/])/;
const COMPLETE_SCRIPT_OR_BIN =
  /(?:\.(?:[cm]?[jt]s|json|node|wasm)|\/\.bin\/(?:tsnd|ts-node-dev|node-dev|nodemon|tsx))$/i;

/**
 * Recompõe o executável inicial quando `ps` no Unix removeu as aspas de um
 * caminho com espaços (ex.: `/Users/dev/my projects/bin/node`).
 *
 * @param {string[]} tokens
 * @param {number} start
 * @returns {{ exe: string, nextIdx: number }}
 */
function consumeExecutable(tokens, start) {
  let current = tokens[start];
  let end = start;
  if (
    (current.includes("/") || current.includes("\\")) &&
    !KNOWN_EXES.has(exeName(current))
  ) {
    for (let k = start + 1; k < tokens.length; k += 1) {
      if (STARTS_NEW_ARG.test(tokens[k])) break;
      const candidate = `${current} ${tokens[k]}`;
      current = candidate;
      if (KNOWN_EXES.has(exeName(candidate))) {
        end = k;
        break;
      }
    }
    if (end === start) current = tokens[start];
  }
  return { exe: exeName(current), nextIdx: end + 1 };
}

/**
 * Recompõe um argumento de caminho de script/módulo não entre aspas dividido
 * por espaços na saída do `ps` (Unix).
 *
 * @param {string[]} tokens
 * @param {number} start
 * @returns {{ value: string, endIdx: number }}
 */
function consumePathToken(tokens, start) {
  let current = tokens[start] ?? "";
  let end = start;
  if (IS_FS_PATH.test(current) && !COMPLETE_SCRIPT_OR_BIN.test(current)) {
    for (let k = start + 1; k < tokens.length; k += 1) {
      if (STARTS_NEW_ARG.test(tokens[k])) break;
      const candidate = `${current} ${tokens[k]}`;
      current = candidate;
      if (COMPLETE_SCRIPT_OR_BIN.test(candidate)) {
        end = k;
        break;
      }
    }
    if (end === start) current = tokens[start] ?? "";
  }
  return { value: current, endIdx: end };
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
  const { exe, nextIdx } = consumeExecutable(tokens, 0);
  if (exe === "conhost") return true;
  if (exe === "esbuild" && tokens.slice(nextIdx).some((t) => t.startsWith("--service"))) {
    return true;
  }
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
  let first = consumeExecutable(tokens, i);
  if (first.exe === "env") {
    i = first.nextIdx;
    while (
      i < tokens.length &&
      (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))
    ) {
      i += 1;
    }
    if (i >= tokens.length) return false;
    first = consumeExecutable(tokens, i);
  }

  const { exe, nextIdx } = first;
  if (SHELL_EXES.has(exe)) return false;
  if (exe === "tsnd" || exe === "ts-node-dev" || exe === "node-dev" || exe === "nodemon") {
    return true;
  }
  if (exe === "tsx") {
    const dashDash = tokens.indexOf("--", nextIdx);
    const slice = tokens.slice(nextIdx, dashDash === -1 ? undefined : dashDash);
    return slice.includes("watch");
  }
  if (exe !== "node" && exe !== "nodejs") return false;

  let entry = "";
  let entryIdx = -1;
  for (let j = nextIdx; j < tokens.length; j += 1) {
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
      if (j + 1 < tokens.length) {
        j = consumePathToken(tokens, j + 1).endIdx;
      }
      continue;
    }
    if (tok === "--") {
      if (j + 1 < tokens.length) {
        const parsed = consumePathToken(tokens, j + 1);
        entry = parsed.value;
        entryIdx = parsed.endIdx;
      }
      break;
    }
    if (tok.startsWith("-")) continue;
    const parsed = consumePathToken(tokens, j);
    entry = parsed.value;
    entryIdx = parsed.endIdx;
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
 *   listening: boolean,
 *   watcher: WatcherState,
 * }} ServerProbeEntry
 */

/**
 * Consulta sob demanda (acionada pelo `ls`) do estado real dos servidores no SO:
 * lê em paralelo os sockets TCP em LISTEN e a tabela de processos para saber se
 * cada `rootPid` já abriu alguma porta de aplicação (ignorando a porta do
 * `--inspect` extraída da linha de comando, sem requisições HTTP) e se há um
 * watcher aguardando alterações com o processo filho morto (`watcher: "idle"`).
 *
 * @param {{
 *   run?: (file: string, args: string[]) => Promise<string>,
 *   platform?: NodeJS.Platform,
 * }} [deps]
 * @returns {(rootPids: number[]) => Promise<Map<number, ServerProbeEntry>>}
 */
export function createPortProbe(deps = {}) {
  const run = deps.run ?? runCommand;
  const platform = deps.platform ?? process.platform;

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
    /** @type {Map<number, ServerProbeEntry>} */
    const result = new Map([...roots].map((r) => [r, { listening: false, watcher: "none" }]));
    if (roots.size === 0) return result;

    const [open, table] = await Promise.all([listeners(), processTable()]);
    for (const [root, state] of watcherStates(roots, table)) {
      const entry = result.get(root);
      if (entry) entry.watcher = state;
    }

    for (const l of open) {
      const owner = ancestry(l.pid, table).find((pid) => roots.has(pid));
      if (owner === undefined) continue;
      const debugPort = inspectorPort(table.get(l.pid)?.command ?? "");
      if (debugPort !== null && l.port === debugPort) continue;
      result.get(owner).listening = true;
    }

    return result;
  };
}
