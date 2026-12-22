import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Ajuda do supervisor do `yarn dev`. Importado, fornece o texto; rodado
 * direto (`node dev-help.mjs`), vira a janelinha de ajuda que o comando
 * `help` abre: ajusta o console ao tamanho da tabela e fecha com uma tecla.
 */

const SELF = fileURLToPath(import.meta.url);

/**
 * Linhas da ajuda: [comando, alias, parâmetros, descrição]. String solta é
 * título de seção.
 * @type {Array<string | [string, string, string, string]>}
 */
const HELP_ROWS = [
  "Servidores",
  ["start", "up", "<repo...>", "sobe o servidor"],
  ["stop", "kill", "<repo...>", "para o servidor"],
  ["restart", "rs, r", "<repo...>", "reinicia o servidor"],
  ["ls", "status, ps", "", "status de cada servidor, com git e dependências"],
  ["add", "a", "<repo...>", "adiciona um servidor ao supervisor"],
  ["remove", "rm", "<repo...>", "para o servidor e o remove do supervisor"],
  ["quit", "q, ., exit", "", "para todos os servidores e encerra o dev"],
  "Saída",
  ["focus", "f", "<repo...> | all", "mostra os logs apenas dos servidores selecionados (all volta tudo)"],
  ["filter", "fl, grep", "<texto> | off", "filtra novos logs (/regex/ opcional; off limpa)"],
  ["clear", "cl", "", "limpa o terminal"],
  "Repos",
  ["install", "i", "<repo...>", "para o servidor, instala e sobe de novo"],
  ["pull", "pl", "[repo...]", "fetch + pull --ff-only na branch atual"],
  ["switch", "checkout, co", "<branch> <repo...>", "troca de branch"],
  ["sync", "sy", "<branch> <repo...>", "fetch + troca de branch + pull"],
  ["create-branch", "cb", "<nova> <origem> <repo...>", "cria a branch a partir de origin/<origem>"],
  "Ajuda",
  ["help", "h, ?", "[-i]", "abre esta ajuda numa janela (-i mostra no terminal)"],
];

/**
 * Ajuda em colunas alinhadas: Comando, Alias, Parâmetros, Descrição.
 * @returns {string}
 */
export function formatHelp() {
  const header = ["Comando", "Alias", "Parâmetros", "Descrição"];
  const rows = HELP_ROWS.filter((r) => Array.isArray(r));
  const widths = [0, 1, 2].map((i) =>
    Math.max(header[i].length, ...rows.map((r) => r[i].length)),
  );
  const line = (cols) =>
    `  ${cols
      .map((c, i) => (i < 3 ? (c || "—").padEnd(widths[i]) : c))
      .join("   ")}`.trimEnd();

  const out = [line(header)];
  for (const row of HELP_ROWS) {
    if (typeof row === "string") out.push("", `${row}:`);
    else out.push(line(row));
  }
  out.push(
    "",
    "<repo> aceita nome, prefixo único, número do `ls` ou `all` (repos do dev).",
    "Sem <repo>, o comando abre um menu para escolher (Esc cancela).",
  );
  return out.join("\n");
}

export const HELP_TEXT = formatHelp();

/** Título da janela de ajuda. */
export const HELP_WINDOW_TITLE = "Ajuda do dev";

/**
 * Tamanho de console para a tabela caber sem quebrar linha.
 * @param {string} text
 * @returns {{ cols: number, lines: number }}
 */
export function helpWindowSize(text = HELP_TEXT) {
  const rows = text.split("\n");
  const widest = Math.max(...rows.map((r) => r.length));
  // + margem lateral; + linhas de respiro e do "pressione uma tecla".
  return { cols: widest + 4, lines: rows.length + 5 };
}

/**
 * Abre a ajuda numa janela de console própria (Windows). Usa o `node`
 * direto, sem `.cmd`, porque o cmd estraga acentos do caminho em scripts.
 *
 * @param {{ spawnFn?: typeof spawn }} [opts]
 * @returns {Promise<boolean>} false se não deu para abrir (aí imprime inline)
 */
export function openHelpWindow({ spawnFn = spawn } = {}) {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(
        "cmd.exe",
        [
          "/d",
          "/c",
          "start",
          `"${HELP_WINDOW_TITLE}"`,
          `"${process.execPath}"`,
          `"${SELF}"`,
        ],
        {
          // O `start` já cria o console novo; o cmd intermediário fica oculto
          // e sai na hora, então dá para esperar o exit dele.
          stdio: "ignore",
          windowsHide: true,
          windowsVerbatimArguments: true,
        },
      );
    } catch {
      resolve(false);
      return;
    }
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

/** Modo janela: redimensiona, imprime com destaque e espera uma tecla. */
function runHelpWindow() {
  process.title = HELP_WINDOW_TITLE;
  const { cols, lines } = helpWindowSize();
  if (process.platform === "win32") {
    // Se o console não aceitar o tamanho, segue no tamanho atual sem ruído.
    spawnSync("cmd.exe", ["/d", "/c", `mode con: cols=${cols} lines=${lines}`], {
      stdio: ["inherit", "inherit", "ignore"],
    });
  }
  const bold = (t) => `\x1b[1m${t}\x1b[0m`;
  const dim = (t) => `\x1b[90m${t}\x1b[0m`;
  const out = HELP_TEXT.split("\n").map((line, i) => {
    if (i === 0) return bold(line);
    if (/^\S.*:$/.test(line)) return `\x1b[1;36m${line}\x1b[0m`;
    return line;
  });
  process.stdout.write(`\n${out.join("\n")}\n\n${dim("  Pressione qualquer tecla para fechar.")}`);

  const stdin = process.stdin;
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();
  stdin.once("data", () => process.exit(0));
}

const invokedDirectly =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) runHelpWindow();
