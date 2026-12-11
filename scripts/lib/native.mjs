import fs from "node:fs";
import path from "node:path";

/**
 * Módulos nativos que o yarn deixou sem binário.
 *
 * O yarn v1, quando o lockfile muda bastante, copia pacotes de novo a partir
 * do cache e apaga o que o script `install` deles tinha gerado (ex.: o
 * `build/Release/canvas.node` do canvas). Como a versão não mudou, ele não
 * roda o script de novo, e o require quebra com "Cannot find module
 * '../build/Release/canvas.node'".
 *
 * Aqui só entram pacotes no padrão do node-pre-gyp (campo `binary` com
 * `module_name` e `module_path` no package.json), que dizem onde o binário
 * deve ficar: dá para conferir sem carregar o módulo.
 */

/**
 * @typedef {{ pkg: string, cwd: string, command: string, binDir: string }} NativeRepair
 */

/** @param {string} file */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Existe `<name>.node` em `dir` ou em alguma subpasta?
 * @param {string} dir
 * @param {string} fileName
 * @param {number} [depth]
 * @returns {boolean}
 */
function hasFile(dir, fileName, depth = 3) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.isFile() && e.name === fileName) return true;
  }
  if (depth === 0) return false;
  return entries.some(
    (e) => e.isDirectory() && hasFile(path.join(dir, e.name), fileName, depth - 1),
  );
}

/**
 * Pastas de pacote no primeiro nível de node_modules (inclui `@escopo/pkg`).
 * @param {string} modules
 * @returns {string[]}
 */
function topLevelPackages(modules) {
  let names;
  try {
    names = fs.readdirSync(modules);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      let scoped = [];
      try {
        scoped = fs.readdirSync(path.join(modules, name));
      } catch {
        /* não é pasta */
      }
      for (const s of scoped) out.push(`${name}/${s}`);
    } else {
      out.push(name);
    }
  }
  return out;
}

/**
 * @param {string} repoCwd pasta do repo (com node_modules)
 * @returns {NativeRepair[]}
 */
export function brokenNativeModules(repoCwd) {
  const modules = path.join(repoCwd, "node_modules");
  const binDir = path.join(modules, ".bin");
  const broken = [];
  for (const pkg of topLevelPackages(modules)) {
    const cwd = path.join(modules, pkg);
    const json = readJson(path.join(cwd, "package.json"));
    const binary = json?.binary;
    const command = json?.scripts?.install;
    if (!binary?.module_name || !binary?.module_path || !command) continue;
    // Com placeholder (ex.: lib/binding/napi-v{napi_build_version}), procura
    // a partir da última pasta fixa antes dele.
    const modulePath = String(binary.module_path);
    const brace = modulePath.indexOf("{");
    const searchFrom =
      brace === -1
        ? path.join(cwd, modulePath)
        : path.dirname(path.join(cwd, modulePath.slice(0, brace) + "x"));
    if (!hasFile(searchFrom, `${binary.module_name}.node`)) {
      broken.push({ pkg, cwd, command, binDir });
    }
  }
  return broken;
}
