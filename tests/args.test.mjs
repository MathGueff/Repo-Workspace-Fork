import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../scripts/lib/args.mjs";

describe("parseArgs", () => {
  it("reconhece install, --all e nomes de repo", () => {
    const parsed = parseArgs([
      "node",
      "repo-workspace.mjs",
      "install",
      "--all",
      "api",
      "web",
    ]);
    assert.equal(parsed.mode, "install");
    assert.equal(parsed.all, true);
    assert.deepEqual(parsed.cliRepos, ["api", "web"]);
  });

  it("reconhece nomes após --", () => {
    const parsed = parseArgs([
      "node",
      "repo-workspace.mjs",
      "dev",
      "--",
      "core",
    ]);
    assert.equal(parsed.mode, "dev");
    assert.deepEqual(parsed.cliRepos, ["core"]);
  });

  it("reconhece test, setup, open e pull", () => {
    assert.equal(
      parseArgs(["node", "x", "test", "api"]).mode,
      "test",
    );
    assert.equal(
      parseArgs(["node", "x", "setup"]).mode,
      "setup",
    );
    assert.equal(
      parseArgs(["node", "x", "open"]).mode,
      "open",
    );
    assert.equal(
      parseArgs(["node", "x", "pull"]).mode,
      "pull",
    );
  });

  it("parseia pull com --all e repos", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "pull",
      "--all",
      "--",
      "core",
      "api",
    ]);
    assert.equal(parsed.mode, "pull");
    assert.equal(parsed.all, true);
    assert.deepEqual(parsed.cliRepos, ["core", "api"]);
  });

  it("parseia pull com --all e repos", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "pull",
      "--all",
      "--",
      "core",
      "nexus",
    ]);
    assert.equal(parsed.mode, "pull");
    assert.equal(parsed.all, true);
    assert.deepEqual(parsed.cliRepos, ["core", "nexus"]);
  });

  it("exige branch em switch", () => {
    assert.throws(
      () => parseArgs(["node", "x", "switch"]),
      /Informe a branch/,
    );
  });

  it("exige branch em sync", () => {
    assert.throws(
      () => parseArgs(["node", "x", "sync"]),
      /Informe a branch/,
    );
  });

  it("parseia sync com branch e repos", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "sync",
      "core",
      "nexus",
      "main",
    ]);
    assert.equal(parsed.mode, "sync");
    assert.equal(parsed.branch, "main");
    assert.deepEqual(parsed.cliRepos, ["core", "nexus"]);
  });

  it("parseia switch com branch, --all e repos", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "switch",
      "--all",
      "core",
      "api",
      "main",
    ]);
    assert.equal(parsed.mode, "switch");
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.all, true);
    assert.deepEqual(parsed.cliRepos, ["core", "api"]);
  });

  it("parseia switch com -b e -r", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "switch",
      "-b",
      "production",
      "-r",
      "a,b",
    ]);
    assert.equal(parsed.branch, "production");
    assert.deepEqual(parsed.cliRepos, ["a", "b"]);
  });

  it("retorna help sem modo ou com -h", () => {
    assert.deepEqual(parseArgs(["node", "x"]), { help: true });
    assert.deepEqual(parseArgs(["node", "x", "--help"]), { help: true });
  });

  it("rejeita modo desconhecido", () => {
    assert.throws(
      () => parseArgs(["node", "x", "build"]),
      /Modo desconhecido/,
    );
  });

  it("rejeita o modo tsc removido", () => {
    assert.throws(
      () => parseArgs(["node", "x", "tsc"]),
      /Modo desconhecido/,
    );
  });

  it("parseia --root e --config em modos yarn", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "setup",
      "--root",
      "C:/repos",
      "--config",
      "C:/merged.json",
      "--all",
    ]);
    assert.equal(parsed.mode, "setup");
    assert.equal(parsed.root, "C:/repos");
    assert.equal(parsed.config, "C:/merged.json");
    assert.equal(parsed.all, true);
  });

  it("parseia --root= e --config= em switch", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "switch",
      "--root=/hub",
      "--config=/cfg.json",
      "api",
      "main",
    ]);
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.root, "/hub");
    assert.equal(parsed.config, "/cfg.json");
    assert.deepEqual(parsed.cliRepos, ["api"]);
  });

  it("exige valor de --root", () => {
    assert.throws(
      () => parseArgs(["node", "x", "dev", "--root"]),
      /Informe o valor de --root/,
    );
  });

  it("exige nova branch e origem em create-branch", () => {
    assert.throws(
      () => parseArgs(["node", "x", "create-branch"]),
      /Informe a nova branch e a origem/,
    );
    assert.throws(
      () => parseArgs(["node", "x", "create-branch", "feature/x"]),
      /Informe a nova branch e a origem/,
    );
  });

  it("parseia create-branch com nova, origem e repos", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "create-branch",
      "core",
      "nexus",
      "feature/x",
      "main",
    ]);
    assert.equal(parsed.mode, "create-branch");
    assert.equal(parsed.newBranch, "feature/x");
    assert.equal(parsed.sourceBranch, "main");
    assert.deepEqual(parsed.cliRepos, ["core", "nexus"]);
  });

  it("só a branch, sem repos, abre o menu", () => {
    const parsed = parseArgs(["node", "x", "sync", "main"]);
    assert.equal(parsed.branch, "main");
    assert.deepEqual(parsed.cliRepos, []);
    const cb = parseArgs(["node", "x", "create-branch", "feature/x", "main"]);
    assert.equal(cb.newBranch, "feature/x");
    assert.equal(cb.sourceBranch, "main");
    assert.deepEqual(cb.cliRepos, []);
  });

  it("parseia create-branch com repos e --from", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "create-branch",
      "core",
      "feature/x",
      "-f",
      "production",
    ]);
    assert.equal(parsed.newBranch, "feature/x");
    assert.equal(parsed.sourceBranch, "production");
    assert.deepEqual(parsed.cliRepos, ["core"]);
  });

  it("parseia create-branch com --from", () => {
    const parsed = parseArgs([
      "node",
      "x",
      "create-branch",
      "feature/x",
      "-f",
      "production",
      "-r",
      "core",
    ]);
    assert.equal(parsed.newBranch, "feature/x");
    assert.equal(parsed.sourceBranch, "production");
    assert.deepEqual(parsed.cliRepos, ["core"]);
  });
});

describe("flags de open", () => {
  it("open aceita --reset", () => {
    const parsed = parseArgs(["node", "x", "open", "--reset"]);
    assert.equal(parsed.reset, true);
    assert.deepEqual(parsed.cliRepos, []);
  });

  it("open sem flags tem reset falso", () => {
    const parsed = parseArgs(["node", "x", "open"]);
    assert.equal(parsed.reset, false);
  });

  it("--only deixou de existir e é flag desconhecida", () => {
    assert.throws(
      () => parseArgs(["node", "x", "open", "--only", "api"]),
      /Flag desconhecida/,
    );
  });

  it("--reset fora de open é erro", () => {
    assert.throws(
      () => parseArgs(["node", "x", "install", "--reset"]),
      /só é válida em open/,
    );
  });
});
