import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { git } from "./git.js";
import { loadContext } from "./load.js";
import { loadPolicyFromText } from "./policy.js";
import { createRecord, parseRecord, serializeRecord } from "./record.js";
import { readVaultFile } from "./git.js";
import { supersedeRecord } from "./supersede.js";
import { verifyRecords } from "./verify.js";

const source = { agent: "claude-code@alice", model: "claude-opus-4-8", commit: "a1b2c3d" };
const POLICY = loadPolicyFromText(`
defaults: { load: ask, propose: ask, on_write: pull_request }
paths:
  readable: ["facts/**"]
  writable: ["facts/**"]
  deny: []
`);

async function setupVaultWithFact(text: string): Promise<{ root: string; id: string; path: string }> {
  const base = await mkdtemp(join(tmpdir(), "cohort-verify-"));
  const root = join(base, "work");
  await git(["init", root]);
  await git(["-C", root, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(["-C", root, "config", "user.name", "Human"]);
  await git(["-C", root, "config", "user.email", "human@example.com"]);
  await git(["-C", root, "config", "commit.gpgsign", "false"]);
  const record = createRecord({ kind: "fact", text, source });
  const path = `facts/${record.meta.id}.md`;
  await mkdir(join(root, "facts"), { recursive: true });
  await writeFile(join(root, path), serializeRecord(record));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "seed"]);
  return { root, id: record.meta.id, path };
}

test("verify promotes a quarantined record and commits the change", async () => {
  const { root, id, path } = await setupVaultWithFact("API gateway rate-limits at 100 req/s.");
  const results = await verifyRecords(root, [id], "alice");
  assert.equal(results[0]?.status, "verified");

  const record = parseRecord(await readVaultFile(root, path));
  assert.equal(record.meta.status, "verified");
  assert.equal(record.meta.verified_by, "alice");

  const message = await git(["-C", root, "log", "-1", "--format=%s"]);
  assert.match(message, /verify/);
});

test("verify is idempotent and reports not-found", async () => {
  const { root, id } = await setupVaultWithFact("Some fact.");
  assert.equal((await verifyRecords(root, [id], "alice"))[0]?.status, "verified");
  assert.equal((await verifyRecords(root, [id], "alice"))[0]?.status, "already-verified");
  assert.equal((await verifyRecords(root, ["f-ffffffffffff"], "alice"))[0]?.status, "not-found");
});

test("a verified record then loads as verified-first", async () => {
  const { root, id } = await setupVaultWithFact("Verified after promotion.");
  await verifyRecords(root, [id], "alice");
  const result = await loadContext(root, POLICY, "claude-code@bob");
  assert.match(result.text, /verified by alice/);
  assert.match(result.text, /1 verified, 0 unverified/);
});

/** Commit a second file, listed before facts/ by git, that claims the id with other text. */
async function addLookAlike(root: string, id: string): Promise<string> {
  const lookAlike = createRecord({ kind: "decision", text: "A look-alike that only claims the id.", source });
  lookAlike.meta.id = id;
  const twin = "decisions/look-alike.md";
  await mkdir(join(root, "decisions"), { recursive: true });
  await writeFile(join(root, twin), serializeRecord(lookAlike));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "a look-alike appears"]);
  return twin;
}

async function statusOf(root: string, path: string): Promise<{ status: string; verifiedBy: string | null }> {
  const { status, verified_by } = parseRecord(await readVaultFile(root, path)).meta;
  return { status, verifiedBy: verified_by };
}

test("verify refuses an id that two tracked files carry, and promotes neither", async () => {
  const { root, id, path } = await setupVaultWithFact("Deploy only after a review.");
  const twin = await addLookAlike(root, id);

  const [result] = await verifyRecords(root, [id], "alice");
  assert.equal(result?.status, "error");
  assert.match(result?.reason ?? "", new RegExp(`2 tracked files carry the id ${id}: ${twin}, ${path}`));
  for (const file of [twin, path]) {
    assert.deepEqual(await statusOf(root, file), { status: "quarantined", verifiedBy: null }, `${file} was not promoted`);
  }
  assert.equal(await git(["-C", root, "log", "-1", "--format=%s"]), "a look-alike appears", "nothing was committed");
});

test("the refusal is per id: other records in the same run are still verified", async () => {
  const { root, id } = await setupVaultWithFact("Deploy only after a review.");
  const other = createRecord({ kind: "fact", text: "Backups run nightly at two.", source });
  const otherPath = `facts/${other.meta.id}.md`;
  await writeFile(join(root, otherPath), serializeRecord(other));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "another record"]);
  await addLookAlike(root, id);

  const results = await verifyRecords(root, [id, other.meta.id], "alice");
  assert.deepEqual(
    results.map((r) => [r.id, r.status]),
    [
      [id, "error"],
      [other.meta.id, "verified"],
    ],
  );
});

test("supersede refuses an id that two tracked files carry, and changes neither record", async () => {
  const { root, id, path } = await setupVaultWithFact("Deploy only after a review.");
  const other = createRecord({ kind: "fact", text: "Deploy only after two reviews.", source });
  const otherPath = `facts/${other.meta.id}.md`;
  await writeFile(join(root, otherPath), serializeRecord(other));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "another record"]);
  assert.deepEqual(await supersedeRecord(root, "f-ffffffffffff", other.meta.id), {
    oldId: "f-ffffffffffff",
    newId: other.meta.id,
    status: "not-found",
    reason: "no record f-ffffffffffff",
  });
  await addLookAlike(root, id);

  const result = await supersedeRecord(root, id, other.meta.id);
  assert.equal(result.status, "error");
  assert.match(result.reason ?? "", /2 tracked files carry the id/);
  assert.deepEqual(await statusOf(root, path), { status: "quarantined", verifiedBy: null }, "the old record was not retired");
  assert.equal(parseRecord(await readVaultFile(root, otherPath)).meta.supersedes, null);
});
