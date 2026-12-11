import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { brokenNativeModules } from "../scripts/lib/native.mjs";

/** @param {string} dir @param {object} json */
function pkg(dir, json) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(json));
}

describe("brokenNativeModules", () => {
  it("aponta só pacotes node-pre-gyp sem o .node, com caminho fixo ou com placeholder", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "native-"));
    try {
      const nm = path.join(repo, "node_modules");
      const install = { install: "node-pre-gyp install --fallback-to-build" };
      // caminho fixo, sem binário (o caso do canvas)
      pkg(path.join(nm, "canvas"), {
        binary: { module_name: "canvas", module_path: "build/Release" },
        scripts: install,
      });
      // placeholder, com binário (o caso do bcrypt)
      pkg(path.join(nm, "bcrypt"), {
        binary: { module_name: "bcrypt_lib", module_path: "./lib/binding/napi-v{napi_build_version}" },
        scripts: install,
      });
      fs.mkdirSync(path.join(nm, "bcrypt", "lib", "binding", "napi-v3"), { recursive: true });
      fs.writeFileSync(path.join(nm, "bcrypt", "lib", "binding", "napi-v3", "bcrypt_lib.node"), "");
      // escopo + placeholder, pasta vazia
      pkg(path.join(nm, "@x", "tf"), {
        binary: { module_name: "tf", module_path: "./lib/napi-v{napi_build_version}" },
        scripts: { install: "node scripts/install.js" },
      });
      fs.mkdirSync(path.join(nm, "@x", "tf", "lib", "napi-v5"), { recursive: true });
      // sem binary / sem script install: ignorados
      pkg(path.join(nm, "plain"), { name: "plain" });
      pkg(path.join(nm, "noscript"), { binary: { module_name: "n", module_path: "build" } });

      const broken = brokenNativeModules(repo);
      assert.deepEqual(
        broken.map((b) => [b.pkg, b.command]).sort(),
        [
          ["@x/tf", "node scripts/install.js"],
          ["canvas", "node-pre-gyp install --fallback-to-build"],
        ],
      );
      assert.equal(broken[0].binDir, path.join(nm, ".bin"));
      assert.ok(broken.every((b) => b.cwd.startsWith(nm)));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("sem node_modules não aponta nada", () => {
    assert.deepEqual(brokenNativeModules(path.join(os.tmpdir(), "nao-existe-xyz")), []);
  });
});
