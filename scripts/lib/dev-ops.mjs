import path from "node:path";
import { buildParallelCommands } from "./run.mjs";
import { ROOT } from "./root.mjs";
import {
  ensureDenoAvailable,
  reposNeedingYarnInstall,
  resolveDevCommand,
} from "./dev.mjs";
import { discoverPackageRepos, discoverWorkspaceRepos } from "./config.mjs";
import { markDependenciesInstalled } from "./dev-status.mjs";
import {
  checkoutRepos,
  discoverGitRepos,
  pullRepos,
  runGit,
} from "./git.mjs";
import { superviseCommands } from "./supervisor.mjs";

/** Arquivos que, se mudarem num pull/checkout, pedem `install` ou reinício (Deno). */
const DEPENDENCY_FILES = [
  "package.json",
  "yarn.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "deno.json",
  "deno.lock",
];

/**
 * @typedef {{ okCount: number, errorCount: number, skippedCount: number, depsChanged?: string[] }} RepoOpResult
 * @typedef {{
 *   installCommand: (repo: string) => string | null,
 *   markInstalled?: (repo: string) => void,
 *   pull: (repos: string[], log: (line: string) => void) => RepoOpResult,
 *   checkout: (branch: string, repos: string[], log: (line: string) => void) => RepoOpResult,
 *   taskTarget?: (repo: string) => { name: string, cwd: string, env: NodeJS.ProcessEnv } | null,
 *   gitRepos?: () => string[],
 *   packageRepos?: () => string[],
 * }} RepoOps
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
function buildDevCatalog(config, root = ROOT) {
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
