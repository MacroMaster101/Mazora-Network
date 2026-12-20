import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../../../.github/workflows/branch-flow.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The check's own shell script, run with made-up pull requests. */
function check(env: Record<string, string>): number | null {
  const script = workflow.slice(workflow.indexOf("run: |\n") + "run: |\n".length).replace(/^ {10}/gm, "");
  return spawnSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv }).status;
}

const usable = spawnSync("bash", ["-c", "exit 7"]).status === 7;

test("only this repository's own Dev branch may be merged into main", { skip: !usable && "bash is not available" }, () => {
  const own = "Example-Org/Example-Repo";
  assert.equal(check({ HEAD_REF: "Dev", HEAD_REPO: own, BASE_REPO: own }), 0);
  assert.notEqual(check({ HEAD_REF: "feature", HEAD_REPO: own, BASE_REPO: own }), 0);
  // A fork can call its branch Dev as well.
  assert.notEqual(check({ HEAD_REF: "Dev", HEAD_REPO: "Steve-42/Example-Repo", BASE_REPO: own }), 0);
  // A deleted fork has no name.
  assert.notEqual(check({ HEAD_REF: "Dev", HEAD_REPO: "", BASE_REPO: own }), 0);
});
