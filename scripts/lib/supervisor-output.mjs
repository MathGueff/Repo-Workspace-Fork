/**
 * Estilo de cada tipo de aviso do supervisor: ícone + cor ANSI do texto.
 * `crash` pinta a linha inteira de vermelho.
 */
const NOTICE_STYLES = {
  info: { icon: "•", color: "36" },
  action: { icon: "▶", color: "36" },
  ok: { icon: "✔", color: "32" },
  warn: { icon: "⚠", color: "33" },
  error: { icon: "✖", color: "31" },
  stopped: { icon: "■", color: "90" },
  crash: { icon: "✖", color: "1;97;41" },
};

/** Selo dos avisos: preto sobre ciano, para não confundir com `[repo]`. */
const BADGE_STYLE = "1;30;46";

/**
 * @param {Date} date
 * @returns {string} HH:MM:SS
 */
function formatClock(date) {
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
