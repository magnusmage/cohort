import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { ScannerUnavailable, classifyRun, makeGitleaksScanner } from "./scan.js";

function hasGitleaks(): Promise<boolean> {
  return new Promise((res) => execFile("gitleaks", ["version"], (err) => res(!err)));
}
const gitleaksAvailable = await hasGitleaks();

test("fails closed when the rules file is missing", async () => {
  const scanner = makeGitleaksScanner("/does/not/exist/redaction-rules.toml");
  await assert.rejects(() => scanner.scan("anything"), ScannerUnavailable);
});

test("only an exit is a result: a run that was stopped or could not start is no result", () => {
  const failure = (fields: object): Error => Object.assign(new Error("Command failed: gitleaks"), fields);
  /** The reason when there is no result, and the kind otherwise. */
  const outcome = (err: Error | null, timeoutMs?: number): string => {
    const end = classifyRun(err as Parameters<typeof classifyRun>[0], timeoutMs);
    return end.kind === "no-result" ? end.reason : end.kind;
  };
  assert.deepEqual(classifyRun(null), { kind: "clean" });
  assert.deepEqual(classifyRun(failure({ code: 1 })), { kind: "exit", code: 1 });
  // Each of these was read as exit code 0, which is a clean scan.
  assert.match(outcome(failure({ code: null, killed: true, signal: "SIGKILL" }), 250), /did not finish within 0\.25 s/);
  assert.match(outcome(failure({ code: null, signal: "SIGKILL" })), /stopped with SIGKILL/);
  assert.match(outcome(failure({ code: "EACCES" })), /could not run/);
  assert.equal(outcome(failure({ code: "ENOENT" })), "not found; install it to scan writes");
});

test(
  "real gitleaks flags a planted secret and passes clean content",
  { skip: gitleaksAvailable ? false : "gitleaks not installed" },
  async () => {
    const rules = join(process.cwd(), "..", "security", "redaction-rules.toml");
    const scanner = makeGitleaksScanner(rules);
    // A fake AWS key for the scanner to catch. Allowlisted so the repo's own
    // redaction scan ignores this one source line; the scanner still sees the raw value.
    const plantedKey = "AKIAIOSFODNN7EXAMPLE wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"; // gitleaks:allow
    const dirty = await scanner.scan(plantedKey);
    assert.equal(dirty.clean, false);
    const clean = await scanner.scan("Team uses Postgres and TypeScript. Nothing secret here.");
    assert.equal(clean.clean, true);
  },
);
