import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createCompleter,
  parseControlCommand,
  resolveTargets,
} from "../scripts/lib/supervisor-commands.mjs";

describe("parseControlCommand", () => {
  it("normaliza aliases e separa alvos", () => {
    assert.deepEqual(parseControlCommand("rs core web"), {
      action: "restart",
      targets: ["core", "web"],
    });
    assert.equal(parseControlCommand("  STOP core ").action, "stop");
    assert.equal(parseControlCommand("up core").action, "start");
    assert.equal(parseControlCommand("ls").action, "status");
    assert.equal(parseControlCommand("q").action, "quit");
    assert.equal(parseControlCommand("i core").action, "install");
    assert.equal(parseControlCommand("pull").action, "pull");
    assert.deepEqual(parseControlCommand("co main core"), {
      action: "switch",
      targets: ["main", "core"],
    });
    assert.equal(parseControlCommand("checkout main core").action, "switch");
    assert.equal(parseControlCommand("r core").action, "restart");
    assert.equal(parseControlCommand(".").action, "quit");
    assert.equal(parseControlCommand("a core").action, "add");
    assert.equal(parseControlCommand("rm core").action, "remove");
    assert.equal(parseControlCommand("clear").action, "clear");
    assert.equal(parseControlCommand("cl").action, "clear");
    assert.equal(parseControlCommand("filter error").action, "filter");
    assert.equal(parseControlCommand("fl error").action, "filter");
    assert.equal(parseControlCommand("grep error").action, "filter");
    assert.equal(parseControlCommand("pl").action, "pull");
  });

  it("marca linha vazia e comando desconhecido", () => {
    assert.equal(parseControlCommand("   ").action, "empty");
    assert.deepEqual(parseControlCommand("deploy core"), {
      action: "unknown",
      targets: ["core"],
      raw: "deploy",
    });
  });
});

describe("resolveTargets", () => {
  const names = ["api", "worker-a", "worker-b", "web"];

  it("aceita nome exato, prefixo único, número e all", () => {
    assert.deepEqual(resolveTargets(["api"], names).matched, ["api"]);
    assert.deepEqual(resolveTargets(["we"], names).matched, ["web"]);
    assert.deepEqual(resolveTargets(["2"], names).matched, ["worker-a"]);
    assert.deepEqual(resolveTargets(["all"], names).matched, names);
  });

  it("recusa prefixo ambíguo, número fora da lista e nome desconhecido", () => {
    const { matched, errors } = resolveTargets(["worker", "9", "nope"], names);
    assert.deepEqual(matched, []);
    assert.equal(errors.length, 3);
    assert.match(errors[0], /ambíguo/);
  });

  it("não duplica alvos repetidos", () => {
    assert.deepEqual(resolveTargets(["api", "1"], names).matched, ["api"]);
  });
});

describe("createCompleter", () => {
  const completer = createCompleter({
    names: () => ["alpha", "beta"],
    addable: () => ["gamma"],
    poolFor: (action) => (action === "switch" ? ["alpha", "beta", "zeta"] : ["alpha", "beta"]),
  });

  it("completa comandos mesmo com espaço inicial e diferencia add, switch <branch> e alvos", () => {
    assert.deepEqual(completer("  re"), [["restart", "remove"], "re"]);
    assert.deepEqual(completer("rs b"), [["beta"], "b"]);
    assert.deepEqual(completer("add "), [["gamma"], ""]);
    // No 1º argumento de switch/co (<branch>), não sugere nomes de repositórios.
    assert.deepEqual(completer("co "), [[], ""]);
    assert.deepEqual(completer("switch feat/"), [[], "feat/"]);
    // A partir do 2º argumento de switch, sugere repos do dev + gitRepos + all.
    assert.deepEqual(completer("co main z"), [["zeta"], "z"]);
    assert.deepEqual(completer("filter "), [["off", "clear", "all"], ""]);
    assert.deepEqual(completer("fl c"), [["clear"], "c"]);
    assert.deepEqual(completer("unknown "), [[], ""]);
  });
});
