import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { runGit } from "./git.mjs";
import { DEFAULT_HOST_DETECTION } from "./listening-ports.mjs";

/**
 * Status do `ls` do supervisor do `yarn dev`: junta o retrato dos processos
 * com o estado git e de dependências de cada repo.
 */

/** Arquivo que o dev grava em node_modules depois de um `install` com sucesso. */
export const DEPS_MARKER = ".agx-deps-hash";

/** Lockfile → marcador que o gerenciador grava em node_modules ao instalar. */
const LOCK_MARKERS = [
  ["yarn.lock", ".yarn-integrity"],
  ["package-lock.json", ".package-lock.json"],
  ["pnpm-lock.yaml", ".modules.yaml"],
];

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "resolutions",
];

/** Folga de mtime: o lockfile e o marcador podem ser gravados no mesmo install. */
const MTIME_SLACK_MS = 2000;

/**
 * @typedef {{
 *   name: string, cwd: string,
 *   status: "running" | "stopping" | "stopped",
 *   pid: number | null,
 *   startedAt: number | null,
 *   restarts: number,
 *   lastExit: { text: string, at: number, crashed: boolean } | null,
 *   branchAtStart: string | null,
 *   activity: string | null,
 *   hidden: boolean,
 *   hosts?: Array<{ url: string, label: string | null }>,
 *   ready?: boolean,
 *   watcherIdle?: boolean,
 *   lastError?: string | null,
 * }} RepoSnapshot
 * @typedef {{ repos: RepoSnapshot[], addable: string[] }} StatusSnapshot
 * @typedef {"ok" | "stale" | "missing" | "unknown" | "n/a"} DepsState
 * @typedef {{
 *   branch: string | null,
 *   ahead: number, behind: number, hasUpstream: boolean,
 *   dirty: number,
 *   deps: DepsState,
 * }} RepoInfo
 */

/** @param {string} file */
const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** @param {string} file */
const mtimeOf = (file) => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
};

/**
 * Impressão digital das dependências: campos de dependência do package.json
 * + conteúdo do lockfile. Ignora mudanças de script/versão do package.json.
 *
 * @param {string} cwd
 * @returns {string | null} null sem package.json
 */
export function dependencyFingerprint(cwd) {
  const pkgText = readText(path.join(cwd, "package.json"));
  if (pkgText === null) return null;
  let deps = {};
  try {
    const pkg = JSON.parse(pkgText);
    deps = Object.fromEntries(DEP_FIELDS.map((f) => [f, pkg[f] ?? null]));
  } catch {
    deps = { raw: pkgText };
  }
  const hash = crypto.createHash("sha1").update(JSON.stringify(deps));
  for (const [lock] of LOCK_MARKERS) {
    const text = readText(path.join(cwd, lock));
    if (text !== null) {
      hash.update(`\0${lock}\0${text}`);
      break;
    }
  }
  return hash.digest("hex");
}

/**
 * Dependências instaladas batem com o lockfile?
 *
 * - `ok`: o dev instalou esta mesma versão, ou o gerenciador instalou depois
 *   da última mudança do lockfile;
 * - `stale`: o lockfile mudou depois do último install;
 * - `missing`: sem node_modules;
 * - `unknown`: sem como saber (nenhum marcador);
 * - `n/a`: sem package.json (ex.: Deno).
 *
 * @param {string} cwd
 * @returns {DepsState}
 */
export function dependencyState(cwd) {
  const fingerprint = dependencyFingerprint(cwd);
  if (fingerprint === null) return "n/a";
  const modules = path.join(cwd, "node_modules");
  if (!fs.existsSync(modules)) return "missing";

  const ours = readText(path.join(modules, DEPS_MARKER))?.trim() ?? null;
  if (ours === fingerprint) return "ok";

  for (const [lock, marker] of LOCK_MARKERS) {
    const lockTime = mtimeOf(path.join(cwd, lock));
    if (lockTime === null) continue;
    const markerTime = mtimeOf(path.join(modules, marker));
    if (markerTime === null) break;
    return lockTime <= markerTime + MTIME_SLACK_MS ? "ok" : "stale";
  }
  return ours === null ? "unknown" : "stale";
}

/**
 * Registra que as dependências atuais foram instaladas (chamado depois de um
 * `install` com sucesso no dev). Assim um checkout que volta para o mesmo
 * lockfile não acusa install pendente.
 *
 * @param {string} cwd
 */
export function markDependenciesInstalled(cwd) {
  const fingerprint = dependencyFingerprint(cwd);
  const modules = path.join(cwd, "node_modules");
  if (fingerprint === null || !fs.existsSync(modules)) return;
  try {
    fs.writeFileSync(path.join(modules, DEPS_MARKER), `${fingerprint}\n`);
  } catch {
    /* sem permissão: segue no modo por mtime */
  }
}

/**
 * Branch atual (ou hash curto em HEAD destacado).
 * Retorna null se a pasta não tiver seu próprio `.git` (evita herdar o repo pai).
 * @param {string} cwd
 * @returns {string | null}
 */
export function currentBranch(cwd) {
  if (!fs.existsSync(path.join(cwd, ".git"))) return null;
  const r = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (r.exitCode !== 0) return null;
  if (r.text !== "HEAD") return r.text;
  const sha = runGit(cwd, ["rev-parse", "--short", "HEAD"]);
  return sha.exitCode === 0 ? `(${sha.text})` : null;
}

/**
 * Git e dependências de um repo. Não faz fetch: atrás/à frente é contra o
 * último fetch/pull.
 *
 * @param {string} cwd
 * @returns {RepoInfo}
 */
export function collectRepoInfo(cwd) {
  const branch = currentBranch(cwd);
  let ahead = 0;
  let behind = 0;
  let hasUpstream = false;
  let dirty = 0;
  if (branch !== null) {
    const ab = runGit(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
    const m = ab.exitCode === 0 ? /^(\d+)\s+(\d+)$/.exec(ab.text) : null;
    if (m) {
      hasUpstream = true;
      ahead = Number(m[1]);
      behind = Number(m[2]);
    }
    const st = runGit(cwd, ["status", "--porcelain"]);
    if (st.exitCode === 0 && st.text !== "") dirty = st.text.split("\n").length;
  }
  return { branch, ahead, behind, hasUpstream, dirty, deps: dependencyState(cwd) };
}

/**
 * @param {number} ms
 * @returns {string} ex.: "45 s", "12 min", "1 h 05 min"
 */
export function formatDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

/** Remove sequências ANSI SGR (cores) antes de analisar texto de log. */
const ANSI_SGR = /\x1b\[[0-9;]*m/g;

/** Limite de caracteres exibido no `ls` para a mensagem de erro. */
const MAX_ERROR_LEN = 90;

/**
 * Extrai uma mensagem curta de erro de uma linha de log para enriquecer o `ls`
 * quando o SO confirma que a aplicação caiu ou ficou sem processo filho. Não
 * define sozinha se o servidor está com erro (evitando falso positivo em logs
 * normais da aplicação enquanto o processo segue vivo).
 *
 * @param {string} line
 * @returns {string | null}
 */
export function extractLogError(line) {
  const clean = line.replace(ANSI_SGR, "").trim();
  if (!clean) return null;
  const tsnd = /^\[ERROR\]\s+\d{2}:\d{2}:\d{2}\s+(.+)$/.exec(clean);
  const uncaught = /^(?:[A-Z][A-Za-z0-9_]*Error|ERR_[A-Z0-9_]+):\s+.+$/.exec(clean);
  const tsDiag = /^.+?\berror\s+TS\d+:\s+.+$/.exec(clean);
  const generic = /^error:\s+.+$/i.exec(clean);
  const message = (tsnd?.[1] ?? uncaught?.[0] ?? tsDiag?.[0] ?? generic?.[0])?.trim() ?? null;
  if (!message) return null;
  return message.length > MAX_ERROR_LEN ? `${message.slice(0, MAX_ERROR_LEN - 1)}…` : message;
}

/**
 * Detecta reinício automático de watchers conhecidos (`ts-node-dev`,
 * `nodemon`, `node --watch`) para limpar o erro da execução anterior.
 *
 * @param {string} line
 * @returns {boolean}
 */
export function isLogRestart(line) {
  const clean = line.replace(ANSI_SGR, "").trim();
  return (
    /^\[INFO\]\s+\d{2}:\d{2}:\d{2}\s+Restarting:/.test(clean) ||
    /^\[nodemon\]\s+restarting\b/i.test(clean) ||
    /^Restarting\s+'/.test(clean)
  );
}

/** @param {number} ms */
const clock =(ms) => new Date(ms).toTimeString().slice(0, 5);

/**
 * Linhas do status: por repo, uma linha de processo, outra de git/deps e,
 * se o servidor tem porta aberta, uma com os hosts locais.
 *
 * `bootWindowMs`: quanto tempo um servidor sem host aparece como "subindo";
 * depois vira "rodando · host não detectado" (há servidores sem porta).
 *
 * @param {StatusSnapshot} snapshot
 * @param {Map<string, RepoInfo | null>} infos
 * @param {{ color?: boolean, now?: number, bootWindowMs?: number }} [opts]
 * @returns {string[]}
 */
export function formatStatusLines(
  snapshot,
  infos,
  { color = true, now = Date.now(), bootWindowMs = DEFAULT_HOST_DETECTION.bootWindowMs } = {},
) {
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const gray = (t) => paint(90, t);
  const sep = gray(" · ");
  const width = Math.max(0, ...snapshot.repos.map((r) => r.name.length));
  const lines = [];

  snapshot.repos.forEach((r, i) => {
    // Linha em branco separa um repo do outro.
    if (i > 0) lines.push("");
    const num = `${String(i + 1).padStart(2)}. `;
    /** @type {string[]} */
    const parts = [];
    const noHosts = !r.hosts?.length;
    const watcherCrashed = r.status === "running" && Boolean(r.watcherIdle) && noHosts;
    const hostClosed = r.status === "running" && Boolean(r.ready) && noHosts;
    if (r.status === "running") {
      const duration = gray(` pid ${r.pid}${r.startedAt ? ` há ${formatDuration(now - r.startedAt)}` : ""}`);
      if (watcherCrashed) {
        parts.push(paint("1;31", "erro") + duration);
        parts.push(hostClosed ? paint(33, "host fechado") : gray("aguardando alterações"));
      } else {
        const waiting = r.ready === false;
        const booting = waiting && r.startedAt !== null && now - r.startedAt < bootWindowMs;
        parts.push((booting ? paint(33, "subindo…") : paint(32, "rodando")) + duration);
        if (waiting && !booting) parts.push(gray("host não detectado"));
        // Já teve porta e agora não tem: o app caiu, mas o processo segue vivo.
        if (hostClosed) parts.push(paint(33, "host fechado"));
      }
    } else if (r.status === "stopping") {
      parts.push(paint(33, "parando…"));
    } else if (r.lastExit?.crashed) {
      parts.push(paint("1;31", `caiu (${r.lastExit.text}) às ${clock(r.lastExit.at)}`));
    } else if (r.lastExit) {
      parts.push(paint(31, `parado às ${clock(r.lastExit.at)}`));
    } else {
      parts.push(paint(31, "parado"));
    }
    if (r.activity) parts.push(paint(33, `${r.activity}…`));
    if (r.restarts > 0) {
      parts.push(gray(`${r.restarts} reinício${r.restarts === 1 ? "" : "s"}`));
    }
    if (r.hidden) parts.push(gray("oculto pelo focus"));
    lines.push(`  ${num}${r.name.padEnd(width)}  ${parts.join(sep)}`);

    const info = infos.get(r.name);
    const indent = " ".repeat(2 + num.length);
    if (!info) {
      lines.push(`${indent}${gray("git indisponível")}`);
      return;
    }
    /** @type {string[]} */
    const detail = [];
    let branch = paint(36, info.branch ?? "?");
    if (!info.hasUpstream) branch += gray(" sem upstream");
    else {
      if (info.behind) branch += ` ${paint(33, `↓${info.behind}`)}`;
      if (info.ahead) branch += ` ${paint(36, `↑${info.ahead}`)}`;
    }
    detail.push(branch);
    if (info.dirty) {
      detail.push(paint(33, `● ${info.dirty} alterado${info.dirty === 1 ? "" : "s"}`));
    }
    if (info.deps === "stale") {
      detail.push(paint(33, `⚠ deps mudaram: rode install ${r.name}`));
    } else if (info.deps === "missing") {
      detail.push(paint(33, `⚠ sem node_modules: rode install ${r.name}`));
    }
    if (
      r.status === "running" &&
      r.branchAtStart &&
      info.branch &&
      info.branch !== r.branchAtStart
    ) {
      detail.push(paint(33, `⚠ subiu em ${r.branchAtStart}: rs ${r.name}`));
    }
    lines.push(`${indent}${detail.join(sep)}`);
    const showErrorDetail =
      Boolean(r.lastError) &&
      (watcherCrashed || hostClosed || (r.status === "stopped" && Boolean(r.lastExit?.crashed)));
    if (r.status === "running" && r.hosts?.length) {
      const hosts = r.hosts.map((h) => (h.label ? `${h.label} ` : "") + paint(4, h.url));
      lines.push(`${indent}${gray("host")} ${hosts.join(sep)}`);
    } else if (showErrorDetail) {
      lines.push(`${indent}${gray("erro")} ${paint(31, r.lastError)}`);
    }
  });

  if (snapshot.addable.length) {
    if (lines.length) lines.push("");
    lines.push(gray("  Dica: adicione novos repositórios com add <repo>"));
  }
  return lines;
}
