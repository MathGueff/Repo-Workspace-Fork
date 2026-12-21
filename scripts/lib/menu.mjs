import readline from "node:readline";

const HINT = "(→/espaço marca, ← desmarca, a = todos, Enter confirma, Esc cancela)";
const SGR = /\x1b\[[0-9;]*m/g;

/** Largura na tela (sem códigos de cor). @param {string} text */
export const visibleLength = (text) => [...text.replace(SGR, "")].length;

/** Corta texto sem cor para caber em `width` colunas. @param {string} text @param {number} width */
const fit = (text, width) => {
  const chars = [...text];
  return chars.length <= width ? text : `${chars.slice(0, Math.max(0, width - 1)).join("")}…`;
};

/**
 * Marcadores de seleção alinhados ao `prompts`: no Windows os círculos Unicode
 * (`◉`/`◯`) podem renderizar de forma estranha em alguns terminais.
 * @param {NodeJS.Platform} [platform]
 */
export function menuRadioSymbols(platform = process.platform) {
  return platform === "win32"
    ? { on: "(*)", off: "( )" }
    : { on: "◉", off: "◯" };
}

/**
 * Multiselect para dentro do `yarn dev`, sobre o mesmo readline do prompt
 * `dev>`: não abre outro leitor do stdin, não mexe no modo raw nem pausa a
 * entrada. Enquanto está aberto, toma para si os eventos `keypress` (os do
 * readline ficam guardados) e os devolve ao fechar.
 *
 * Teclas: ↑/↓ (ou k/j) movem, → marca, ← desmarca, espaço alterna, `a`
 * marca/desmarca todos, Enter confirma, Esc ou Ctrl+C cancelam.
 *
 * @param {{
 *   input: NodeJS.EventEmitter,
 *   output: NodeJS.WritableStream & { rows?: number, columns?: number },
 *   candidates: string[],
 *   message: string,
 *   preselected?: Set<string>,
 *   min?: number,
 *   color?: boolean,
 *   signal?: AbortSignal,
 *   platform?: NodeJS.Platform,
 * }} opts
 * @returns {Promise<string[] | null>} null = cancelado
 */
export function terminalMultiselect({
  input,
  output,
  candidates,
  message,
  preselected = new Set(),
  min = 1,
  color = true,
  signal,
  platform = process.platform,
}) {
  if (signal?.aborted) return Promise.resolve(null);
  if (candidates.length === 0) return Promise.resolve(min <= 0 ? [] : null);
  return new Promise((resolve) => {
    let closed = false;
    const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
    const saved = input.listeners("keypress");
    saved.forEach((l) => input.removeListener("keypress", /** @type {any} */ (l)));

    const columns = () => Math.max(20, output.columns ?? 80);
    const marked = candidates.map((c) => preselected.has(c));
    let cursor = 0;
    let top = 0;
    let error = "";
    let drawn = 0;

    const clear = () => {
      if (drawn === 0) return;
      readline.moveCursor(output, 0, -drawn);
      readline.cursorTo(output, 0);
      readline.clearScreenDown(output);
      drawn = 0;
    };

    const radio = menuRadioSymbols(platform);
    const lineRows = (text, width) => Math.max(1, Math.ceil(visibleLength(text) / width));
    const itemLine = (i) => {
      const box = marked[i] ? paint(32, radio.on) : radio.off;
      const name = i === cursor ? paint(36, candidates[i]) : candidates[i];
      return `${i === cursor ? paint(36, "❯") : " "} ${box} ${name}`;
    };

    const render = () => {
      clear();
      const width = columns();
      const maxDrawn = Math.max(1, (output.rows ?? 24) - 1);
      const title = `${paint(36, "?")} ${paint(1, message)}`;
      // A dica fica ao lado do título se couber; senão numa linha própria, cortada.
      const header =
        visibleLength(`? ${message} ${HINT}`) < width
          ? [`${title} ${paint(90, HINT)}`]
          : [title, paint(90, fit(`  ${HINT}`, width - 1))];
      const errorLine = error ? paint(33, `  ${error}`) : "";
      const headerRows = header.reduce((n, l) => n + lineRows(l, width), 0);
      const errorRows = errorLine ? lineRows(errorLine, width) : 0;
      const budget = Math.max(1, maxDrawn - headerRows - errorRows);

      const allItemRows = candidates.reduce((n, _, i) => n + lineRows(itemLine(i), width), 0);
      let visible = candidates.length;
      if (allItemRows > budget && candidates.length > 1) {
        // Reserva 1 linha para a paginação ("X–Y de Z").
        const itemBudget = Math.max(1, budget - 1);
        if (cursor < top) top = cursor;
        if (cursor >= top + visible) top = cursor;
        // Garante que o item sob o cursor caiba na janela visível.
        let used = 0;
        let count = 0;
        if (top > cursor) top = cursor;
        // Se o cursor está abaixo de `top`, avança `top` até caber do `top` ao `cursor`.
        while (top < cursor) {
          let span = 0;
          for (let i = top; i <= cursor; i += 1) span += lineRows(itemLine(i), width);
          if (span <= itemBudget) break;
          top += 1;
        }
        for (let i = top; i < candidates.length; i += 1) {
          const r = lineRows(itemLine(i), width);
          if (count > 0 && used + r > itemBudget) break;
          used += r;
          count += 1;
        }
        visible = Math.max(1, count);
      } else {
        top = 0;
      }

      const lines = [...header];
      for (let i = top; i < top + visible; i += 1) {
        lines.push(itemLine(i));
      }
      if (visible < candidates.length) {
        const pageLine = fit(`  ${top + 1}–${top + visible} de ${candidates.length}`, width - 1);
        lines.push(paint(90, pageLine));
      }
      if (errorLine) lines.push(errorLine);
      output.write(`${lines.join("\n")}\n`);
      // Linha mais larga que o terminal quebra: conta as linhas de tela de fato.
      drawn = lines.reduce((n, l) => n + lineRows(l, width), 0);
    };

    /** @param {string[] | null} result */
    const finish = (result) => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      input.removeListener("keypress", onKey);
      saved.forEach((l) => input.on("keypress", /** @type {any} */ (l)));
      clear();
      const answer = result === null ? paint(90, "cancelado") : result.join(", ") || "nenhum";
      output.write(
        `${result === null ? paint(31, "×") : paint(32, "✔")} ${message} ${paint(90, "»")} ${answer}\n`,
      );
      if (color) output.write("\x1b[?25h");
      resolve(result);
    };

    const onAbort = () => finish(null);

    /** @param {string | undefined} str @param {{ name?: string, ctrl?: boolean } | undefined} key */
    const onKey = (str, key = {}) => {
      const name = key.name ?? str;
      if (key.ctrl && (name === "c" || name === "d")) return finish(null);
      if (name === "escape") return finish(null);
      error = "";
      if (name === "up" || name === "k") cursor = (cursor - 1 + candidates.length) % candidates.length;
      else if (name === "down" || name === "j" || name === "tab") cursor = (cursor + 1) % candidates.length;
      else if (name === "home") cursor = 0;
      else if (name === "end") cursor = candidates.length - 1;
      else if (name === "space") marked[cursor] = !marked[cursor];
      else if (name === "right" || name === "l") marked[cursor] = true;
      else if (name === "left" || name === "h") marked[cursor] = false;
      else if (name === "a") {
        const all = marked.every(Boolean);
        marked.fill(!all);
      } else if (name === "return" || name === "enter") {
        const picked = candidates.filter((_, i) => marked[i]);
        if (picked.length >= min) return finish(picked);
        error = "Marque ao menos um (→ ou espaço) ou cancele com Esc.";
      } else return;
      render();
    };

    if (color) output.write("\x1b[?25l");
    signal?.addEventListener("abort", onAbort, { once: true });
    input.on("keypress", onKey);
    render();
  });
}
