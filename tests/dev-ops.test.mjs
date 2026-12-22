import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { reposWithDependencyChanges } from "../scripts/lib/dev-ops.mjs";

describe("reposWithDependencyChanges", () => {
  const git = (cwd, ...args) =>
    spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

  it("aponta só o repo em que package.json/yarn.lock mudou", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sup-deps-"));
    try {
      const before = new Map();
      for (const name of ["deps", "code"]) {
        const repo = path.join(root, name);
        fs.mkdirSync(repo);
        git(repo, "init", "-q");
        git(repo, "config", "user.email", "t@t");
        git(repo, "config", "user.name", "t");
        fs.writeFileSync(path.join(repo, "package.json"), "{}");
        fs.writeFileSync(path.join(repo, "index.js"), "1");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "init");
        before.set(name, git(repo, "rev-parse", "HEAD"));
      }
      fs.writeFileSync(path.join(root, "deps", "package.json"), '{"a":1}');
      git(path.join(root, "deps"), "commit", "-qam", "deps");
      fs.writeFileSync(path.join(root, "code", "index.js"), "2");
      git(path.join(root, "code"), "commit", "-qam", "code");

      assert.deepEqual(reposWithDependencyChanges(before, root), ["deps"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
