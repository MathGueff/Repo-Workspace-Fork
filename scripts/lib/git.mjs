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
 * @param {{ branch: string, repos: string[], reposRoot?: string }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
/**
 * @param {{ branch: string, repos: string[], reposRoot?: string, log?: (line: string) => void }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
export function checkoutRepos({ branch, repos, reposRoot = ROOT, log = console.log }) {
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
 * @param {{ repos: string[], reposRoot?: string }} options
 * @returns {{ okCount: number, errorCount: number, skippedCount: number, exitCode: number }}
 */
/**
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
    if (branch === "(detached)") {
      log(`${prefix} erro: HEAD detached`);
      errorCount++;
      continue;
    }

    const pullResult = runGit(repoPath, ["pull", "--ff-only"]);
    if (pullResult.exitCode !== 0) {
      const reason = pullResult.text || `exit ${pullResult.exitCode}`;
      log(`${prefix} erro: falha no pull (${reason})`);
      errorCount++;
      continue;
    }

    if (/already up to date/i.test(pullResult.text)) {
      log(`${prefix} ok: already up to date`);
    } else {
      log(`${prefix} ok: pull --ff-only`);
    }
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
