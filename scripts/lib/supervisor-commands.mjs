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
};

export const ACTIONS_WITH_TARGETS = new Set(["restart", "stop", "start"]);

/** Operações que não podem rodar duas ao mesmo tempo. */
export const REPO_OPS = new Set(["install", "pull", "switch"]);

/** Quantos argumentos vêm antes dos repos (ex.: branch). */
export const LEADING_ARGS = { switch: ["<branch>"] };

/** Operações de repo que exigem repo explícito (as outras usam os do dev). */
export const NEEDS_TARGETS = new Set(["install", "switch"]);

/**
 * Título do menu de repos de cada operação.
 * @param {string} action
 * @param {string[]} params branch
 */
export function repoOpMessage(action, params) {
  switch (action) {
    case "install":
      return "Repos para instalar dependências";
    case "switch":
      return `Repos para trocar para ${params[0]}`;
    default:
      return `Repos para ${action}`;
  }
}

/** Título do menu de start/stop/restart. */
export const SERVER_ACTION_MESSAGES = {
  start: "Servidores para subir",
  stop: "Servidores para parar",
  restart: "Servidores para reiniciar",
};

/**
 * @param {string} line
 * @returns {{ action: string, targets: string[], raw?: string }}
 *   action: start | stop | restart | status | add | remove | focus | filter | clear | install | pull | switch | help | quit | empty | unknown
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
