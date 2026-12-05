import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { git } from "./git.js";
import { exportVault, exportVaultReport } from "./portable.js";
import { createRecord, serializeRecord } from "./record.js";

const source = { agent: "claude-code@alice", model: "claude-opus-4-8", commit: "a1b2c3d" };

/** A repository with one good record and, when asked, files that cannot be read as records. */
async function vaultWith(broken: Array<{ path: string; content: string }>): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "cohort-export-"));
  const root = join(base, "work");
  await git(["init", root]);
  await git(["-C", root, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(["-C", root, "config", "user.name", "T"]);
  await git(["-C", root, "config", "user.email", "t@e.com"]);
  const good = createRecord({ kind: "fact", text: "A record that reads.", source });
  await mkdir(join(root, "facts"), { recursive: true });
  await writeFile(join(root, `facts/${good.meta.id}.md`), serializeRecord(good));
  for (const f of broken) {
    await mkdir(join(root, f.path, ".."), { recursive: true });
    await writeFile(join(root, f.path), f.content);
  }
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "seed"]);
  return root;
}

test("an export names every tracked record file it could not read", async () => {
  const root = await vaultWith([
    { path: "facts/broken.md", content: "---\nid: nope\n---\nnot a record" },
    { path: "decisions/notes.md", content: "no frontmatter at all" },
  ]);
  const { document, skipped } = await exportVaultReport(root);
  assert.equal(document.records.length, 1, "the good record is in the document");
  assert.deepEqual(
    skipped.map((s) => s.path),
    ["decisions/notes.md", "facts/broken.md"],
  );
  assert.match(skipped[0]?.reason ?? "", /frontmatter/);
  assert.match(skipped[1]?.reason ?? "", /frontmatter/);
});

test("an export with nothing left out says so by its absence", async () => {
  const root = await vaultWith([]);
  const { document, skipped } = await exportVaultReport(root);
  assert.equal(document.records.length, 1);
  assert.deepEqual(skipped, []);
  assert.deepEqual(await exportVault(root), document, "the document alone is what it was");
});
