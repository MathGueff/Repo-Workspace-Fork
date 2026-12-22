import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { ROOT } from "./root.mjs";

const DEFAULT_GIT_IGNORE = new Set([
  "node_modules",
  ".git",
  ".tools",
  ".cursor",
  ".docs",
  ".doc",
  ".issues",
  ".reviews",
  "scripts",
  "tests",
]);

/**
 * @param {string} repoPath
 * @param {string[]} args
 */
export function runGit(repoPath, args) {
  const result = spawnSync("git", ["-C", repoPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  const text = [result.stdout, result.stderr].filter(Boolean).join("").trim();
  return {
    exitCode: result.status ?? 1,
    text,
  };
}

/**
 * Executa comando git de forma assíncrona sem bloquear o event loop.
 *
 * @param {string} repoPath
 * @param {string[]} args
 * @returns {Promise<{ exitCode: number, text: string }>}
 */
export function runGitAsync(repoPath, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", repoPath, ...args],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
      (error, stdout, stderr) => {
        const text = [stdout, stderr].filter(Boolean).join("").trim();
        const exitCode =
          error && typeof error.code === "number"
            ? error.code
            : error
              ? 1
              : 0;
        resolve({ exitCode, text });
      },
    );
  });
}

export function isGitRepo(repoPath) {
  return existsSync(repoPath) && existsSync(join(repoPath, ".git"));
}

/**
 * Pastas irmãs com `.git` sob a raiz.
 * @param {string} [reposRoot]
 * @param {Iterable<string>} [extraIgnore]
 * @returns {string[]}
 */
export function discoverGitRepos(reposRoot = ROOT, extraIgnore = []) {
  if (!existsSync(reposRoot)) return [];

  const ignore = new Set([...DEFAULT_GIT_IGNORE, ...extraIgnore]);

  return readdirSync(reposRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !ignore.has(d.name))
    .map((d) => d.name)
    .filter((name) => isGitRepo(join(reposRoot, name)))
    .sort((a, b) => a.localeCompare(b));
}

export function localBranchExists(repoPath, branch) {
  return (
    runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
      .exitCode === 0
  );
}

export function remoteBranchExists(repoPath, branch) {
  return (
    runGit(repoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${branch}`,
    ]).exitCode === 0
  );
}

export function currentBranchName(repoPath) {
  const current = runGit(repoPath, ["branch", "--show-current"]);
  return current.text || "(detached)";
}

/**
 * Lista cada repo com a branch atual. Somente leitura.
 * @param {{ repos: string[], reposRoot?: string, log?: (line: string) => void }} options
 * @returns {{ name: string, branch: string }[]}
 */
export function listBranches({ repos, reposRoot = ROOT, log = console.log }) {
  const rows = repos.map((name) => ({
    name,
    branch: currentBranchName(join(reposRoot, name)),
  }));
  const width = Math.max(0, ...rows.map((r) => r.name.length));
  for (const { name, branch } of rows) {
    log(`${name.padEnd(width)}  ${branch}`);
  }
  return rows;
}

/**
 * @param {{ branch: string, repos: string[], reposRoot?: string, log?: (line: string) => void }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
export function checkoutRepos({
  branch,
  repos,
  reposRoot = ROOT,
  log = console.log,
}) {
  let okCount = 0;
  let errorCount = 0;
  let skippedCount = 0;

  for (const name of repos) {
    const repoPath = join(reposRoot, name);
    const prefix = `[${name}]`;

    if (!existsSync(repoPath)) {
      log(`${prefix} erro: pasta não encontrada (${repoPath})`);
      errorCount++;
      continue;
    }

    if (!isGitRepo(repoPath)) {
      log(`${prefix} erro: não é um repositório git`);
      errorCount++;
      continue;
    }

    const status = runGit(repoPath, ["status", "--porcelain"]);
    if (status.exitCode !== 0) {
      log(`${prefix} erro: falha ao ler status (${status.text})`);
      errorCount++;
      continue;
    }
    if (status.text !== "") {
      log(`${prefix} pulado: working tree sujo`);
      skippedCount++;
      continue;
    }

    const fromBranch = currentBranchName(repoPath);

    if (fromBranch === branch) {
      log(`${prefix} ok: já em ${branch}`);
      okCount++;
      continue;
    }

    let switchResult;
    if (localBranchExists(repoPath, branch)) {
      switchResult = runGit(repoPath, ["switch", branch]);
    } else if (remoteBranchExists(repoPath, branch)) {
      switchResult = runGit(repoPath, ["switch", "--track", `origin/${branch}`]);
    } else {
      log(
        `${prefix} erro: branch '${branch}' não encontrada (local nem origin/${branch})`,
      );
      errorCount++;
      continue;
    }

    if (switchResult.exitCode !== 0) {
      const reason = switchResult.text || `exit ${switchResult.exitCode}`;
      log(`${prefix} erro: falha no switch (${reason})`);
      errorCount++;
      continue;
    }

    log(`${prefix} ok: ${fromBranch} -> ${branch}`);
    okCount++;
  }

  log("");
  log(`Resumo: ${okCount} ok, ${errorCount} erro, ${skippedCount} pulado`);

  return {
    okCount,
    errorCount,
    skippedCount,
    exitCode: errorCount + skippedCount > 0 ? 1 : 0,
  };
}

/**
 * `git fetch` + `git pull --ff-only` na branch atual de cada clone.
 * Working tree sujo ou detached HEAD → pulado (sem stash/merge/force).
 *
 * @param {{ repos: string[], reposRoot?: string, log?: (line: string) => void }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
export function pullRepos({ repos, reposRoot = ROOT, log = console.log }) {
  let okCount = 0;
  let errorCount = 0;
  let skippedCount = 0;

  for (const name of repos) {
    const repoPath = join(reposRoot, name);
    const prefix = `[${name}]`;

    if (!existsSync(repoPath)) {
      log(`${prefix} erro: pasta não encontrada (${repoPath})`);
      errorCount++;
      continue;
    }

    if (!isGitRepo(repoPath)) {
      log(`${prefix} erro: não é um repositório git`);
      errorCount++;
      continue;
    }

    const status = runGit(repoPath, ["status", "--porcelain"]);
    if (status.exitCode !== 0) {
      log(`${prefix} erro: falha ao ler status (${status.text})`);
      errorCount++;
      continue;
    }
    if (status.text !== "") {
      log(`${prefix} pulado: working tree sujo`);
      skippedCount++;
      continue;
    }

    const branch = currentBranchName(repoPath);
    if (!branch || branch === "(detached)") {
      log(`${prefix} pulado: HEAD detached`);
      skippedCount++;
      continue;
    }

    const fetchResult = runGit(repoPath, ["fetch", "origin"]);
    if (fetchResult.exitCode !== 0) {
      const reason = fetchResult.text || `exit ${fetchResult.exitCode}`;
      log(`${prefix} erro: falha no fetch (${reason})`);
      errorCount++;
      continue;
    }

    const pullResult = runGit(repoPath, ["pull", "--ff-only"]);
    if (pullResult.exitCode !== 0) {
      const reason = pullResult.text || `exit ${pullResult.exitCode}`;
      log(`${prefix} erro: falha no pull --ff-only (${reason})`);
      errorCount++;
      continue;
    }

    const detail = pullResult.text || "Already up to date.";
    log(`${prefix} ok: ${branch} — ${detail.split("\n")[0]}`);
    okCount++;
  }

  log("");
  log(`Resumo: ${okCount} ok, ${errorCount} erro, ${skippedCount} pulado`);

  return {
    okCount,
    errorCount,
    skippedCount,
    exitCode: errorCount + skippedCount > 0 ? 1 : 0,
  };
}

/**
 * Fetch + switch para `branch` + pull --ff-only (um passo por repo).
 * Working tree sujo → pulado (sem stash/merge/force).
 *
 * @param {{ branch: string, repos: string[], reposRoot?: string, log?: (line: string) => void }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
export function syncRepos({
  branch,
  repos,
  reposRoot = ROOT,
  log = console.log,
}) {
  let okCount = 0;
  let errorCount = 0;
  let skippedCount = 0;

  for (const name of repos) {
    const repoPath = join(reposRoot, name);
    const prefix = `[${name}]`;

    if (!existsSync(repoPath)) {
      log(`${prefix} erro: pasta não encontrada (${repoPath})`);
      errorCount++;
      continue;
    }

    if (!isGitRepo(repoPath)) {
      log(`${prefix} erro: não é um repositório git`);
      errorCount++;
      continue;
    }

    const status = runGit(repoPath, ["status", "--porcelain"]);
    if (status.exitCode !== 0) {
      log(`${prefix} erro: falha ao ler status (${status.text})`);
      errorCount++;
      continue;
    }
    if (status.text !== "") {
      log(`${prefix} pulado: working tree sujo`);
      skippedCount++;
      continue;
    }

    const fromBranch = currentBranchName(repoPath);

    const fetchResult = runGit(repoPath, ["fetch", "origin"]);
    if (fetchResult.exitCode !== 0) {
      const reason = fetchResult.text || `exit ${fetchResult.exitCode}`;
      log(`${prefix} erro: falha no fetch (${reason})`);
      errorCount++;
      continue;
    }

    if (fromBranch !== branch) {
      let switchResult;
      if (localBranchExists(repoPath, branch)) {
        switchResult = runGit(repoPath, ["switch", branch]);
      } else if (remoteBranchExists(repoPath, branch)) {
        switchResult = runGit(repoPath, [
          "switch",
          "--track",
          `origin/${branch}`,
        ]);
      } else {
        log(
          `${prefix} erro: branch '${branch}' não encontrada (local nem origin/${branch})`,
        );
        errorCount++;
        continue;
      }

      if (switchResult.exitCode !== 0) {
        const reason = switchResult.text || `exit ${switchResult.exitCode}`;
        log(`${prefix} erro: falha no switch (${reason})`);
        errorCount++;
        continue;
      }
    }

    const pullResult = runGit(repoPath, ["pull", "--ff-only"]);
    if (pullResult.exitCode !== 0) {
      const reason = pullResult.text || `exit ${pullResult.exitCode}`;
      log(`${prefix} erro: falha no pull --ff-only (${reason})`);
      errorCount++;
      continue;
    }

    const detail = pullResult.text || "Already up to date.";
    const switchPart =
      fromBranch === branch ? `já em ${branch}` : `${fromBranch} -> ${branch}`;
    log(`${prefix} ok: ${switchPart} — ${detail.split("\n")[0]}`);
    okCount++;
  }

  log("");
  log(`Resumo: ${okCount} ok, ${errorCount} erro, ${skippedCount} pulado`);

  return {
    okCount,
    errorCount,
    skippedCount,
    exitCode: errorCount + skippedCount > 0 ? 1 : 0,
  };
}

/**
 * Cria e faz checkout de `newBranch` a partir de `sourceBranch` em cada clone.
 * Faz fetch e parte de `origin/<origem>`, exceto se a local já contém o remoto.
 * Working tree sujo → pulado. Nova branch já existente localmente → erro.
 *
 * @param {{ newBranch: string, sourceBranch: string, repos: string[], reposRoot?: string, log?: (line: string) => void }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
export function createBranchRepos({
  newBranch,
  sourceBranch,
  repos,
  reposRoot = ROOT,
  log = console.log,
}) {
  let okCount = 0;
  let errorCount = 0;
  let skippedCount = 0;

  for (const name of repos) {
    const repoPath = join(reposRoot, name);
    const prefix = `[${name}]`;

    if (!existsSync(repoPath)) {
      log(`${prefix} erro: pasta não encontrada (${repoPath})`);
      errorCount++;
      continue;
    }

    if (!isGitRepo(repoPath)) {
      log(`${prefix} erro: não é um repositório git`);
      errorCount++;
      continue;
    }

    const status = runGit(repoPath, ["status", "--porcelain"]);
    if (status.exitCode !== 0) {
      log(`${prefix} erro: falha ao ler status (${status.text})`);
      errorCount++;
      continue;
    }
    if (status.text !== "") {
      log(`${prefix} pulado: working tree sujo`);
      skippedCount++;
      continue;
    }

    if (localBranchExists(repoPath, newBranch)) {
      log(`${prefix} erro: branch '${newBranch}' já existe localmente`);
      errorCount++;
      continue;
    }

    const remotes = runGit(repoPath, ["remote"]);
    const hasOrigin =
      remotes.exitCode === 0 &&
      remotes.text
        .split("\n")
        .map((line) => line.trim())
        .includes("origin");

    if (hasOrigin) {
      const fetchResult = runGit(repoPath, ["fetch", "origin"]);
      if (fetchResult.exitCode !== 0) {
        const reason = fetchResult.text || `exit ${fetchResult.exitCode}`;
        log(`${prefix} erro: falha no fetch (${reason})`);
        errorCount++;
        continue;
      }
    }

    // Prefere origin/<origem> (recém-buscada) para não partir de uma local
    // desatualizada; usa a local só se ela já contém o remoto (commits não enviados).
    const hasLocal = localBranchExists(repoPath, sourceBranch);
    const hasRemote = hasOrigin && remoteBranchExists(repoPath, sourceBranch);

    /** @type {string | null} */
    let startPoint = null;
    if (hasRemote) {
      const localContainsRemote =
        hasLocal &&
        runGit(repoPath, [
          "merge-base",
          "--is-ancestor",
          `origin/${sourceBranch}`,
          sourceBranch,
        ]).exitCode === 0;
      startPoint = localContainsRemote ? sourceBranch : `origin/${sourceBranch}`;
    } else if (hasLocal) {
      startPoint = sourceBranch;
    }

    if (!startPoint) {
      log(
        `${prefix} erro: branch de origem '${sourceBranch}' não encontrada (local nem origin/${sourceBranch})`,
      );
      errorCount++;
      continue;
    }

    const createResult = runGit(repoPath, [
      "switch",
      "--no-track",
      "-c",
      newBranch,
      startPoint,
    ]);
    if (createResult.exitCode !== 0) {
      const reason = createResult.text || `exit ${createResult.exitCode}`;
      log(`${prefix} erro: falha ao criar branch (${reason})`);
      errorCount++;
      continue;
    }

    log(`${prefix} ok: ${newBranch} ← ${startPoint}`);
    okCount++;
  }

  log("");
  log(`Resumo: ${okCount} ok, ${errorCount} erro, ${skippedCount} pulado`);

  return {
    okCount,
    errorCount,
    skippedCount,
    exitCode: errorCount + skippedCount > 0 ? 1 : 0,
  };
}
