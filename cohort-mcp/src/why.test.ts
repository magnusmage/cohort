import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { git } from "./git.js";
import { createRecord, serializeRecord } from "./record.js";
import { explainRecord } from "./why.js";

const source = { agent: "claude-code@alice", model: "claude-opus-4-8", commit: "a1b2c3d" };

async function setupVault(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "cohort-why-"));
  const root = join(base, "work");
  await git(["init", root]);
  await git(["-C", root, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(["-C", root, "config", "user.name", "Alice Reviewer"]);
  await git(["-C", root, "config", "user.email", "alice@example.com"]);
  return root;
}

test("explainRecord returns claimed provenance and git history", async () => {
  const root = await setupVault();
  const rec = createRecord({ kind: "fact", text: "Postgres is the primary store.", source });
  await mkdir(join(root, "facts"), { recursive: true });
  const path = `facts/${rec.meta.id}.md`;
  await writeFile(join(root, path), serializeRecord(rec));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "memory: add fact"]);

  const why = await explainRecord(root, rec.meta.id);
  assert.equal(why.found, true);
  assert.equal(why.path, path);
  assert.equal(why.kind, "fact");
  assert.equal(why.claimed?.agent, "claude-code@alice");
  assert.equal(why.claimed?.model, "claude-opus-4-8");
  assert.equal(why.history?.commitCount, 1);
  assert.equal(why.history?.firstSeen?.author, "Alice Reviewer");
  assert.equal(why.history?.firstSeen?.subject, "memory: add fact");
  assert.match(why.preview ?? "", /Postgres is the primary store/);
});

test("explainRecord tracks the first and last change across commits", async () => {
  const root = await setupVault();
  const rec = createRecord({ kind: "fact", text: "Deploys need two approvals.", source });
  await mkdir(join(root, "facts"), { recursive: true });
  const path = `facts/${rec.meta.id}.md`;
  await writeFile(join(root, path), serializeRecord(rec));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "add"]);

  // A later human change: verify in place.
  rec.meta.status = "verified";
  rec.meta.verified_by = "alice";
  await writeFile(join(root, path), serializeRecord(rec));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "verify"]);

  const why = await explainRecord(root, rec.meta.id);
  assert.equal(why.history?.commitCount, 2);
  assert.equal(why.history?.firstSeen?.subject, "add");
  assert.equal(why.history?.lastChanged?.subject, "verify");
});

test("history is this record's, not another record's that git pairs with it", async () => {
  const root = await setupVault();
  const first = createRecord({ kind: "fact", text: "Backups run nightly at two.", source });
  const second = createRecord({ kind: "fact", text: "Backups run hourly at nine.", source });
  await mkdir(join(root, "facts"), { recursive: true });
  const firstPath = `facts/${first.meta.id}.md`;
  await writeFile(join(root, firstPath), serializeRecord(first));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "add the first record"]);
  // One commit takes the first record out and puts the second in, as a person
  // tidying records would. Two files of about the same size in one commit are
  // what git's rename detection pairs.
  await git(["-C", root, "rm", "-q", "--", firstPath]);
  await mkdir(join(root, "facts"), { recursive: true }); // git rm took the emptied directory too
  await writeFile(join(root, `facts/${second.meta.id}.md`), serializeRecord(second));
  await git(["-C", root, "add", "--", `facts/${second.meta.id}.md`]);
  await git(["-C", root, "-c", "user.name=Bob", "commit", "-m", "replace the first record with the second"]);

  const why = await explainRecord(root, second.meta.id);
  assert.equal(why.history?.firstSeen?.subject, "replace the first record with the second");
  assert.equal(why.history?.firstSeen?.author, "Bob");
  assert.equal(why.history?.commitCount, 1, "the first record's commit is not this record's");
});

test("history starts where this record arrived at a path another record held", async () => {
  const root = await setupVault();
  const first = createRecord({ kind: "fact", text: "Deploys go out on Mondays.", source });
  const second = createRecord({ kind: "fact", text: "Deploys go out on Thursdays.", source });
  const path = "facts/deploy-day.md";
  await mkdir(join(root, "facts"), { recursive: true });
  await writeFile(join(root, path), serializeRecord(first));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "add the first record"]);
  // The same file now holds another record.
  await writeFile(join(root, path), serializeRecord(second));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "-c", "user.name=Bob", "commit", "-m", "replace the first record with the second"]);

  const why = await explainRecord(root, second.meta.id);
  assert.equal(why.history?.firstSeen?.subject, "replace the first record with the second");
  assert.equal(why.history?.commitCount, 1);
});

test("explainRecord reports a missing record", async () => {
  const root = await setupVault();
  const why = await explainRecord(root, "f-zzzzzzzzzzzz");
  assert.equal(why.found, false);
  assert.match(why.note ?? "", /no record/);
});
