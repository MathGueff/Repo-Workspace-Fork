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
}) {
  if (signal?.aborted) return Promise.resolve(null);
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

    const render = () => {
      clear();
      const visible = Math.min(candidates.length, Math.max(3, (output.rows ?? 24) - 4));
      if (cursor < top) top = cursor;
      if (cursor >= top + visible) top = cursor - visible + 1;
      const width = columns();
      const title = `${paint(36, "?")} ${paint(1, message)}`;
      // A dica fica ao lado do título se couber; senão numa linha própria, cortada.
      const lines =
        visibleLength(`? ${message} ${HINT}`) < width
          ? [`${title} ${paint(90, HINT)}`]
          : [title, paint(90, fit(`  ${HINT}`, width - 1))];
      for (let i = top; i < top + visible; i += 1) {
        const box = marked[i] ? paint(32, "◉") : "◯";
        const name = i === cursor ? paint(36, candidates[i]) : candidates[i];
        lines.push(`${i === cursor ? paint(36, "❯") : " "} ${box} ${name}`);
      }
      if (visible < candidates.length) {
        lines.push(paint(90, `  ${top + 1}–${top + visible} de ${candidates.length}`));
      }
      if (error) lines.push(paint(33, `  ${error}`));
      output.write(`${lines.join("\n")}\n`);
      // Linha mais larga que o terminal quebra: conta as linhas de tela de fato.
      drawn = lines.reduce((n, l) => n + Math.max(1, Math.ceil(visibleLength(l) / width)), 0);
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
