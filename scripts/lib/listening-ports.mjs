import { execFile } from "node:child_process";
import {
  inspectorPort,
  mapProcessOwners,
  parseProcessTable,
  watcherStates,
} from "./process-watchers.mjs";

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
 *   watcher: import("./process-watchers.mjs").WatcherState,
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
    const owners = mapProcessOwners(roots, table);

    for (const [root, state] of watcherStates(roots, table, owners)) {
      const entry = result.get(root);
      if (entry) entry.watcher = state;
    }

    for (const l of open) {
      const owner = owners.get(l.pid);
      if (owner === undefined) continue;
      const debugPort = inspectorPort(table.get(l.pid)?.command ?? "");
      if (debugPort !== null && l.port === debugPort) continue;
      result.get(owner).listening = true;
    }

    return result;
  };
}
