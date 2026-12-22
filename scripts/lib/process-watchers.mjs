/** @typedef {Map<number, { ppid: number, command: string }>} ProcessTable */
/** @typedef {"active" | "idle" | "none"} WatcherState */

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
 * Mapeia cada PID da tabela que pertence a alguma raiz em `roots` para o
 * respectivo `rootPid`, evitando recalcular `ancestry` várias vezes.
 *
 * @param {Set<number>} roots
 * @param {ProcessTable} table
 * @returns {Map<number, number>}
 */
export function mapProcessOwners(roots, table) {
  /** @type {Map<number, number>} */
  const owners = new Map();
  if (roots.size === 0 || table.size === 0) return owners;
  for (const pid of table.keys()) {
    const owner = ancestry(pid, table).find((p) => roots.has(p));
    if (owner !== undefined) owners.set(pid, owner);
  }
  return owners;
}

const SHELL_EXES = new Set(["cmd", "sh", "bash", "zsh", "dash", "ksh", "powershell", "pwsh"]);

/** Watchers cujo executável já implica supervisão de processo filho. */
const DIRECT_WATCHERS = ["tsnd", "ts-node-dev", "node-dev", "nodemon"];
const DIRECT_WATCHER_SET = new Set(DIRECT_WATCHERS);

/** Todos os binários de watcher conhecidos (inclui `tsx`, que exige subcomando `watch`). */
const ALL_WATCHER_BINS = [...DIRECT_WATCHERS, "tsx"];

const WATCHER_BIN_PATTERN = ALL_WATCHER_BINS.join("|");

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
function tokenizeCommand(command) {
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
  ...ALL_WATCHER_BINS,
  "conhost",
  "esbuild",
]);

const IS_FS_PATH = /^(?:\/|\.\.?[\\/]|~[\\/]|file:\/\/|[A-Za-z]:[\\/])/;
const STARTS_NEW_ARG = /^(?:-|\/|file:\/\/|[A-Za-z]:[\\/])/;
const COMPLETE_SCRIPT_OR_BIN = new RegExp(
  `(?:\\.(?:[cm]?[jt]s|json|node|wasm)|\\/\\.bin\\/(?:${WATCHER_BIN_PATTERN}))$`,
  "i",
);

const DIRECT_WATCHER_BIN_RE = new RegExp(`/\\.bin/(?:${DIRECT_WATCHERS.join("|")})$`);
const TSX_BIN_RE = /\/(?:tsx\/.*cli\.[cm]?js|\.bin\/tsx)$/;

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
  if (DIRECT_WATCHER_SET.has(exe)) return true;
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
    /(?:^|\/)(?:ts-node-dev|node-dev|nodemon)\//.test(norm) ||
    DIRECT_WATCHER_BIN_RE.test(norm)
  ) {
    return true;
  }
  if (TSX_BIN_RE.test(norm)) {
    const dashDash = tokens.indexOf("--", entryIdx + 1);
    const slice = tokens.slice(entryIdx + 1, dashDash === -1 ? undefined : dashDash);
    return slice.includes("watch");
  }
  return false;
}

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
 * @param {Map<number, number>} [precomputedOwners]
 * @returns {Map<number, WatcherState>}
 */
export function watcherStates(rootPids, table, precomputedOwners) {
  const roots = new Set([...rootPids].filter((p) => Number.isInteger(p) && p > 0));
  /** @type {Map<number, WatcherState>} */
  const out = new Map([...roots].map((r) => [r, "none"]));
  if (roots.size === 0 || table.size === 0) return out;

  const owners = precomputedOwners ?? mapProcessOwners(roots, table);
  /** @type {Map<number, Set<number>>} */
  const membersByRoot = new Map([...roots].map((r) => [r, new Set()]));
  /** @type {Map<number, number[]>} */
  const childrenOf = new Map();

  for (const [pid, owner] of owners) {
    membersByRoot.get(owner)?.add(pid);
    if (pid !== owner) {
      const ppid = table.get(pid)?.ppid;
      if (ppid !== undefined) {
        const list = childrenOf.get(ppid) ?? [];
        list.push(pid);
        childrenOf.set(ppid, list);
      }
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
