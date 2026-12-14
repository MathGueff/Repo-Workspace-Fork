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
import { resolveTestCommand } from "./test.mjs";
import { activateRepos } from "./workspace.mjs";
import { withPrependedPathSegment } from "./env.mjs";
import { brokenNativeModules } from "./native.mjs";
import { HELP_TEXT, openHelpWindow } from "./dev-help.mjs";
import { terminalMultiselect } from "./menu.mjs";
import { createPortProbe, DEFAULT_HOST_DETECTION } from "./listening-ports.mjs";
import {
  collectRepoInfo,
  currentBranch,
  dependencyState,
  formatStatusLines,
  markDependenciesInstalled,
} from "./dev-status.mjs";
import {
  checkoutRepos,
  createBranchRepos,
  discoverGitRepos,
  listBranches,
  pullRepos,
  runGit,
  syncRepos,
} from "./git.mjs";

/**
 * Supervisor do `yarn dev`: sobe cada repo como processo próprio, com saída
 * prefixada no mesmo terminal, e aceita comandos digitados enquanto roda
 * (`start`, `stop`, `restart`, `ls`, `add`, `remove`, `focus`, `quit`) para
 * mexer em um servidor sem derrubar os outros. Também roda os comandos de repo
 * do hub (`install`, `test`, `pull`, `switch`, `sync`, `create-branch`,
 * `branches`, `open`) sem sair dele, nos repos do dev ou em qualquer outro do
 * workspace. Ctrl+C (ou `q`) para todos e resolve com `{ interrupted: true }`.
 */

const ANSI_COLORS = [34, 32, 33, 35, 36, 31, 37, 90];
/** Linhas guardadas enquanto o menu de repos está aberto. */
const HELD_LINES = 500;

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
  remove: "remove",
  rm: "remove",
  focus: "focus",
  f: "focus",
  quit: "quit",
  q: "quit",
  ".": "quit",
  exit: "quit",
  h: "help",
  "?": "help",
  help: "help",
  install: "install",
  i: "install",
  test: "test",
  pull: "pull",
  switch: "switch",
  checkout: "switch",
  co: "switch",
  sync: "sync",
  "create-branch": "create-branch",
  cb: "create-branch",
  branches: "branches",
  branch: "branches",
  br: "branches",
  open: "open",
};

const ACTIONS_WITH_TARGETS = new Set(["restart", "stop", "start"]);

/** Operações que não podem rodar duas ao mesmo tempo. */
const REPO_OPS = new Set(["install", "test", "pull", "switch", "sync", "create-branch", "open"]);

/** Argumentos que vêm depois dos repos (branch, nova + origem). */
const TRAILING_ARGS = { switch: ["<branch>"], sync: ["<branch>"], "create-branch": ["<nova>", "<origem>"] };

/** Operações de repo que exigem repo explícito (as outras usam os do dev). */
const NEEDS_TARGETS = new Set(["install", "test", "switch", "sync", "create-branch"]);

/**
 * Título do menu de repos de cada operação.
 * @param {string} action
 * @param {string[]} params branch (ou nova + origem)
 */
function repoOpMessage(action, params) {
  switch (action) {
    case "install":
      return "Repos para instalar dependências";
    case "test":
      return "Repos para rodar os testes";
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

/** Arquivos que, se mudarem num pull/checkout, pedem `install`. */
export const DEPENDENCY_FILES = [
  "package.json",
  "yarn.lock",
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
/** OSC (ex.: título da janela), terminado por BEL ou ESC \\. */
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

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
 *   repoInfo?: (cwd: string) => import("./dev-status.mjs").RepoInfo | null,
 *   branchOf?: (cwd: string) => string | null,
 *   ops?: RepoOps,
 *   catalog?: DevCatalog,
 *   pickRepos?: ((
 *     candidates: string[],
 *     message: string,
 *     opts?: { preselected?: Set<string>, min?: number },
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
  const repoInfo = opts.repoInfo ?? collectRepoInfo;
  const branchOf = opts.branchOf ?? currentBranch;
  /** Portas em LISTEN de vários servidores numa consulta só (injetável nos testes). */
  const probeServers = opts.probeServers ?? createPortProbe();
  const hostTimings = { ...DEFAULT_HOST_DETECTION, ...opts.hostTimings };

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
      /** Portas abertas agora (última consulta ao SO), já com rótulo e sem as ignoradas. */
      hosts: /** @type {Array<{ url: string, label: string | null, port: number }>} */ ([]),
      /** Já teve host desde o último start (terminou de subir). */
      ready: false,
      /** Saiu do boot: o log deixa de disparar consulta. */
      bootDone: false,
      /** Portas da consulta anterior, para saber quando estabilizou. */
      lastPorts: /** @type {string | null} */ (null),
      restartAfterStop: false,
      stopRequested: false,
      busy: false,
      /** Linhas recebidas enquanto o repo estava fora do foco. */
      hidden: /** @type {string[]} */ ([]),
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
    /** @type {string | null} */
    let opRunning = null;
    /** Repos em foco; `null` = mostra todos. @type {Set<string> | null} */
    let focused = null;
    /** @type {Set<import("node:child_process").ChildProcess>} */
    const tasks = new Set();
    /** @type {readline.Interface | null} */
    let rl = null;

    /** Menu de seleção aberto: a saída espera para não riscar o menu. */
    let menuOpen = false;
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
        hosts: p.hosts.map(({ url, label }) => ({ url, label })),
        ready: p.ready,
      })),
      addable: addable(),
    });

    /** Saída do servidor: mostra se estiver em foco; senão guarda para o refoco. */
    const printServer = (proc, text) => {
      if (isVisible(proc)) {
        print(text);
        return;
      }
      proc.hidden.push(text);
      if (proc.hidden.length > HIDDEN_BUFFER_LINES) {
        proc.hidden.shift();
        proc.hiddenDropped += 1;
      }
    };

    const basePrompt = () =>
      focused === null ? "dev> " : `dev[${[...focused].join(",")}]> `;
    const refreshPrompt = () => {
      if (rl && terminal) {
        rl.setPrompt(paint(90, basePrompt()));
      }
    };

    /** Mostra o que um repo imprimiu enquanto estava oculto. */
    const replayHidden = (proc) => {
      if (proc.hidden.length === 0) return;
      const lines = proc.hidden.splice(0);
      const dropped = proc.hiddenDropped;
      proc.hiddenDropped = 0;
      const title = dropped
        ? `${proc.name}: últimas ${lines.length} linhas enquanto oculto (${dropped} mais antigas descartadas)`
        : `${proc.name}: ${lines.length} linha${lines.length === 1 ? "" : "s"} enquanto oculto`;
      block(title, () => lines.forEach((l) => print(l)));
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

    /**
     * Detecção de host: uma consulta ao SO por vez para o hub todo, juntando os
     * servidores que pediram. Durante o boot, cada linha de log pede consulta
     * (no máximo uma a cada `throttleMs`, mais uma final `idleMs` depois do
     * último log); o servidor sai do boot quando as portas repetem em duas
     * consultas seguidas ou passa `bootWindowMs`. O `ls` consulta na hora.
     */
    const hostScan = {
      /** @type {Set<any>} */ wanted: new Set(),
      /** @type {Promise<void>} */ chain: Promise.resolve(),
      lastAt: 0,
      /** @type {NodeJS.Timeout | null} */ timer: null,
      /** @type {NodeJS.Timeout | null} */ idleTimer: null,
    };

    const applyHosts = (proc, ports) => {
      const cfg = proc.hostConfig ?? {};
      const ignore = new Set((cfg.ignore ?? []).map(Number));
      proc.hosts = ports
        .filter((hp) => !ignore.has(hp.port))
        .map((hp) => ({
          url: `http://${hp.host}:${hp.port}`,
          label: cfg.labels?.[hp.port] ?? null,
          port: hp.port,
        }));
      if (proc.hosts.length && !proc.ready) {
        proc.ready = true;
        const list = proc.hosts.map((h) => (h.label ? `${h.label} ${h.url}` : h.url));
        ok(`${proc.name} no ar em ${list.join(", ")}.`);
      }
      if (!proc.bootDone) {
        const key = proc.hosts.map((h) => h.port).join(",");
        const stable = key !== "" && key === proc.lastPorts;
        if (stable || Date.now() - proc.startedAt > hostTimings.bootWindowMs) proc.bootDone = true;
        proc.lastPorts = key;
      }
    };

    /** Consulta já os servidores dados (rodando), em fila com as outras. */
    const scanHosts = (list) => {
      const run = async () => {
        const targets = list
          .filter((p) => p.child)
          .map((p) => ({ proc: p, child: p.child }));
        if (targets.length === 0) return;
        hostScan.lastAt = Date.now();
        let result = new Map();
        try {
          result = await probeServers(targets.map((t) => t.child.pid));
        } catch {
          result = new Map();
        }
        for (const { proc, child } of targets) {
          if (proc.child === child) applyHosts(proc, result.get(child.pid) ?? []);
        }
      };
      hostScan.chain = hostScan.chain.then(run, run);
      return hostScan.chain;
    };

    const scheduleHostScan = () => {
      if (hostScan.timer) return;
      const wait = Math.max(0, hostScan.lastAt + hostTimings.throttleMs - Date.now());
      hostScan.timer = setTimeout(() => {
        hostScan.timer = null;
        const list = [...hostScan.wanted];
        hostScan.wanted.clear();
        scanHosts(list).then(() => {
          if (hostScan.wanted.size) scheduleHostScan();
        });
      }, wait);
      hostScan.timer.unref?.();
    };

    const requestHostScan = (proc) => {
      if (proc.bootDone || !proc.child) return;
      if (Date.now() - proc.startedAt > hostTimings.bootWindowMs) {
        proc.bootDone = true;
        return;
      }
      hostScan.wanted.add(proc);
      scheduleHostScan();
      // Depois do último log ainda pode abrir porta: uma consulta final.
      if (hostScan.idleTimer) clearTimeout(hostScan.idleTimer);
      hostScan.idleTimer = setTimeout(() => {
        hostScan.idleTimer = null;
        scanHosts(procs.filter((p) => p.child && !p.bootDone));
      }, hostTimings.idleMs);
      hostScan.idleTimer.unref?.();
    };

    const start = (proc) => {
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
      proc.hosts = [];
      proc.ready = false;
      proc.bootDone = false;
      proc.lastPorts = null;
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
        printServer(proc, `${proc.prefix} ${line}`);
        // O log não é lido para achar host: só avisa que vale olhar as portas.
        requestHostScan(proc);
      };
      const out = createLineSplitter(emit);
      const err = createLineSplitter(emit);
      child.stdout?.on("data", (c) => out.push(c));
      child.stderr?.on("data", (c) => err.push(c));
      child.on("error", (e) => {
        fail(`${proc.name}: falha ao iniciar (${e.message}).`);
      });
      child.on("close", (code, signal) => {
        proc.bootDone = true;
        proc.hosts = [];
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

        if (proc.restartAfterStop && !shuttingDown) {
          proc.restartAfterStop = false;
          start(proc);
          return;
        }
        proc.restartAfterStop = false;

        if (
          exitWhenAllStopped &&
          !shuttingDown &&
          procs.every((p) => !p.child)
        ) {
          finish(false);
        }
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
    const runTask = (target, command, extraEnv = {}) =>
      new Promise((done) => {
        const child = spawn(command, {
          cwd: target.cwd,
          env: { ...target.env, ...extraEnv },
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
        tasks.add(child);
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
          tasks.delete(child);
          done(code ?? 1);
        });
      });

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

    /**
     * Depois do yarn: roda o install de módulos nativos que ficaram sem
     * binário (o yarn v1 apaga o build/ do canvas ao recopiar do cache).
     * Falha aqui só avisa; o yarn em si passou.
     * @param {{ name: string, cwd: string, env: NodeJS.ProcessEnv, prefix: string }} target
     */
    const repairNativeModules = async (target) => {
      const broken = ops?.nativeRepairs?.(target.name) ?? [];
      for (const b of broken) {
        if (shuttingDown) return;
        act(`${target.name}: ${b.pkg} ficou sem binário nativo, rodando o install dele…`);
        const env = withPrependedPathSegment(target.env, b.binDir);
        const code = await runTask({ ...target, cwd: b.cwd, env }, b.command);
        if (code === 0) ok(`${target.name}: ${b.pkg} reconstruído.`);
        else warn(`${target.name}: install de ${b.pkg} falhou (código ${code}).`);
      }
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
        await repairNativeModules(target);
        ops?.markInstalled?.(name);
        ok(`${name}: dependências instaladas.`);
      }
    };

    /**
     * @param {any} proc
     * @param {{ restartIfCrashed?: boolean }} [opts] depois de um pull que
     *   quebrou o servidor por falta de dependência, sobe de novo mesmo se caiu.
     */
    const install = async (proc, { restartIfCrashed = false } = {}) => {
      const command = ops?.installCommand(proc.name) ?? null;
      if (!command) {
        warn(`${proc.name}: sem package.json (Deno?), pulando install.`);
        return;
      }
      proc.busy = true;
      proc.activity = "instalando";
      try {
        const wasRunning = Boolean(proc.child) || (restartIfCrashed && proc.crashed);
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
        await repairNativeModules(proc);
        if (shuttingDown) return;
        ops?.markInstalled?.(proc.name);
        ok(`${proc.name}: dependências instaladas.`);
        if (wasRunning) start(proc);
      } finally {
        proc.busy = false;
        proc.activity = null;
      }
    };

    /** Suítes de teste em paralelo (CI=1), sem parar os servidores. @param {string[]} repos */
    const runTests = async (repos) => {
      const runs = [];
      for (const name of repos) {
        const command = ops?.testCommand?.(name) ?? null;
        const target = taskTarget(name);
        if (!command || !target) {
          warn(`${name}: sem suíte de testes, pulando.`);
          continue;
        }
        act(`${name}: ${command}`);
        runs.push(runTask(target, command, { CI: "1" }).then((code) => ({ name, code })));
      }
      const results = await Promise.all(runs);
      if (shuttingDown) return;
      results.forEach(({ name, code }) =>
        code === 0 ? ok(`${name}: testes passaram.`) : fail(`${name}: testes falharam (código ${code}).`),
      );
    };

    /** Dá um tick para o aviso aparecer antes de uma operação síncrona de git. */
    const yieldToOutput = () => new Promise((r) => setTimeout(r, 0));

    /**
     * Depois de pull/switch/sync: instala onde package.json/lockfile mudou
     * (para o servidor, roda o yarn e sobe de novo), como um "install" manual.
     * @param {string[] | undefined} changed
     */
    const installChangedDependencies = async (changed) => {
      if (!changed?.length || shuttingDown) return;
      act(`dependências mudaram em ${changed.join(", ")}: instalando…`);
      for (const name of changed) {
        if (shuttingDown) break;
        const proc = byName.get(name);
        if (proc) await install(proc, { restartIfCrashed: true });
        else await installOutside(name);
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
        action === "install" || action === "test"
          ? ops?.packageRepos?.()
          : ops?.gitRepos?.();
      return list ?? names;
    };

    /**
     * Mesmos comandos do hub fora do dev (`yarn install`, `yarn sync`…).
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

      // Repos primeiro, depois branch (ou nova + origem): "sync core main".
      const trailing = TRAILING_ARGS[action] ?? [];
      const split = args.length - trailing.length;
      const params = trailing.length ? args.slice(Math.max(split, 0)) : [];
      let targets = trailing.length ? args.slice(0, Math.max(split, 0)) : args;
      if (
        pickRepos &&
        params.length === trailing.length &&
        NEEDS_TARGETS.has(action) &&
        targets.length === 0
      ) {
        // Só os do dev; repo de fora continua valendo pelo nome ("install mailer").
        if (names.length === 0) {
          warn(`Nenhum repo no dev. Use: ${action} ${["<repo...>", ...trailing].join(" ")}.`);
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
      if (params.length < trailing.length || (NEEDS_TARGETS.has(action) && targets.length === 0)) {
        warn(`Uso: ${action} ${["<repo...>", ...trailing].join(" ")} ("all" = repos do dev).`);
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

      opRunning = [action, ...matched, ...params].join(" ");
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
        if (action === "test") {
          await runTests(matched);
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
          } else if (action === "open") result = ops.open?.(matched, log);
        });
        await installChangedDependencies(result?.depsChanged);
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
          warn(`${name}: install em andamento, aguarde.`);
          continue;
        }
        act(`removendo ${name} do dev…`);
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

    /** Status completo (processo, git, deps) no próprio terminal. */
    const printStatus = () => {
      const snap = snapshot();
      const infos = new Map(
        procs.map((p) => {
          try {
            return [p.name, repoInfo(p.cwd)];
          } catch {
            return [p.name, null];
          }
        }),
      );
      formatStatusLines(snap, infos, {
        color,
        now: Date.now(),
        bootWindowMs: hostTimings.bootWindowMs,
      }).forEach((l) => print(l));
    };

    const shutdown = async () => {
      if (shuttingDown) {
        warn("forçando encerramento…");
        procs.forEach((p) => p.child && killProcessTree(p.child.pid, { force: true }));
        return;
      }
      shuttingDown = true;
      act("parando todos os servidores…");
      tasks.forEach((t) => killProcessTree(t.pid));
      await Promise.all(procs.map((p) => stop(p)));
      finish(true);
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
          // Portas consultadas na hora: mostra o que está aberto agora.
          scanHosts(procs.filter((p) => p.child)).then(
            () => block("Status dos Servidores", printStatus),
            () => block("Status dos Servidores", printStatus),
          );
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
        case "quit":
          shutdown();
          return;
        case "branches":
          if (!ops) warn('"branches" não está disponível aqui.');
          else {
            const { matched, errors } = resolveRepoTargets(
              targets.length ? targets : ["all"],
              poolFor("branches"),
            );
            errors.forEach((e) => warn(e));
            if (matched.length) {
              block("branches", () => ops.branches(matched, (l) => print(`  ${l}`)));
            }
          }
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
          warn(`${name}: install em andamento, aguarde.`);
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
      shutdown();
    };
    const onExit = () => {
      procs.forEach(
        (p) => p.child && killProcessTree(p.child.pid, { force: true, sync: true }),
      );
      tasks.forEach((t) => killProcessTree(t.pid, { force: true, sync: true }));
    };

    const finish = (interrupted) => {
      if (finished) return;
      finished = true;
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

    /** @param {string[]} [history] histórico do prompt anterior, ao reabrir */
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
      menuOpen = true;
      try {
        return await pickRepos(candidates, message, pickOpts);
      } catch {
        return null;
      } finally {
        menuOpen = false;
        const lines = held.splice(0);
        const dropped = heldDropped;
        heldDropped = 0;
        if (dropped) info(`${dropped} linhas de log descartadas enquanto o menu estava aberto.`);
        lines.forEach((l) => print(l));
        if (rl && terminal && lines.length === 0 && !dropped) rl.prompt();
      }
    };

    /** Tab: comandos na primeira palavra, repos depois. @param {string} line */
    const completer = (line) => {
      const tokens = line.split(/\s+/);
      const last = tokens[tokens.length - 1] ?? "";
      const pool =
        tokens.length <= 1
          ? Object.keys(COMMAND_ALIASES)
          : COMMAND_ALIASES[tokens[0].toLowerCase()] === "add"
            ? addable()
            : REPO_OPS.has(COMMAND_ALIASES[tokens[0].toLowerCase()]) ||
                COMMAND_ALIASES[tokens[0].toLowerCase()] === "branches"
              ? [...new Set([...names, ...poolFor(COMMAND_ALIASES[tokens[0].toLowerCase()]), "all"])]
              : [...names, "all"];
      const hits = pool.filter((c) => c.startsWith(last));
      return [hits.length ? hits : pool, last];
    };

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
      if (!finished && terminal) shutdown();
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
 *   nativeRepairs?: (repo: string) => import("./native.mjs").NativeRepair[],
 *   branches: (repos: string[], log: (line: string) => void) => unknown,
 *   pull: (repos: string[], log: (line: string) => void) => RepoOpResult,
 *   checkout: (branch: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   sync: (branch: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   createBranch?: (newBranch: string, source: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   open?: (repos: string[], log: (line: string) => void) => unknown,
 *   testCommand?: (repo: string) => string | null,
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
 * Roda uma operação git (pull, switch, sync) e diz quais repos precisam de
 * install: os em que ela mudou arquivos de dependência e os que já estavam
 * com dependências desatualizadas (o mesmo "deps mudaram" do `ls`, ex.: um
 * pull anterior que ninguém instalou). Usado no dev e fora dele, para os dois
 * instalarem igual.
 *
 * @template {object} T
 * @param {string[]} repos
 * @param {string} root
 * @param {() => T} fn
 * @returns {T & { depsChanged: string[] }}
 */
export function trackDependencyChanges(repos, root, fn) {
  const before = new Map(repos.map((n) => [n, headOf(path.join(root, n))]));
  const result = fn();
  const changed = new Set(reposWithDependencyChanges(before, root));
  const depsChanged = repos.filter(
    (n) => changed.has(n) || dependencyState(path.join(root, n)) === "stale",
  );
  return { ...result, depsChanged };
}

/**
 * Operações de repo que o supervisor expõe: as mesmas funções dos comandos
 * do hub (`yarn install`, `yarn sync`…), com saída no terminal do dev.
 *
 * @param {string} root
 * @param {{ nodeVersionByRepo: Record<string, string>, ignore?: string[], testCommandByRepo?: Record<string, string> }} [config]
 * @returns {RepoOps}
 */
export function buildRepoOps(root = ROOT, config = { nodeVersionByRepo: {}, ignore: [] }) {
  /** @param {string[]} repos @param {() => RepoOpResult} fn */
  const trackDeps = (repos, fn) => trackDependencyChanges(repos, root, fn);
  return {
    installCommand: (repo) =>
      reposNeedingYarnInstall([repo], root).length > 0 ? "yarn" : null,
    markInstalled: (repo) => markDependenciesInstalled(path.join(root, repo)),
    nativeRepairs: (repo) => brokenNativeModules(path.join(root, repo)),
    branches: (repos, log) => listBranches({ repos, reposRoot: root, log }),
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
    open: (repos, log) => {
      const r = activateRepos(repos, root);
      log(`Source Control: ${r.activated.join(", ") || "nenhum"} (lista substituída).`);
      if (r.skipped.length) log(`ignorados (não são git): ${r.skipped.join(", ")}`);
      if (r.failed.length) log(`falharam: ${r.failed.join(", ")}`);
      log("Repos removidos da lista só somem do painel após Reload Window.");
      return r;
    },
    testCommand: (repo) => resolveTestCommand(repo, config, root),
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
    hostTimings: config.hostDetection,
    ...opts,
  });
}
