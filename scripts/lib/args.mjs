const YARN_MODES = new Set(["install", "dev", "test", "setup", "open"]);
const BRANCH_MODES = new Set(["switch", "sync"]);
const CREATE_BRANCH_MODE = "create-branch";
const GIT_MODES = new Set([...BRANCH_MODES, CREATE_BRANCH_MODE, "pull"]);
const READONLY_MODES = new Set(["branches"]);
const ALL_MODES = new Set([...YARN_MODES, ...GIT_MODES, ...READONLY_MODES]);

/**
 * Extrai --root / --config de uma lista de args (mutando a lista residual).
 * @param {string[]} rest
 * @returns {{ root: string | null, config: string | null, rest: string[] }}
 */
export function extractGlobalFlags(rest) {
  /** @type {string | null} */
  let root = null;
  /** @type {string | null} */
  let config = null;
  /** @type {string[]} */
  const out = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--root") {
      const value = rest[++i];
      if (!value || value.startsWith("-")) {
        throw new Error("Informe o valor de --root.");
      }
      root = value;
      continue;
    }
    if (arg.startsWith("--root=")) {
      root = arg.slice("--root=".length);
      if (!root) throw new Error("Informe o valor de --root.");
      continue;
    }
    if (arg === "--config") {
      const value = rest[++i];
      if (!value || value.startsWith("-")) {
        throw new Error("Informe o valor de --config.");
      }
      config = value;
      continue;
    }
    if (arg.startsWith("--config=")) {
      config = arg.slice("--config=".length);
      if (!config) throw new Error("Informe o valor de --config.");
      continue;
    }
    out.push(arg);
  }

  return { root, config, rest: out };
}

/**
 * @param {string[]} argv process.argv
 * @returns
 *   | { help: true, mode?: string }
 *   | { mode: 'install'|'dev'|'test'|'setup'|'open'|'pull', all: boolean, cliRepos: string[], reset: boolean, root: string | null, config: string | null }
 *   | { mode: 'switch'|'sync', branch: string, all: boolean, cliRepos: string[], root: string | null, config: string | null }
 *   | { mode: 'create-branch', newBranch: string, sourceBranch: string, all: boolean, cliRepos: string[], root: string | null, config: string | null }
 */
export function parseArgs(argv) {
  const mode = argv[2];
  const rawRest = argv.slice(3);

  if (!mode || mode === "--help" || mode === "-h") {
    return { help: true };
  }

  if (!ALL_MODES.has(mode)) {
    throw new Error(
      `Modo desconhecido: ${mode}. Use install, dev, test, setup, open, branches, switch, sync, create-branch ou pull.`,
    );
  }

  const { root, config, rest } = extractGlobalFlags(rawRest);

  if (mode === CREATE_BRANCH_MODE) {
    const parsed = parseCreateBranchModeArgs(mode, rest);
    if (parsed.help) return parsed;
    return { ...parsed, root, config };
  }

  if (BRANCH_MODES.has(mode)) {
    const parsed = parseBranchModeArgs(mode, rest);
    if (parsed.help) return parsed;
    return { ...parsed, root, config };
  }

  const parsed = parseYarnModeArgs(mode, rest);
  if (parsed.help) return parsed;
  return { ...parsed, root, config };
}

/**
 * @param {string} mode
 * @param {string[]} rest
 */
function parseYarnModeArgs(mode, rest) {
  let all = false;
  let reset = false;
  const repos = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--help" || rest[i] === "-h") {
      return { help: true, mode };
    }
    if (rest[i] === "--all") all = true;
    else if (rest[i] === "--reset") {
      if (mode !== "open") {
        throw new Error("--reset só é válida em open.");
      }
      reset = true;
    } else if (rest[i] === "--") {
      repos.push(...rest.slice(i + 1));
      break;
    } else if (!rest[i].startsWith("-")) repos.push(rest[i]);
    else throw new Error(`Flag desconhecida: ${rest[i]}`);
  }
  return { mode, all, cliRepos: repos, reset };
}

/**
 * @param {'switch'|'sync'} mode
 * @param {string[]} rest
 */
function parseBranchModeArgs(mode, rest) {
  let branch = null;
  /** @type {string[]} */
  const repos = [];
  const positional = [];
  let all = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];

    if (arg === "--branch" || arg === "-b") {
      branch = rest[++i];
      if (!branch) throw new Error("Informe o valor de --branch / -b.");
      continue;
    }

    if (arg === "--repos" || arg === "-r") {
      const value = rest[++i];
      if (!value) throw new Error("Informe o valor de --repos / -r.");
      repos.push(
        ...value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }

    if (arg === "--all") {
      all = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      return { help: true, mode };
    }

    if (arg === "--") {
      positional.push(...rest.slice(i + 1));
      break;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Flag desconhecida: ${arg}`);
    }

    positional.push(arg);
  }

  // Repos primeiro, branch por último: `yarn sync core api main`.
  if (!branch && positional.length > 0) {
    branch = positional.pop();
  }

  if (repos.length === 0 && positional.length > 0) {
    repos.push(...positional);
  }

  if (!branch) {
    throw new Error(`Informe a branch: yarn ${mode} [repo...] <branch>`);
  }

  return { mode, branch, all, cliRepos: repos };
}

/**
 * @param {'create-branch'} mode
 * @param {string[]} rest
 */
function parseCreateBranchModeArgs(mode, rest) {
  let newBranch = null;
  let sourceBranch = null;
  /** @type {string[]} */
  const repos = [];
  const positional = [];
  let all = false;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];

    if (arg === "--from" || arg === "-f") {
      sourceBranch = rest[++i];
      if (!sourceBranch) {
        throw new Error("Informe a branch de origem (--from / -f).");
      }
      continue;
    }

    if (arg === "--repos" || arg === "-r") {
      const value = rest[++i];
      if (!value) throw new Error("Informe o valor de --repos / -r.");
      repos.push(
        ...value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }

    if (arg === "--all") {
      all = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      return { help: true, mode };
    }

    if (arg === "--") {
      positional.push(...rest.slice(i + 1));
      break;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Flag desconhecida: ${arg}`);
    }

    positional.push(arg);
  }

  // Repos primeiro, depois nova e origem: `yarn create-branch core feature/x main`.
  if (!sourceBranch && positional.length > 0) {
    sourceBranch = positional.pop();
  }

  if (!newBranch && positional.length > 0) {
    newBranch = positional.pop();
  }

  if (repos.length === 0 && positional.length > 0) {
    repos.push(...positional);
  }

  if (!newBranch || !sourceBranch) {
    throw new Error(
      "Informe a nova branch e a origem: yarn create-branch [repo...] <nova> <origem>",
    );
  }

  return { mode, newBranch, sourceBranch, all, cliRepos: repos };
}

export function printHelp() {
  console.log(`Uso:
  yarn install              → yarn nos repositórios (menu ou CLI)
  yarn run install -- --all
  yarn run install -- -- api web
  yarn dev                  → yarn dev em paralelo
  yarn test                 → suítes canônicas em paralelo
  yarn setup                → yarn e depois yarn dev (mesma seleção)
  yarn open                 → ativa repos no Source Control (substitui a lista)
  yarn run open -- --reset
  yarn branches             → lista cada repo git com a branch atual (somente leitura)
  yarn branches -- core api
  yarn switch <branch>      → troca de branch nos clones git (menu)
  yarn switch --all <branch>
  yarn switch core api <branch>
  yarn sync <branch>        → switch + fetch + pull --ff-only (menu)
  yarn sync --all <branch>
  yarn sync core nexus <branch>
  yarn create-branch <nova> <origem>  → git switch -c a partir da origem (menu)
  yarn create-branch --all feature/x main
  yarn create-branch core nexus feature/x main
  yarn create-branch core feature/x -f main
  yarn pull                 → git fetch + pull --ff-only (branch atual)
  yarn pull -- --all
  yarn pull -- core nexus

Flags comuns: --all, nomes após --, REPOS_SKIP_PROMPT=1
  --reset                   → (open) zera a seleção (mantém a raiz) e remove os markers
  --root <path>             → raiz dos clones (default: pasta deste hub)
  --config <file>           → repos.config.json já resolvido
  REPOS_ROOT=<path>         → alternativa a --root

branches: só lê a branch atual (git branch --show-current); não altera nada.
switch: working tree sujo pula o repo; sem fetch/pull/force/stash.
sync: working tree sujo pula o repo; fetch + switch + pull --ff-only.
create-branch: working tree sujo pula o repo; fetch + parte de origin/<origem> (local só se já contém o remoto); nova branch já existente → erro.
pull: working tree sujo ou detached HEAD pula o repo; só --ff-only.`);
}
