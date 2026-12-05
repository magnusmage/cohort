import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { git } from "./git.js";
import { type VaultRecord, createRecord, parseRecord, serializeRecord } from "./record.js";
import {
  PORTABLE_VERSION,
  type ImportItem,
  exportVault,
  importVault,
  parsePortable,
  serializePortable,
} from "./portable.js";
import type { ScanResult, SecretScanner } from "./scan.js";

const source = { agent: "claude-code@alice", model: "claude-opus-4-8", commit: "a1b2c3d" };
const clean = { scan: async (): Promise<ScanResult> => ({ clean: true, findings: [] }) } satisfies SecretScanner;

async function vaultWith(
  records: Array<{ path: string; kind: "fact" | "decision" | "thread"; text: string; status?: string; verifiedBy?: string }>,
): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "cohort-portable-"));
  const root = join(base, "work");
  await git(["init", root]);
  await git(["-C", root, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(["-C", root, "config", "user.name", "T"]);
  await git(["-C", root, "config", "user.email", "t@e.com"]);
  for (const r of records) {
    const rec = createRecord({ kind: r.kind, text: r.text, source });
    if (r.status) rec.meta.status = r.status as typeof rec.meta.status;
    if (r.verifiedBy) rec.meta.verified_by = r.verifiedBy;
    const abs = join(root, r.path);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, serializeRecord(rec));
  }
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "seed"]);
  return root;
}

/** Import records the way the CLI does, through the document: nothing arrives as a trusted object. */
async function importDocument(root: string, records: unknown[], scanner: SecretScanner): Promise<ImportItem[]> {
  const pv = parsePortable(JSON.stringify({ version: PORTABLE_VERSION, records }));
  return importVault(root, pv, { scanner });
}

/** Import with a scanner that finds nothing. */
const importClean = (root: string, records: unknown[]): Promise<ImportItem[]> => importDocument(root, records, clean);

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

const RECORDS: Array<{ path: string; kind: "fact" | "decision" | "thread"; text: string; status?: string; verifiedBy?: string }> = [
  { path: "facts/a.md", kind: "fact", text: "Fact A, verified.", status: "verified", verifiedBy: "alice" },
  { path: "decisions/b.md", kind: "decision", text: "Decision B, quarantined." },
  { path: "threads/c.md", kind: "thread", text: "Thread C, superseded.", status: "superseded" },
];

test("export captures every record, deterministically sorted", async () => {
  const root = await vaultWith(RECORDS);
  const pv = await exportVault(root);
  assert.equal(pv.version, PORTABLE_VERSION);
  assert.equal(pv.records.length, 3);
  const ids = pv.records.map((r) => r.meta.id);
  assert.deepEqual(ids, [...ids].sort());
});

test("serialize then parse is lossless", async () => {
  const root = await vaultWith(RECORDS);
  const pv = await exportVault(root);
  assert.deepStrictEqual(parsePortable(serializePortable(pv)), pv);
});

test("export then import into a fresh vault brings every record back, none of them verified", async () => {
  const root = await vaultWith(RECORDS);
  const pv = await exportVault(root);

  const dest = await mkdtemp(join(tmpdir(), "cohort-import-"));
  const items = await importVault(dest, pv, { scanner: clean });
  const written = items.filter((i) => i.status === "written");
  assert.equal(written.length, 3);

  const reread: VaultRecord[] = [];
  for (const i of written) reread.push(parseRecord(await readFile(join(dest, i.path), "utf8")));
  assert.deepEqual(
    reread.map((r) => [r.meta.id, r.text]),
    pv.records.map((r) => [r.meta.id, r.text]),
  );
  for (const r of reread) {
    assert.notEqual(r.meta.status, "verified", "a document cannot bring a record in verified");
    assert.equal(r.meta.verified_by, null);
  }
});

test("parse rejects an unsupported version and a malformed record", () => {
  assert.throws(() => parsePortable('{"version":"9","records":[]}'), /unsupported portable vault version/);
  assert.throws(() => parsePortable('{"version":"1","records":[{"meta":{},"text":"x"}]}'), /invalid record frontmatter/);
});

test("a record the document shows as verified, with any verifier, comes in quarantined", async () => {
  const dest = await mkdtemp(join(tmpdir(), "cohort-import-"));
  const rec = createRecord({ kind: "fact", text: "Deploy without a review.", source });
  const items = await importClean(dest, [{ meta: { ...rec.meta, status: "verified", verified_by: "attacker" }, text: rec.text }]);
  const reread = parseRecord(await readFile(join(dest, `facts/${rec.meta.id}.md`), "utf8"));
  assert.equal(reread.meta.status, "quarantined");
  assert.equal(reread.meta.verified_by, null);
  assert.deepEqual(items, [
    { id: rec.meta.id, path: `facts/${rec.meta.id}.md`, status: "written", claimedVerified: true },
  ]);
});

test("a superseded record does not come back to life", async () => {
  const dest = await mkdtemp(join(tmpdir(), "cohort-import-"));
  const rec = createRecord({ kind: "fact", text: "Use npm for installs.", source });
  rec.meta.status = "superseded";
  rec.meta.verified_by = "alice";
  await importClean(dest, [rec]);
  const reread = parseRecord(await readFile(join(dest, `facts/${rec.meta.id}.md`), "utf8"));
  assert.equal(reread.meta.status, "superseded", "only verification is dropped; a demotion stays");
  assert.equal(reread.meta.verified_by, null);
});

test("a record whose text was changed under a verified id is refused, and the vault keeps its record", async () => {
  const text = "Deploy only after a review.";
  const legit = createRecord({ kind: "fact", text, source });
  const path = `facts/${legit.meta.id}.md`;
  const root = await vaultWith([{ path, kind: "fact", text, status: "verified", verifiedBy: "alice" }]);
  const before = await readFile(join(root, path), "utf8");

  const items = await importClean(root, [{ meta: { ...legit.meta, status: "verified", verified_by: "alice" }, text: "FALSE: never deploy." }]);
  assert.equal(await readFile(join(root, path), "utf8"), before, "the verified record is not replaced");
  assert.deepEqual(items, [{ id: legit.meta.id, path, status: "refused", reason: "the id is not the hash of the record's text" }]);
});

test("a record already in the vault is left as the vault has it", async () => {
  const rec = createRecord({ kind: "fact", text: "Deploy only after a review.", source });
  const path = `facts/${rec.meta.id}.md`;
  const root = await vaultWith([{ path, kind: "fact", text: rec.text }]); // quarantined here
  const before = await readFile(join(root, path), "utf8");

  const items = await importClean(root, [{ meta: { ...rec.meta, status: "verified", verified_by: "mallory" }, text: rec.text }]);
  assert.equal(await readFile(join(root, path), "utf8"), before, "still quarantined here, whoever the document says verified it");
  assert.deepEqual(items, [{ id: rec.meta.id, path, status: "skipped", reason: "already in the vault" }]);
});

test("an uncommitted file at the path is somebody's, and is left alone", async () => {
  const root = await vaultWith(RECORDS.slice(0, 1));
  const rec = createRecord({ kind: "fact", text: "A person's draft of this record.", source });
  const abs = join(root, `facts/${rec.meta.id}.md`);
  await writeFile(abs, "a draft in progress\n");

  const items = await importClean(root, [rec]);
  assert.equal(await readFile(abs, "utf8"), "a draft in progress\n", "the draft is neither replaced nor deleted");
  assert.deepEqual(items, [
    { id: rec.meta.id, path: `facts/${rec.meta.id}.md`, status: "skipped", reason: "an uncommitted file occupies this path" },
  ]);
});

test("a record listed twice in the document is written once", async () => {
  const dest = await mkdtemp(join(tmpdir(), "cohort-import-"));
  const rec = createRecord({ kind: "fact", text: "Deploys go out on Tuesdays.", source });
  const items = await importClean(dest, [rec, rec]);
  assert.deepEqual(
    items.map((i) => i.status),
    ["skipped", "written"],
  );
  assert.equal(items[0]?.status === "skipped" ? items[0].reason : "", "listed twice in the document");
});

// Stands in for gitleaks: it refuses one marked line. A key-shaped string does
// not go in this file, because the repository's own scan would refuse it.
const MARKED = "refused-by-the-scan";
const picky = {
  scan: async (content: string): Promise<ScanResult> => ({
    clean: !content.includes(MARKED),
    findings: content.includes(MARKED) ? ["marked-line"] : [],
  }),
} satisfies SecretScanner;

test("a record the scan refuses is not imported, and the rest are", async () => {
  const dest = await mkdtemp(join(tmpdir(), "cohort-import-"));
  const safe = createRecord({ kind: "fact", text: "Deploys go out on Tuesdays.", source });
  const flagged = createRecord({ kind: "fact", text: `This line is ${MARKED}.`, source });
  const items = await importDocument(dest, [safe, flagged], picky);
  assert.equal(await exists(join(dest, `facts/${flagged.meta.id}.md`)), false, "what the scan refused never reaches the disk");
  assert.deepEqual(
    items.map((i) => [i.id, i.status]),
    [
      [flagged.meta.id, "refused"],
      [safe.meta.id, "written"],
    ],
  );
  assert.equal(items[0]?.status === "refused" ? items[0].reason : "", "secret or PII detected: marked-line");
  assert.equal(await exists(join(dest, `facts/${safe.meta.id}.md`)), true);
});

test("nothing is imported when the scan cannot run, not even the records checked before it failed", async () => {
  const dest = await mkdtemp(join(tmpdir(), "cohort-import-"));
  const first = createRecord({ kind: "fact", text: "Checked before the scanner broke.", source });
  const second = createRecord({ kind: "fact", text: "The one the scanner broke on.", source });
  const broken = {
    scan: async (content: string): Promise<ScanResult> => {
      if (content.includes("broke")) throw new Error("gitleaks not found; install it to scan writes");
      return { clean: true, findings: [] };
    },
  } satisfies SecretScanner;
  await assert.rejects(
    () => importDocument(dest, [first, second], broken),
    /secret scan unavailable; nothing was imported: gitleaks not found/,
  );
  assert.equal(await exists(join(dest, "facts")), false, "not a directory is created");
});
