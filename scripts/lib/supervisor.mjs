import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { buildParallelCommands } from "./run.mjs";
import { ROOT } from "./root.mjs";
import {
  ensureDenoAvailable,
  reposNeedingYarnInstall,
  resolveDevCommand,
} from "./dev.mjs";
import { discoverPackageRepos, discoverWorkspaceRepos } from "./config.mjs";
import { HELP_TEXT, openHelpWindow } from "./dev-help.mjs";
import { terminalMultiselect } from "./menu.mjs";
import { BOOT_WINDOW_MS, createPortProbe } from "./listening-ports.mjs";
import {
  collectRepoInfoAsync,
  currentBranch,
  formatStatusLines,
  markDependenciesInstalled,
} from "./dev-status.mjs";
import {
  checkoutRepos,
  createBranchRepos,
  discoverGitRepos,
  pullRepos,
  runGit,
  syncRepos,
} from "./git.mjs";

/**
 * Supervisor do `yarn dev`: sobe cada repo como processo próprio, com saída
 * prefixada no mesmo terminal, e aceita comandos digitados enquanto roda
 * (`start`, `stop`, `restart`, `ls`, `add`, `remove`, `focus`, `filter`, `quit`) para
 * mexer em um servidor sem derrubar os outros. Também roda os comandos de repo
 * do hub (`install`, `pull`, `switch`, `sync`, `create-branch`) sem sair dele, nos repos
 * do dev ou em qualquer outro do workspace. Ctrl+C para todos e resolve com
 * `{ interrupted: true }`; `quit` (`q`) encerra direto com `{ interrupted: false }`.
 */

const ANSI_COLORS = [34, 32, 33, 35, 36, 31, 37, 90];
/** Linhas guardadas enquanto o menu de repos está aberto. */
const HELD_LINES = 500;
/** Folga inicial antes de considerar um watcher sem filho como erro no `ls`. */
const WATCHER_BOOT_GRACE_MS = 2000;

const COMMAND_ALIASES = {
  start: "start",
  up: "start",
  stop: "stop",
  kill: "stop",
  restart: "restart",
  rs: "restart",
  r: "restart",
  ls: "status",
  ps: "status",
  status: "status",
  add: "add",
  a: "add",
  remove: "remove",
  rm: "remove",
  focus: "focus",
  f: "focus",
  filter: "filter",
  fl: "filter",
  grep: "filter",
  clear: "clear",
  cl: "clear",
  quit: "quit",
  q: "quit",
  ".": "quit",
  exit: "quit",
  h: "help",
  "?": "help",
  help: "help",
  install: "install",
  i: "install",
  pull: "pull",
  pl: "pull",
  switch: "switch",
  checkout: "switch",
  co: "switch",
  sync: "sync",
  sy: "sync",
  "create-branch": "create-branch",
  cb: "create-branch",
};

const ACTIONS_WITH_TARGETS = new Set(["restart", "stop", "start"]);

/** Operações que não podem rodar duas ao mesmo tempo. */
const REPO_OPS = new Set(["install", "pull", "switch", "sync", "create-branch"]);

/** Quantos argumentos vêm antes dos repos (ex.: branch, nova + origem). */
const LEADING_ARGS = {
  switch: ["<branch>"],
  sync: ["<branch>"],
  "create-branch": ["<nova>", "<origem>"],
};

/** Operações de repo que exigem repo explícito (as outras usam os do dev). */
const NEEDS_TARGETS = new Set(["install", "switch", "sync", "create-branch"]);

/**
 * Título do menu de repos de cada operação.
 * @param {string} action
 * @param {string[]} params branch
 */
function repoOpMessage(action, params) {
  switch (action) {
    case "install":
      return "Repos para instalar dependências";
    case "switch":
      return `Repos para trocar para ${params[0]}`;
    case "sync":
      return `Repos para sincronizar com ${params[0]}`;
    case "create-branch":
      return `Repos para criar ${params[0]} a partir de ${params[1]}`;
    default:
      return `Repos para ${action}`;
  }
}

/** Título do menu de start/stop/restart. */
const SERVER_ACTION_MESSAGES = {
  start: "Servidores para subir",
  stop: "Servidores para parar",
  restart: "Servidores para reiniciar",
};

/** Arquivos que, se mudarem num pull/checkout, pedem `install` ou reinício (Deno). */
export const DEPENDENCY_FILES = [
  "package.json",
  "yarn.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "deno.json",
  "deno.lock",
];

export { HELP_TEXT, formatHelp } from "./dev-help.mjs";

/**
 * @param {string} line
 * @returns {{ action: string, targets: string[], raw?: string }}
 *   action: restart | stop | start | status | help | quit | empty | unknown
 */
export function parseControlCommand(line) {
  const tokens = String(line).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { action: "empty", targets: [] };
  const [head, ...targets] = tokens;
  const action = COMMAND_ALIASES[head.toLowerCase()];
  if (!action) return { action: "unknown", targets, raw: head };
  return { action, targets };
}

/**
 * Resolve alvos digitados (nome, prefixo único, número 1-based, `all`/`*`).
 *
 * @param {string[]} targets
 * @param {string[]} names
 * @returns {{ matched: string[], errors: string[] }}
 */
export function resolveTargets(targets, names) {
  const matched = [];
  const errors = [];
  const add = (name) => {
    if (!matched.includes(name)) matched.push(name);
  };

  for (const target of targets) {
    const t = target.toLowerCase();
    if (t === "all" || t === "*") {
      names.forEach(add);
      continue;
    }
    if (/^\d+$/.test(t)) {
      const name = names[Number(t) - 1];
      if (name) add(name);
      else errors.push(`Número fora da lista: ${target}`);
      continue;
    }
    const exact = names.find((n) => n.toLowerCase() === t);
    if (exact) {
      add(exact);
      continue;
    }
    const byPrefix = names.filter((n) => n.toLowerCase().startsWith(t));
    if (byPrefix.length === 1) add(byPrefix[0]);
    else if (byPrefix.length > 1) {
      errors.push(`"${target}" é ambíguo: ${byPrefix.join(", ")}`);
    } else {
      errors.push(`Repo desconhecido: ${target}`);
    }
  }

  return { matched, errors };
}

/**
 * Cria a função `completer` do `readline` para autocompletar comandos e repos com Tab.
 *
 * @param {{
 *   names: () => string[],
 *   addable: () => string[],
 *   poolFor: (action: string) => string[],
 * }} deps
 * @returns {(line: string) => [string[], string]}
 */
export function createCompleter({ names, addable, poolFor }) {
  return (line) => {
    const trimmed = String(line).trimStart();
    if (trimmed === "") return [Object.keys(COMMAND_ALIASES), ""];
    const tokens = trimmed.split(/\s+/);
    const last = tokens[tokens.length - 1] ?? "";
    if (tokens.length <= 1) {
      const commands = Object.keys(COMMAND_ALIASES);
      const hits = commands.filter((c) => c.startsWith(last));
      return [hits.length ? hits : commands, last];
    }
    const action = COMMAND_ALIASES[tokens[0].toLowerCase()];
    if (!action) return [[], last];
    if (action === "filter") {
      const options = ["off", "clear", "all"];
      const hits = options.filter((c) => c.startsWith(last));
      return [hits.length ? hits : options, last];
    }
    const leadingCount = (LEADING_ARGS[action] ?? []).length;
    if (tokens.length <= 1 + leadingCount) return [[], last];

    const currentNames = names();
    const pool =
      action === "add"
        ? addable()
        : REPO_OPS.has(action)
          ? [...new Set([...currentNames, ...poolFor(action), "all"])]
          : [...currentNames, "all"];
    const hits = pool.filter((c) => c.startsWith(last));
    return [hits.length ? hits : pool, last];
  };
}

/**
 * Estilo de cada tipo de aviso do supervisor: ícone + cor ANSI do texto.
 * `crash` pinta a linha inteira de vermelho.
 */
export const NOTICE_STYLES = {
  info: { icon: "•", color: "36" },
  action: { icon: "▶", color: "36" },
  ok: { icon: "✔", color: "32" },
  warn: { icon: "⚠", color: "33" },
  error: { icon: "✖", color: "31" },
  stopped: { icon: "■", color: "90" },
  crash: { icon: "✖", color: "1;97;41" },
};

/** Quantas linhas de um servidor oculto ficam guardadas para o refoco. */
export const HIDDEN_BUFFER_LINES = 100;

/** Selo dos avisos: preto sobre ciano, para não confundir com `[repo]`. */
const BADGE_STYLE = "1;30;46";

/**
 * @param {Date} date
 * @returns {string} HH:MM:SS
 */
export function formatClock(date) {
  return date.toTimeString().slice(0, 8);
}

/**
 * Linha de aviso do supervisor: selo `DEV`, horário, ícone e texto.
 * Sem cor vira `[DEV] 10:11:09 ▶ texto`.
 *
 * @param {keyof typeof NOTICE_STYLES} kind
 * @param {string} text
 * @param {{ color?: boolean, now?: Date }} [opts]
 * @returns {string}
 */
export function formatNotice(kind, text, { color = true, now = new Date() } = {}) {
  const style = NOTICE_STYLES[kind] ?? NOTICE_STYLES.info;
  const time = formatClock(now);
  if (!color) return `[DEV] ${time} ${style.icon} ${text}`;
  if (kind === "crash") {
    // Fundo na linha toda: sem resets no meio, senão o fundo some.
    return `\x1b[${style.color}m DEV  ${time} ${style.icon} ${text} \x1b[0m`;
  }
  return (
    `\x1b[${BADGE_STYLE}m DEV \x1b[0m ` +
    `\x1b[90m${time}\x1b[0m ` +
    `\x1b[${style.color}m${style.icon} ${text}\x1b[0m`
  );
}

/**
 * Régua que abre (com título) ou fecha (sem título) um bloco de resposta.
 *
 * @param {string} title
 * @param {number} width
 * @param {boolean} [color]
 * @returns {string}
 */
export function formatRuler(title, width, color = true) {
  const head = title ? `── ${title} ` : "";
  const line = head + "─".repeat(Math.max(3, width - head.length));
  return color ? `\x1b[90m${line}\x1b[0m` : line;
}

/** CSI que mexe em cursor/tela (tudo menos SGR `m`, que é cor). */
const CURSOR_CSI = /\x1b\[[0-9;?]*[A-Za-ln-z@`]/g;
/** Códigos SGR ANSI de cor/estilo. */
const ANSI_SGR = /\x1b\[[0-9;]*m/g;
/** OSC (ex.: título da janela), terminado por BEL ou ESC \\. */
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Remove códigos ANSI de cor/estilo e sequências de cursor/OSC.
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  return String(text).replace(OSC, "").replace(CURSOR_CSI, "").replace(ANSI_SGR, "");
}

/**
 * Interpreta o argumento do comando `filter`.
 * Aceita texto simples (case-insensitive), regex (`/padrão/` ou `/padrão/flags`)
 * ou palavras para desativar (`off`, `clear`, `all`, `*`).
 *
 * @param {string} rawPattern
 * @returns {{ filter: { label: string, test: (line: string) => boolean } | null } | { error: string }}
 */
export function parseLogFilter(rawPattern) {
  const text = String(rawPattern ?? "").trim();
  if (text === "" || ["off", "clear", "all", "*"].includes(text.toLowerCase())) {
    return { filter: null };
  }
  const regexMatch = /^\/(.+)\/([a-z]*)$/.exec(text);
  if (regexMatch) {
    const [, pattern, rawFlags] = regexMatch;
    const flags = (rawFlags || "i").replace(/[gy]/g, "");
    try {
      const regex = new RegExp(pattern, flags);
      return {
        filter: {
          label: text,
          test: (line) => regex.test(stripAnsi(line)),
        },
      };
    } catch (e) {
      return {
        error: `Regex inválida (${text}): ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
  const needle = text.toLowerCase();
  return {
    filter: {
      label: text,
      test: (line) => stripAnsi(line).toLowerCase().includes(needle),
    },
  };
}

/**
 * Deixa a linha segura para ganhar prefixo: remove códigos que movem o cursor
 * ou limpam a linha (o yarn abre cada linha com `ESC[2K ESC[1G`, que apagaria
 * o `[repo]`) e, com `\r` no meio (barra de progresso), fica com o último
 * trecho não vazio, que é o que o terminal mostraria. Cores são mantidas.
 *
 * @param {string} line
 * @returns {string}
 */
export function sanitizeLine(line) {
  const cleaned = line.replace(OSC, "").replace(CURSOR_CSI, "");
  if (!cleaned.includes("\r")) return cleaned;
  const segments = cleaned.split("\r").filter((seg) => seg.length > 0);
  return segments[segments.length - 1] ?? "";
}

/**
 * Junta chunks em linhas completas (tolerante a CRLF).
 *
 * @param {(line: string) => void} onLine
 * @returns {{ push: (chunk: Buffer | string) => void, flush: () => void }}
 */
export function createLineSplitter(onLine) {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk.toString();
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";
      for (const part of parts) onLine(sanitizeLine(part.replace(/\r$/, "")));
    },
    flush() {
      if (pending.length > 0) onLine(sanitizeLine(pending.replace(/\r$/, "")));
      pending = "";
    },
  };
}

/**
 * Mata o processo e toda a árvore dele (cmd → yarn → node no Windows).
 *
 * @param {number} pid
 * @param {{ force?: boolean, sync?: boolean }} [opts]
 */
export function killProcessTree(pid, { force = false, sync = false } = {}) {
  if (!pid) return;
  if (process.platform === "win32") {
    const args = ["/pid", String(pid), "/T", "/F"];
    const options = { stdio: "ignore", windowsHide: true };
    if (sync) spawnSync("taskkill", args, options);
    else spawn("taskkill", args, options).on("error", () => {});
    return;
  }
  const signal = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* já morreu */
    }
  }
}

/**
 * @param {Array<{ name: string, command: string, cwd: string, env: NodeJS.ProcessEnv }>} descriptors
 * @param {{
 *   input?: NodeJS.ReadableStream & { isTTY?: boolean },
 *   output?: NodeJS.WritableStream & { isTTY?: boolean },
 *   terminal?: boolean,
 *   exitWhenAllStopped?: boolean,
 *   color?: boolean,
 *   handleProcessSignals?: boolean,
 *   killTimeoutMs?: number,
 *   now?: () => Date,
 *   openHelp?: (() => Promise<boolean>) | null,
 *   repoInfo?: (cwd: string) => import("./dev-status.mjs").RepoInfo | null | Promise<import("./dev-status.mjs").RepoInfo | null>,
 *   branchOf?: (cwd: string) => string | null,
 *   ops?: RepoOps,
 *   catalog?: DevCatalog,
 *   pickRepos?: ((
 *     candidates: string[],
 *     message: string,
 *     opts?: { preselected?: Set<string>, min?: number, signal?: AbortSignal },
 *   ) => Promise<string[] | null>) | null,
 * }} [opts]
 * @returns {Promise<{ interrupted: boolean, repos: string[] }>}
 *   `repos`: os repos supervisionados ao fim, incluindo os do `add`.
 */
export function superviseCommands(descriptors, opts = {}) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const terminal = opts.terminal ?? Boolean(input.isTTY && output.isTTY);
  const exitWhenAllStopped = opts.exitWhenAllStopped ?? !input.isTTY;
  const color = opts.color ?? Boolean(output.isTTY);
  const handleProcessSignals = opts.handleProcessSignals ?? true;
  const killTimeoutMs = opts.killTimeoutMs ?? 5000;
  const ops = opts.ops ?? null;
  const catalog = opts.catalog ?? null;
  const now = opts.now ?? (() => new Date());
  /** Abre a ajuda fora do terminal; `null` = sempre inline. */
  const openHelp =
    opts.openHelp !== undefined
      ? opts.openHelp
      : terminal && process.platform === "win32"
        ? () => openHelpWindow()
        : null;
  /** Menu de repos (multiselect); `null` = sem menu, o comando pede os nomes. */
  const pickRepos =
    opts.pickRepos !== undefined
      ? opts.pickRepos
      : terminal
        ? (candidates, message, pickOpts = {}) =>
            terminalMultiselect({ input, output, candidates, message, color, ...pickOpts })
        : null;
  const repoInfo = opts.repoInfo ?? collectRepoInfoAsync;
  const branchOf = opts.branchOf ?? currentBranch;
  /** Estado de portas/watchers no SO consultado sob demanda pelo `ls`. */
  const probeServers = opts.probeServers ?? createPortProbe();
  const bootWindowMs = opts.bootWindowMs ?? BOOT_WINDOW_MS;
  const watcherGraceMs = opts.watcherGraceMs ?? WATCHER_BOOT_GRACE_MS;

  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);

  /** @type {string[]} */
  const names = [];
  /** @type {any[]} */
  const procs = [];
  const byName = new Map();
  const nameWidth = () => Math.max(0, ...names.map((n) => n.length));

  const addProc = (d) => {
    const i = procs.length;
    const proc = {
      ...d,
      env:
        color && d.env.FORCE_COLOR === undefined
          ? { ...d.env, FORCE_COLOR: "1" }
          : d.env,
      prefix: paint(ANSI_COLORS[i % ANSI_COLORS.length], `[${d.name}]`),
      /** @type {import("node:child_process").ChildProcess | null} */
      child: null,
      status: "stopped",
      lastExit: /** @type {string | null} */ (null),
      lastExitAt: /** @type {number | null} */ (null),
      crashed: false,
      startedAt: /** @type {number | null} */ (null),
      starts: 0,
      branchAtStart: /** @type {string | null} */ (null),
      /** O que roda no repo agora (ex.: "instalando", "pull"). */
      activity: /** @type {string | null} */ (null),
      /** Tinha porta de aplicação aberta na última consulta do `ls`. */
      listening: false,
      /** Já teve porta de aplicação aberta desde o último start. */
      hadPort: false,
      /** Watcher vivo sem processo filho da aplicação (SO). */
      watcherIdle: false,
      /** Já viu o processo filho do watcher vivo desde o último start. */
      hadWatcherChild: false,
      restartAfterStop: false,
      stopRequested: false,
      busy: false,
      removed: false,
      /** Linhas recebidas enquanto o repo estava fora do foco. */
      hidden: /** @type {Array<{ text: string, raw: string }>} */ ([]),
      hiddenDropped: 0,
      /** @type {Array<() => void>} */
      waiters: [],
    };
    procs.push(proc);
    names.push(proc.name);
    byName.set(proc.name, proc);
    return proc;
  };
  descriptors.forEach(addProc);

  /** Repos do catálogo que ainda não estão no dev. */
  const addable = () =>
    catalog ? catalog.available().filter((n) => !byName.has(n)) : [];

  return new Promise((resolve) => {
    let finished = false;
    let shuttingDown = false;
    let shutdownInterrupted = false;
    /** @type {string | null} */
    let opRunning = null;
    /** Repos em foco; `null` = mostra todos. @type {Set<string> | null} */
    let focused = null;
    /** Filtro textual/regex para novos logs de servidor; `null` = sem filtro. @type {{ label: string, test: (line: string) => boolean } | null} */
    let logFilter = null;
    /** @type {Map<import("node:child_process").ChildProcess, Promise<number>>} */
    const tasks = new Map();
    /** @type {readline.Interface | null} */
    let rl = null;

    /** Menu de seleção aberto: a saída espera para não riscar o menu. */
    let menuOpen = false;
    /** @type {AbortController | null} */
    let menuAbort = null;
    /** @type {string[]} */
    const held = [];
    let heldDropped = 0;

    const print = (text) => {
      if (menuOpen) {
        held.push(text);
        if (held.length > HELD_LINES) {
          held.shift();
          heldDropped += 1;
        }
        return;
      }
      if (rl && terminal) {
        readline.clearLine(output, 0);
        readline.cursorTo(output, 0);
        output.write(`${text}\n`);
        rl.prompt(true);
      } else {
        output.write(`${text}\n`);
      }
    };
    /** @param {keyof typeof NOTICE_STYLES} kind @param {string} text */
    const notice = (kind, text) => print(formatNotice(kind, text, { color, now: now() }));
    const info = (text) => notice("info", text);
    const act = (text) => notice("action", text);
    const ok = (text) => notice("ok", text);
    const warn = (text) => notice("warn", text);
    const fail = (text) => notice("error", text);

    const rulerWidth = () =>
      Math.min(Math.max((/** @type {any} */ (output).columns ?? 60) - 1, 20), 72);
    /** Resposta de comando emoldurada entre réguas. @param {string} title @param {() => void} body */
    const block = (title, body) => {
      print(formatRuler(title, rulerWidth(), color));
      try {
        body();
      } finally {
        print(formatRuler("", rulerWidth(), color));
      }
    };

    const isVisible = (proc) => focused === null || focused.has(proc.name);
    const matchesFilter = (rawLine) => logFilter === null || logFilter.test(rawLine);

    const clearScreen = () => {
      if (!terminal) return;
      output.write("\x1b[2J\x1b[3J\x1b[H");
      info("Terminal limpo, novas mensagens aparecerão abaixo.");
    };

    /** Retrato dos processos para o `ls`. @returns {import("./dev-status.mjs").StatusSnapshot} */
    const snapshot = () => ({
      repos: procs.map((p) => ({
        name: p.name,
        cwd: p.cwd,
        status: p.status,
        pid: p.child?.pid ?? null,
        startedAt: p.child ? p.startedAt : null,
        restarts: Math.max(0, p.starts - 1),
        lastExit:
          p.lastExit && p.lastExitAt
            ? { text: p.lastExit, at: p.lastExitAt, crashed: p.crashed }
            : null,
        branchAtStart: p.branchAtStart,
        activity: p.activity,
        hidden: !isVisible(p),
        listening: p.listening,
        hadPort: p.hadPort,
        watcherIdle: p.watcherIdle,
      })),
      addable: addable(),
    });

    /** Saída do servidor: mostra se estiver em foco e casar com o filtro; se oculto pelo focus, guarda para o refoco. */
    const printServer = (proc, text, rawLine = text) => {
      if (isVisible(proc)) {
        if (matchesFilter(rawLine)) print(text);
        return;
      }
      proc.hidden.push({ text, raw: rawLine });
      if (proc.hidden.length > HIDDEN_BUFFER_LINES) {
        proc.hidden.shift();
        proc.hiddenDropped += 1;
      }
    };

    const basePrompt = () => {
      const parts = [];
      if (focused !== null) parts.push([...focused].join(","));
      if (logFilter !== null) {
        const label =
          logFilter.label.length > 24
            ? `${logFilter.label.slice(0, 21)}…`
            : logFilter.label;
        parts.push(`filter: ${label}`);
      }
      return parts.length === 0 ? "dev> " : `dev[${parts.join(" | ")}]> `;
    };
    const refreshPrompt = () => {
      if (rl && terminal) {
        rl.setPrompt(paint(90, basePrompt()));
      }
    };

    /** Mostra o que um repo imprimiu enquanto estava oculto. */
    const replayHidden = (proc) => {
      if (proc.hidden.length === 0) return;
      const entries = proc.hidden.splice(0);
      const dropped = proc.hiddenDropped;
      proc.hiddenDropped = 0;
      const visible = entries.filter((e) => matchesFilter(e.raw));
      if (visible.length === 0) return;
      const title = dropped
        ? `${proc.name}: últimas ${visible.length} linhas enquanto oculto (${dropped} mais antigas descartadas)`
        : `${proc.name}: ${visible.length} linha${visible.length === 1 ? "" : "s"} enquanto oculto`;
      block(title, () => visible.forEach((e) => print(e.text)));
    };

    /** @param {string} rawArg trecho após o comando `filter` */
    const setFilter = (rawArg) => {
      const trimmed = rawArg.trim();
      if (trimmed === "") {
        info(
          logFilter === null
            ? 'Nenhum filtro ativo. Use "filter <texto>" ou "filter /regex/" (ex.: "filter error").'
            : `Filtro ativo: "${logFilter.label}". Use "filter off" para limpar.`,
        );
        return;
      }
      const parsed = parseLogFilter(trimmed);
      if ("error" in parsed) {
        warn(parsed.error);
        return;
      }
      logFilter = parsed.filter;
      refreshPrompt();
      if (logFilter === null) act("filtro removido, mostrando todos os novos logs.");
      else act(`filtrando novos logs por "${logFilter.label}" ("filter off" remove).`);
    };

    /** @param {string[]} targets */
    const setFocus = async (targets) => {
      if (targets.length === 0 && pickRepos && names.length) {
        const picked = await chooseRepos([...names], "Repos para ver os logs (nenhum = todos)", {
          preselected: new Set(focused ?? []),
          min: 0,
        });
        if (picked === null) {
          info("foco mantido.");
          return;
        }
        targets = picked.length ? picked.filter((n) => byName.has(n)) : ["all"];
        if (targets.length === 0) return;
      }
      if (targets.length === 0) {
        info(
          focused === null
            ? 'Mostrando todos. Use "focus <repo>" para ver só um.'
            : `Em foco: ${[...focused].join(", ")}. "focus all" mostra todos.`,
        );
        return;
      }
      const wantsAll = targets.some((t) => ["all", "*"].includes(t.toLowerCase()));
      let next = null;
      if (!wantsAll) {
        const { matched, errors } = resolveTargets(targets, names);
        errors.forEach((e) => warn(e));
        if (matched.length === 0) return;
        next = new Set(matched);
      }
      const wasHidden = procs.filter((p) => !isVisible(p));
      focused = next;
      refreshPrompt();
      if (focused === null) act("mostrando todos os servidores.");
      else {
        act(`mostrando só ${[...focused].join(", ")} ("focus all" volta para visualização global).`);
      }
      wasHidden.filter((p) => isVisible(p)).forEach(replayHidden);
    };

    const applyProbe = (proc, entry) => {
      const listening = typeof entry === "boolean" ? entry : Boolean(entry?.listening);
      const watcher = typeof entry === "object" && entry !== null ? entry.watcher : undefined;
      proc.listening = listening;
      if (listening) {
        proc.hadPort = true;
        proc.watcherIdle = false;
        return;
      }
      if (watcher === "active") {
        proc.hadWatcherChild = true;
        proc.watcherIdle = false;
      } else if (watcher === "idle") {
        const gracePassed =
          proc.hadWatcherChild ||
          proc.hadPort ||
          (proc.startedAt !== null && Date.now() - proc.startedAt >= watcherGraceMs);
        proc.watcherIdle = gracePassed;
      } else {
        proc.watcherIdle = false;
      }
    };

    /** Consulta sob demanda o estado dos servidores ativos no SO (usada no `ls`). */
    const refreshServerStates = async () => {
      const targets = procs
        .filter((p) => p.child)
        .map((p) => ({ proc: p, child: p.child }));
      if (targets.length === 0) return;
      let result = new Map();
      try {
        result = await probeServers(targets.map((t) => t.child.pid));
      } catch {
        result = new Map();
      }
      for (const { proc, child } of targets) {
        if (proc.child === child) {
          applyProbe(proc, result.get(child.pid) ?? { listening: false, watcher: "none" });
        }
      }
    };

    const maybeExitWhenAllStopped = () => {
      if (
        exitWhenAllStopped &&
        !shuttingDown &&
        tasks.size === 0 &&
        procs.every((p) => !p.child && !p.busy)
      ) {
        finish(false);
      }
    };

    const start = (proc) => {
      if (proc.removed || shuttingDown) return;
      if (proc.child) {
        warn(`${proc.name} já está rodando (pid ${proc.child.pid}).`);
        return;
      }
      proc.stopRequested = false;
      proc.lastExit = null;
      proc.lastExitAt = null;
      proc.crashed = false;
      proc.starts += 1;
      proc.startedAt = Date.now();
      proc.listening = false;
      proc.hadPort = false;
      proc.watcherIdle = false;
      proc.hadWatcherChild = false;
      try {
        proc.branchAtStart = branchOf(proc.cwd);
      } catch {
        proc.branchAtStart = null;
      }
      const child = spawn(proc.command, {
        cwd: proc.cwd,
        env: proc.env,
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      proc.child = child;
      proc.status = "running";

      const emit = (line) => {
        printServer(proc, `${proc.prefix} ${line}`, line);
      };
      const out = createLineSplitter(emit);
      const err = createLineSplitter(emit);
      child.stdout?.on("data", (c) => out.push(c));
      child.stderr?.on("data", (c) => err.push(c));
      child.on("error", (e) => {
        fail(`${proc.name}: falha ao iniciar (${e.message}).`);
      });
      child.on("close", (code, signal) => {
        proc.listening = false;
        out.flush();
        err.flush();
        proc.child = null;
        proc.status = "stopped";
        proc.lastExit = signal ? `sinal ${signal}` : `código ${code ?? "?"}`;
        proc.lastExitAt = Date.now();
        proc.crashed = !proc.stopRequested && !shuttingDown;

        if (proc.stopRequested) {
          notice("stopped", `${proc.name} parado.`);
        } else if (!shuttingDown) {
          notice(
            "crash",
            `${proc.name} saiu (${proc.lastExit}). Digite "rs ${proc.name}" para reiniciar.`,
          );
        }

        const waiters = proc.waiters.splice(0);
        waiters.forEach((w) => w());

        if (proc.restartAfterStop && !shuttingDown && !proc.removed) {
          proc.restartAfterStop = false;
          start(proc);
          return;
        }
        proc.restartAfterStop = false;

        maybeExitWhenAllStopped();
      });
    };

    /** @returns {Promise<void>} */
    const stop = (proc, { force = false } = {}) => {
      if (!proc.child) return Promise.resolve();
      const pid = proc.child.pid;
      proc.stopRequested = true;
      proc.status = "stopping";
      const done = new Promise((r) => proc.waiters.push(r));
      killProcessTree(pid, { force });
      if (process.platform !== "win32" && !force) {
        const timer = setTimeout(
          () => killProcessTree(pid, { force: true }),
          killTimeoutMs,
        );
        done.then(() => clearTimeout(timer));
      }
      return done;
    };

    const restart = (proc) => {
      if (!proc.child) {
        start(proc);
        return;
      }
      proc.restartAfterStop = true;
      stop(proc);
    };

    /**
     * Roda um comando avulso (ex.: yarn) no repo, com saída prefixada.
     * @param {{ name: string, cwd: string, env: NodeJS.ProcessEnv, prefix: string }} target
     * @param {string} command
     * @param {NodeJS.ProcessEnv} [extraEnv]
     * @returns {Promise<number>} exit code
     */
    const runTask = (target, command, extraEnv = {}) => {
      /** @type {import("node:child_process").ChildProcess | null} */
      let child = null;
      const promise = new Promise((done) => {
        child = spawn(command, {
          cwd: target.cwd,
          env: { ...target.env, ...extraEnv },
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
        const emit = (line) => print(`${target.prefix} ${line}`);
        const out = createLineSplitter(emit);
        const err = createLineSplitter(emit);
        child.stdout?.on("data", (c) => out.push(c));
        child.stderr?.on("data", (c) => err.push(c));
        child.on("error", (e) =>
          fail(`${target.name}: falha ao iniciar ${command} (${e.message}).`),
        );
        child.on("close", (code) => {
          out.flush();
          err.flush();
          if (child) tasks.delete(child);
          done(code ?? 1);
          maybeExitWhenAllStopped();
        });
      });
      if (child) tasks.set(child, promise);
      return promise;
    };

    /**
     * Mata uma task avulsa (`install`) e aguarda o encerramento.
     * @param {import("node:child_process").ChildProcess} child
     * @param {Promise<number>} donePromise
     * @param {{ force?: boolean }} [stopOpts]
     */
    const stopTask = (child, donePromise, { force = false } = {}) => {
      if (!child.pid) return donePromise;
      killProcessTree(child.pid, { force });
      if (process.platform !== "win32" && !force) {
        const timer = setTimeout(
          () => killProcessTree(child.pid, { force: true }),
          killTimeoutMs,
        );
        donePromise.then(() => clearTimeout(timer));
      }
      return donePromise;
    };

    /**
     * Repo do dev (processo) ou de fora dele (só para tarefas avulsas).
     * @param {string} name
     */
    const taskTarget = (name) => {
      const proc = byName.get(name);
      if (proc) return proc;
      const d = ops?.taskTarget?.(name);
      if (!d) return null;
      return { ...d, prefix: paint(37, `[${name}]`) };
    };

    /** Install de um repo fora do dev: só roda o yarn. @param {string} name */
    const installOutside = async (name) => {
      const command = ops?.installCommand(name) ?? null;
      const target = taskTarget(name);
      if (!command || !target) {
        warn(`${name}: sem package.json (Deno?), pulando install.`);
        return;
      }
      act(`${name}: ${command}`);
      const code = await runTask(target, command);
      if (code !== 0) fail(`${name}: ${command} falhou (código ${code}).`);
      else {
        ops?.markInstalled?.(name);
        ok(`${name}: dependências instaladas.`);
      }
    };

    const install = async (proc) => {
      const command = ops?.installCommand(proc.name) ?? null;
      if (!command) {
        warn(`${proc.name}: sem package.json (Deno?), pulando install.`);
        return;
      }
      proc.busy = true;
      proc.activity = "instalando";
      try {
        const wasRunning = Boolean(proc.child);
        if (wasRunning) {
          act(`parando ${proc.name} para instalar…`);
          await stop(proc);
        }
        if (shuttingDown) return;
        act(`${proc.name}: ${command}`);
        const code = await runTask(proc, command);
        if (shuttingDown) return;
        if (code !== 0) {
          fail(
            `${proc.name}: ${command} falhou (código ${code}). Servidor ficou parado; "start ${proc.name}" sobe mesmo assim.`,
          );
          return;
        }
        ops?.markInstalled?.(proc.name);
        ok(`${proc.name}: dependências instaladas.`);
        if (wasRunning) start(proc);
      } finally {
        proc.busy = false;
        proc.activity = null;
        maybeExitWhenAllStopped();
      }
    };

    /** Dá um tick para o aviso aparecer antes de uma operação síncrona de git. */
    const yieldToOutput = () => new Promise((r) => setTimeout(r, 0));

    const hintDependencyChanges = (changed) => {
      if (!changed?.length) return;
      const installable = [];
      const denoOnly = [];
      for (const name of changed) {
        if (ops?.installCommand?.(name)) installable.push(name);
        else denoOnly.push(name);
      }
      if (installable.length) {
        warn(
          `dependências mudaram em ${installable.join(", ")}: rode "install ${installable.join(" ")}" (para, instala e sobe de novo).`,
        );
      }
      if (denoOnly.length) {
        warn(
          `configuração Deno mudou em ${denoOnly.join(", ")}: rode "rs ${denoOnly.join(" ")}" para reiniciar.`,
        );
      }
    };

    /**
     * Resolve repos para as operações de repo: `all`, números e nomes do dev
     * primeiro; nome ou prefixo de outro repo do workspace também vale.
     * @param {string[]} targets
     * @param {string[]} pool repos do workspace aceitos por essa operação
     */
    const resolveRepoTargets = (targets, pool) => {
      const outside = pool.filter((n) => !byName.has(n));
      /** @type {string[]} */
      const matched = [];
      /** @type {string[]} */
      const errors = [];
      const add = (n) => {
        if (!matched.includes(n)) matched.push(n);
      };
      for (const t of targets) {
        const inDev = resolveTargets([t], names);
        if (inDev.matched.length) {
          inDev.matched.forEach(add);
          continue;
        }
        const ambiguous = inDev.errors.find((e) => e.includes("ambíguo"));
        if (ambiguous || /^\d+$/.test(t) || ["all", "*"].includes(t.toLowerCase())) {
          errors.push(...inDev.errors);
          continue;
        }
        const other = resolveTargets([t], outside);
        other.matched.forEach(add);
        errors.push(...other.errors);
      }
      return { matched, errors };
    };

    /** Repos do workspace que cada operação aceita além dos do dev. @param {string} action */
    const poolFor = (action) => {
      const list =
        action === "install"
          ? ops?.packageRepos?.()
          : ops?.gitRepos?.();
      return list ?? names;
    };

    /**
     * Mesmos comandos do hub fora do dev (`yarn install`, `yarn pull`…).
     * @param {string} action
     * @param {string[]} args
     */
    const runRepoOp = async (action, args) => {
      if (!ops) {
        warn(`"${action}" não está disponível aqui.`);
        return;
      }
      if (opRunning) {
        warn(`Aguarde: ${opRunning} em andamento.`);
        return;
      }

      const leading = LEADING_ARGS[action] ?? [];
      const params = args.slice(0, leading.length);
      let targets = args.slice(leading.length);
      if (
        pickRepos &&
        params.length === leading.length &&
        NEEDS_TARGETS.has(action) &&
        targets.length === 0
      ) {
        // Só os do dev; repo de fora continua valendo pelo nome ("install mailer").
        if (names.length === 0) {
          warn(`Nenhum repo no dev. Use: ${action} ${[...leading, "<repo...>"].join(" ")}.`);
          return;
        }
        const picked = await chooseRepos([...names], repoOpMessage(action, params));
        if (!picked?.length) {
          info("nada feito.");
          return;
        }
        if (shuttingDown) return;
        targets = picked;
      }
      if (params.length < leading.length || (NEEDS_TARGETS.has(action) && targets.length === 0)) {
        warn(`Uso: ${action} ${[...leading, "<repo...>"].join(" ")} (ou "all").`);
        return;
      }
      if (targets.length === 0) targets = ["all"];

      const { matched, errors } = resolveRepoTargets(targets, poolFor(action));
      errors.forEach((e) => warn(e));
      if (matched.length === 0) return;

      const busy = matched.filter((n) => byName.get(n)?.busy);
      if (busy.length) {
        warn(`Ocupado: ${busy.join(", ")}.`);
        return;
      }

      opRunning = [action, ...params, ...matched].join(" ");
      try {
        if (action === "install") {
          for (const name of matched) {
            if (shuttingDown) break;
            const proc = byName.get(name);
            if (proc) await install(proc);
            else await installOutside(name);
          }
          return;
        }

        act(`${opRunning}…`);
        await yieldToOutput();
        // O resumo do git abre com linha vazia; dentro da régua ela só sobra.
        const log = (line) => {
          if (line !== "") print(`  ${line}`);
        };
        let result;
        block(opRunning, () => {
          if (action === "pull") result = ops.pull(matched, log);
          else if (action === "switch") result = ops.checkout(params[0], matched, log);
          else if (action === "sync") result = ops.sync(params[0], matched, log);
          else if (action === "create-branch") {
            result = ops.createBranch?.(params[0], params[1], matched, log);
          }
        });
        hintDependencyChanges(result?.depsChanged);
      } catch (e) {
        fail(`${action} falhou: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        opRunning = null;
      }
    };

    /** @param {string[]} targets vazio = menu (ou uso, sem terminal) */
    const addRepos = async (targets) => {
      if (shuttingDown) return;
      if (!catalog) {
        warn('"add" não está disponível aqui.');
        return;
      }
      const candidates = addable();
      if (targets.length === 0) {
        if (candidates.length === 0) {
          warn("Todos os repos com dev já estão rodando.");
          return;
        }
        if (!pickRepos) {
          warn(`Uso: add <repo...>. Fora do dev: ${candidates.join(", ")}`);
          return;
        }
        const picked = await chooseRepos(candidates, "Repos para adicionar ao dev");
        if (!picked?.length) {
          info("nada adicionado.");
          return;
        }
        if (shuttingDown) return;
        // O dev pode ter mudado enquanto o menu estava aberto.
        targets = picked.filter((n) => !byName.has(n));
        if (targets.length === 0) return;
      }
      const already = targets.filter((t) => byName.has(t));
      already.forEach((n) =>
        warn(`${n} já está no dev (use "start ${n}" se estiver parado).`),
      );
      const { matched, errors } = resolveTargets(
        targets.filter((t) => !byName.has(t)),
        candidates,
      );
      errors.forEach((e) => warn(e));
      for (const name of matched) {
        const d = catalog.describe(name);
        if ("error" in d) {
          fail(`${name}: ${d.error}`);
          continue;
        }
        act(`adicionando ${name}…`);
        start(addProc(d));
      }
    };

    /** Para e tira repos do dev; voltam a ficar disponíveis para o `add`. */
    const removeRepos = async (targets) => {
      if (shuttingDown) return;
      if (targets.length === 0) {
        if (!pickRepos || names.length === 0) {
          warn('Uso: remove <repo...> (ou "all").');
          return;
        }
        const picked = await chooseRepos([...names], "Repos para tirar do dev");
        if (!picked?.length) {
          info("nada removido.");
          return;
        }
        if (shuttingDown) return;
        targets = picked.filter((n) => byName.has(n));
        if (targets.length === 0) return;
      }
      const { matched, errors } = resolveTargets(targets, names);
      errors.forEach((e) => warn(e));
      for (const name of matched) {
        const proc = byName.get(name);
        if (!proc) continue;
        if (proc.busy) {
          warn(`${name}: ${proc.activity ?? "install"} em andamento, aguarde.`);
          continue;
        }
        act(`removendo ${name} do dev…`);
        proc.removed = true;
        proc.busy = true;
        proc.activity = "removendo";
        proc.restartAfterStop = false;
        await stop(proc);
        const i = procs.indexOf(proc);
        if (i >= 0) {
          procs.splice(i, 1);
          names.splice(i, 1);
        }
        byName.delete(name);
        if (focused?.has(name)) {
          focused.delete(name);
          if (focused.size === 0) focused = null;
          refreshPrompt();
        }
        ok(`${name} saiu do dev ("add ${name}" sobe de novo).`);
      }
    };

    /** Coleta SO e Git/deps em paralelo e imprime o status completo no próprio terminal. */
    const showStatus = async () => {
      const [, entries] = await Promise.all([
        refreshServerStates().catch(() => {}),
        Promise.all(
          procs.map(async (p) => {
            try {
              return /** @type {[string, import("./dev-status.mjs").RepoInfo | null]} */ ([
                p.name,
                await repoInfo(p.cwd),
              ]);
            } catch {
              return /** @type {[string, null]} */ ([p.name, null]);
            }
          }),
        ),
      ]);
      if (shuttingDown || finished) return;
      const snap = snapshot();
      const infos = new Map(entries);
      block("Status dos Servidores", () => {
        formatStatusLines(snap, infos, {
          color,
          now: Date.now(),
          bootWindowMs,
        }).forEach((l) => print(l));
      });
    };

    const shutdown = async ({ interrupted = true } = {}) => {
      shutdownInterrupted = shutdownInterrupted || interrupted;
      if (shuttingDown) {
        warn("forçando encerramento…");
        procs.forEach((p) => p.child && killProcessTree(p.child.pid, { force: true }));
        for (const child of tasks.keys()) killProcessTree(child.pid, { force: true });
        return;
      }
      shuttingDown = true;
      menuAbort?.abort();
      act("parando todos os servidores…");
      const taskStops = [...tasks.entries()].map(([child, donePromise]) =>
        stopTask(child, donePromise),
      );
      await Promise.all([...procs.map((p) => stop(p)), ...taskStops]);
      finish(shutdownInterrupted);
    };

    const handleLine = (line) => {
      const { action, targets, raw } = parseControlCommand(line);
      switch (action) {
        case "empty":
          return;
        case "unknown":
          warn(`Comando desconhecido: ${raw}. Digite "help".`);
          return;
        case "help": {
          const inline = () =>
            block("help", () =>
              HELP_TEXT.split("\n").forEach((l, i) => print(i === 0 ? paint(1, l) : l)),
            );
          // "help -i" força a ajuda no próprio terminal.
          if (!openHelp || targets.includes("-i")) {
            inline();
            return;
          }
          openHelp().then(
            (opened) => {
              if (opened) info('ajuda aberta em outra janela ("help -i" mostra aqui).');
              else inline();
            },
            () => inline(),
          );
          return;
        }
        case "status":
          showStatus();
          return;
        case "add":
          addRepos(targets);
          return;
        case "remove":
          removeRepos(targets);
          return;
        case "focus":
          setFocus(targets);
          return;
        case "filter":
          setFilter(String(line).trim().replace(/^\S+\s*/, ""));
          return;
        case "clear":
          clearScreen();
          return;
        case "quit":
          shutdown({ interrupted: false });
          return;
        default:
          break;
      }
      if (REPO_OPS.has(action)) {
        if (!shuttingDown) runRepoOp(action, targets);
        return;
      }
      if (!ACTIONS_WITH_TARGETS.has(action)) return;
      if (shuttingDown) return;
      serverAction(action, targets, line);
    };

    /**
     * start / stop / restart; sem repo, abre o menu (ou pede o nome).
     * @param {string} action
     * @param {string[]} targets
     * @param {string} line
     */
    const serverAction = async (action, targets, line) => {
      if (targets.length === 0) {
        if (!pickRepos) {
          warn(`Informe o repo: ${line.trim()} <repo> (ou "all").`);
          return;
        }
        const candidates =
          action === "start"
            ? procs.filter((p) => !p.child).map((p) => p.name)
            : action === "stop"
              ? procs.filter((p) => p.child).map((p) => p.name)
              : [...names];
        if (candidates.length === 0) {
          warn(
            action === "start"
              ? "Todos os servidores já estão rodando."
              : "Nenhum servidor rodando.",
          );
          return;
        }
        const picked = await chooseRepos(candidates, SERVER_ACTION_MESSAGES[action]);
        if (!picked?.length) {
          info("nada feito.");
          return;
        }
        if (shuttingDown) return;
        targets = picked.filter((n) => byName.has(n));
      }
      const { matched, errors } = resolveTargets(targets, names);
      errors.forEach((e) => warn(e));
      for (const name of matched) {
        const proc = byName.get(name);
        if (!proc) continue;
        if (proc.busy) {
          warn(`${name}: ${proc.activity ?? "install"} em andamento, aguarde.`);
          continue;
        }
        if (action === "start") {
          if (!proc.child) act(`subindo ${name}…`);
          start(proc);
        } else if (action === "restart") {
          act(`reiniciando ${name}…`);
          restart(proc);
        } else if (action === "stop") {
          if (!proc.child) warn(`${name} já está parado.`);
          else {
            act(`parando ${name}…`);
            stop(proc);
          }
        }
      }
    };

    const onSignal = () => {
      shutdown({ interrupted: true });
    };
    const onExit = () => {
      procs.forEach(
        (p) => p.child && killProcessTree(p.child.pid, { force: true, sync: true }),
      );
      for (const child of tasks.keys()) {
        killProcessTree(child.pid, { force: true, sync: true });
      }
    };

    const finish = (interrupted) => {
      if (finished) return;
      finished = true;
      menuAbort?.abort();
      if (handleProcessSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        if (process.platform === "win32") process.off("SIGBREAK", onSignal);
      }
      process.off("exit", onExit);
      if (rl) {
        const current = rl;
        rl = null;
        current.close();
      }
      if (terminal) output.write("\n");
      resolve({ interrupted, repos: [...names] });
    };

    if (handleProcessSignals) {
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      if (process.platform === "win32") process.on("SIGBREAK", onSignal);
    }
    process.on("exit", onExit);

    /**
     * Abre o menu de repos sobre o mesmo readline do `dev>` (o menu toma as
     * teclas enquanto está aberto); segura a saída dos servidores e mostra
     * tudo ao fechar.
     *
     * @param {string[]} candidates
     * @param {string} message
     * @param {{ preselected?: Set<string>, min?: number }} [pickOpts]
     * @returns {Promise<string[] | null>} null = sem menu ou cancelado
     */
    const chooseRepos = async (candidates, message, pickOpts) => {
      if (!pickRepos || menuOpen || candidates.length === 0) return null;
      const controller = new AbortController();
      menuAbort = controller;
      menuOpen = true;
      try {
        return await pickRepos(candidates, message, {
          ...pickOpts,
          signal: controller.signal,
        });
      } catch {
        return null;
      } finally {
        if (menuAbort === controller) menuAbort = null;
        menuOpen = false;
        const lines = held.splice(0);
        const dropped = heldDropped;
        heldDropped = 0;
        if (!shuttingDown && !finished) {
          if (dropped) info(`${dropped} linhas de log descartadas enquanto o menu estava aberto.`);
          lines.forEach((l) => print(l));
          if (rl && terminal && lines.length === 0 && !dropped) rl.prompt();
        }
      }
    };

    const completer = createCompleter({
      names: () => names,
      addable,
      poolFor,
    });

    rl = readline.createInterface({
      input,
      output: terminal ? output : undefined,
      terminal,
      prompt: terminal ? paint(90, basePrompt()) : "",
      completer,
    });
    rl.on("line", handleLine);
    // Em modo terminal o stdin fica raw: o Ctrl+C chega aqui como tecla e não
    // como sinal no console, então os filhos só morrem quando o supervisor mata.
    rl.on("SIGINT", onSignal);
    rl.on("close", () => {
      // Ctrl+D / fim do stdin num TTY: trata como "q". Sem TTY (stdin fechado
      // de cara, ex.: task sem terminal) os servidores seguem rodando.
      if (!finished && terminal) shutdown({ interrupted: false });
    });

    procs.forEach((p) => start(p));
    if (terminal) {
      info("Iniciando servidores selecionados");
    }
  });
}

/**
 * @typedef {{ okCount: number, errorCount: number, skippedCount: number, depsChanged?: string[] }} RepoOpResult
 * @typedef {{
 *   installCommand: (repo: string) => string | null,
 *   markInstalled?: (repo: string) => void,
 *   pull: (repos: string[], log: (line: string) => void) => RepoOpResult,
 *   checkout: (branch: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   sync: (branch: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   createBranch?: (newBranch: string, source: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   taskTarget?: (repo: string) => { name: string, cwd: string, env: NodeJS.ProcessEnv } | null,
 *   gitRepos?: () => string[],
 *   packageRepos?: () => string[],
 * }} RepoOps
 */

/**
 * @typedef {{
 *   available: () => string[],
 *   describe: (repo: string) => { name: string, command: string, cwd: string, env: NodeJS.ProcessEnv } | { error: string },
 * }} DevCatalog
 */

/**
 * Repos do workspace que o `add` pode subir, com o mesmo comando e versão de
 * Node que teriam na seleção inicial.
 *
 * @param {{ nodeVersionByRepo: Record<string, string>, ignore?: string[] }} config
 * @param {string} [root]
 * @returns {DevCatalog}
 */
export function buildDevCatalog(config, root = ROOT) {
  return {
    available: () =>
      discoverWorkspaceRepos(config, root).filter(
        (repo) => resolveDevCommand(repo, root) !== null,
      ),
    describe: (repo) => {
      const command = resolveDevCommand(repo, root);
      if (!command) return { error: "sem script yarn dev ou deno task dev." };
      if (command.startsWith("deno ")) {
        try {
          ensureDenoAvailable();
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      return buildParallelCommands([{ repo, command }], config, root)[0];
    },
  };
}

/**
 * @param {string} repoPath
 * @returns {string | null}
 */
function headOf(repoPath) {
  const r = runGit(repoPath, ["rev-parse", "HEAD"]);
  return r.exitCode === 0 ? r.text : null;
}

/**
 * Repos cujo HEAD mudou e em que algum arquivo de dependência mudou junto.
 *
 * @param {Map<string, string | null>} before
 * @param {string} root
 * @returns {string[]}
 */
export function reposWithDependencyChanges(before, root) {
  const changed = [];
  for (const [name, from] of before) {
    const repoPath = path.join(root, name);
    const to = headOf(repoPath);
    if (!from || !to || from === to) continue;
    const diff = runGit(repoPath, [
      "diff",
      "--name-only",
      from,
      to,
      "--",
      ...DEPENDENCY_FILES,
    ]);
    if (diff.exitCode === 0 && diff.text !== "") changed.push(name);
  }
  return changed;
}

/**
 * Operações de repo que o supervisor expõe: as mesmas funções dos comandos
 * do hub (`yarn install`, `yarn pull`…), com saída no terminal do dev.
 *
 * @param {string} root
 * @param {{ nodeVersionByRepo: Record<string, string>, ignore?: string[] }} [config]
 * @returns {RepoOps}
 */
export function buildRepoOps(root = ROOT, config = { nodeVersionByRepo: {}, ignore: [] }) {
  /** @param {string[]} repos @param {() => RepoOpResult} fn */
  const trackDeps = (repos, fn) => {
    const before = new Map(repos.map((n) => [n, headOf(path.join(root, n))]));
    const result = fn();
    return { ...result, depsChanged: reposWithDependencyChanges(before, root) };
  };
  return {
    installCommand: (repo) =>
      reposNeedingYarnInstall([repo], root).length > 0 ? "yarn" : null,
    markInstalled: (repo) => markDependenciesInstalled(path.join(root, repo)),
    pull: (repos, log) =>
      trackDeps(repos, () => pullRepos({ repos, reposRoot: root, log })),
    checkout: (branch, repos, log) =>
      trackDeps(repos, () =>
        checkoutRepos({ branch, repos, reposRoot: root, log }),
      ),
    sync: (branch, repos, log) =>
      trackDeps(repos, () => syncRepos({ branch, repos, reposRoot: root, log })),
    createBranch: (newBranch, sourceBranch, repos, log) =>
      createBranchRepos({ newBranch, sourceBranch, repos, reposRoot: root, log }),
    taskTarget: (repo) => {
      const [d] = buildParallelCommands([{ repo, command: "" }], config, root);
      return d ? { name: repo, cwd: d.cwd, env: d.env } : null;
    },
    gitRepos: () => discoverGitRepos(root, config.ignore ?? []),
    packageRepos: () => discoverPackageRepos(config, root),
  };
}

/**
 * @param {Array<{ repo: string, command: string }>} entries
 * @param {{ nodeVersionByRepo: Record<string, string> }} config
 * @param {string} [root]
 * @param {Parameters<typeof superviseCommands>[1]} [opts]
 * @returns {Promise<{ interrupted: boolean, repos: string[] }>}
 */
export function runDevSupervised(entries, config, root = ROOT, opts = {}) {
  const descriptors = buildParallelCommands(entries, config, root);
  return superviseCommands(descriptors, {
    ops: buildRepoOps(root, config),
    catalog: buildDevCatalog(config, root),
    ...opts,
  });
}
