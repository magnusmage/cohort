import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { git, readVaultFile } from "./git.js";
import { loadContext } from "./load.js";
import { loadPolicyFromText } from "./policy.js";
import { createRecord, parseRecord, serializeRecord } from "./record.js";
import { supersedeRecord } from "./supersede.js";

const source = { agent: "claude-code@alice", model: "claude-opus-4-8", commit: "a1b2c3d" };
const AGENT = "claude-code@bob";
const POLICY = loadPolicyFromText(`
defaults: { load: ask, propose: ask, on_write: pull_request }
paths:
  readable: ["facts/**"]
  writable: ["facts/**"]
  deny: []
`);

function verified(text: string) {
  const rec = createRecord({ kind: "fact", text, source });
  rec.meta.status = "verified";
  rec.meta.verified_by = "alice";
  return rec;
}

test("a record that is already superseded cannot be the replacement, so two commands cannot retire both", async () => {
  const base = await mkdtemp(join(tmpdir(), "cohort-supersede-"));
  const root = join(base, "work");
  await git(["init", root]);
  await git(["-C", root, "config", "user.name", "Human"]);
  await git(["-C", root, "config", "user.email", "human@example.com"]);
  const older = verified("Deploys go out on Mondays.");
  const newer = verified("Deploys go out on Thursdays.");
  await mkdir(join(root, "facts"), { recursive: true });
  await writeFile(join(root, `facts/${older.meta.id}.md`), serializeRecord(older));
  await writeFile(join(root, `facts/${newer.meta.id}.md`), serializeRecord(newer));
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "two facts"]);
  const loaded = async (): Promise<string> => (await loadContext(root, POLICY, AGENT)).text;

  assert.equal((await supersedeRecord(root, older.meta.id, newer.meta.id)).status, "superseded");
  assert.match(await loaded(), /Thursdays/, "the replacement is in load");

  // The same command the other way round used to answer "superseded" too, and
  // leave both records out of load.
  const back = await supersedeRecord(root, newer.meta.id, older.meta.id);
  assert.equal(back.status, "error");
  assert.match(back.reason ?? "", /itself superseded/);
  const text = await loaded();
  assert.match(text, /Thursdays/, "the replacement is still in load");
  assert.doesNotMatch(text, /Mondays/, "and the retired record is still out");
  assert.equal(parseRecord(await readVaultFile(root, `facts/${newer.meta.id}.md`)).meta.status, "verified");
  assert.equal(await git(["-C", root, "log", "-1", "--format=%s"]), `memory: supersede ${older.meta.id} with ${newer.meta.id}`, "nothing was committed");
});
