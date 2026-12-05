import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  type PrOpener,
  createBranch,
  discardUnlanded,
  git,
  isTracked,
  landWrite,
  listTracked,
  readVaultFile,
  rebaseInProgress,
  revParse,
  sanitizeRefSegment,
  stageAndCommit,
  uniqueBranchName,
  vaultRoot,
} from "./git.js";

/** A bare remote plus a configured working clone with one seed commit on main. */
async function setupRepo(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "cohort-git-"));
  const remote = join(base, "remote.git");
  const work = join(base, "work");
  await git(["init", "--bare", remote]);
  await git(["clone", remote, work]);
  // Name the unborn branch main without git init -b (keeps old git happy).
  await git(["-C", work, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(["-C", work, "config", "user.name", "Test"]);
  await git(["-C", work, "config", "user.email", "test@example.com"]);
  await git(["-C", work, "config", "commit.gpgsign", "false"]);
  await mkdir(join(work, "facts"), { recursive: true });
  await writeFile(join(work, "facts", "seed.md"), "# seed\n");
  await git(["-C", work, "add", "-A"]);
  await git(["-C", work, "commit", "-m", "init"]);
  await git(["-C", work, "push", "-u", "origin", "main"]);
  return work;
}

test("vaultRoot resolves and readVaultFile refuses escape", async () => {
  const root = await setupRepo();
  assert.equal(await vaultRoot(root), root);
  assert.match(await readVaultFile(root, "facts/seed.md"), /# seed/);
  await assert.rejects(() => readVaultFile(root, "../outside.md"), /escapes the vault/);
});

test("listTracked returns tracked files", async () => {
  const root = await setupRepo();
  assert.deepEqual(await listTracked(root, "facts"), ["facts/seed.md"]);
});

test("pull_request write branches and never touches the default branch", async () => {
  const root = await setupRepo();
  const mainBefore = await revParse(root, "main");

  const calls: Array<{ base: string; head: string }> = [];
  const fakeOpener: PrOpener = async ({ base, head }) => {
    calls.push({ base, head });
    return "https://example.test/pr/1";
  };

  await writeFile(join(root, "facts", "new.md"), "# new fact\n");
  const result = await landWrite(
    root,
    { onWrite: "pull_request", message: "feat: add a fact", paths: ["facts/new.md"], label: "add-fact" },
    { prOpener: fakeOpener },
  );

  assert.equal(result.mode, "pull_request");
  assert.equal(result.prUrl, "https://example.test/pr/1");
  assert.match(result.branch, /^cohort\/add-fact-/);
  assert.equal(await revParse(root, "main"), mainBefore, "default branch must be unchanged");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.base, "main");
  assert.equal(calls[0]?.head, result.branch);

  const body = await git(["-C", root, "log", "-1", "--format=%B", result.branch]);
  assert.match(body, /Signed-off-by:/, "commit must carry a DCO sign-off");
});

test("direct_commit advances the default branch", async () => {
  const root = await setupRepo();
  const mainBefore = await revParse(root, "main");
  await writeFile(join(root, "facts", "direct.md"), "# direct\n");
  const result = await landWrite(root, {
    onWrite: "direct_commit",
    message: "feat: direct fact",
    paths: ["facts/direct.md"],
  });
  assert.equal(result.mode, "direct_commit");
  assert.equal(result.branch, "main");
  assert.notEqual(await revParse(root, "main"), mainBefore, "main should advance");
});

test("hostile filename is handled literally (argv, not a shell)", async () => {
  const root = await setupRepo();
  const hostile = "facts/weird ; rm -rf x.md";
  await writeFile(join(root, hostile), "safe\n");
  await createBranch(root, uniqueBranchName("hostile"));
  await stageAndCommit(root, "test: commit a hostile filename", [hostile]);
  const tracked = await listTracked(root, "facts");
  assert.ok(tracked.includes(hostile), "the literal filename should be committed, nothing executed");
});

test("sanitizeRefSegment cleans and rejects", () => {
  assert.equal(sanitizeRefSegment("feat: add #1!"), "feat-add-1");
  assert.equal(sanitizeRefSegment("a..b"), "a-b");
  assert.throws(() => sanitizeRefSegment("..."), /safe ref segment/);
  assert.throws(() => sanitizeRefSegment(""), /safe ref segment/);
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("stageAndCommit commits only the given paths, and leaves what someone else staged", async () => {
  const root = await setupRepo();
  await writeFile(join(root, "facts", "agent.md"), "agent\n");
  await writeFile(join(root, "facts", "human.md"), "human\n");
  await git(["-C", root, "add", "facts/agent.md", "facts/human.md"]);
  const sha = await stageAndCommit(root, "memory: add fact", ["facts/agent.md"]);
  assert.equal(await git(["-C", root, "show", "--format=", "--name-only", sha]), "facts/agent.md");
  assert.equal(await git(["-C", root, "status", "--porcelain"]), "A  facts/human.md");
  await assert.rejects(() => git(["-C", root, "cat-file", "-e", `${sha}:facts/human.md`]));
});

test("discardUnlanded removes a record that never committed and keeps one that did", async () => {
  const root = await setupRepo();
  const rel = "facts/record.md";
  const abs = join(root, rel);

  await writeFile(abs, "written, never staged\n");
  assert.equal(await discardUnlanded(root, rel), true);
  assert.equal(await exists(abs), false);

  await writeFile(abs, "staged, never committed\n");
  await git(["-C", root, "add", "--", rel]);
  assert.equal(await isTracked(root, rel), true);
  assert.equal(await discardUnlanded(root, rel), true);
  assert.equal(await exists(abs), false);
  assert.equal(await isTracked(root, rel), false);

  await writeFile(abs, "committed locally, never pushed\n");
  await stageAndCommit(root, "memory: add fact", [rel]);
  assert.equal(await discardUnlanded(root, rel), false);
  assert.equal(await exists(abs), true);

  // A path outside the vault is refused, and whatever sits there is left alone.
  const outside = join(dirname(root), "outside.md");
  await writeFile(outside, "keep\n");
  assert.equal(await discardUnlanded(root, "../outside.md"), false);
  assert.equal(await exists(outside), true);

  // Given the text the landing wrote, a file that holds something else by now stays.
  const draft = "facts/draft.md";
  await writeFile(join(root, draft), "somebody's draft, not what the landing wrote\n");
  assert.equal(await discardUnlanded(root, draft, "what the landing wrote\n"), false);
  assert.equal(await exists(join(root, draft)), true);
  assert.equal(await discardUnlanded(root, draft, "somebody's draft, not what the landing wrote\n"), true);
  assert.equal(await exists(join(root, draft)), false);
});

/** Commit one change to facts/seed.md locally and push a conflicting one from a second clone. */
async function diverge(root: string): Promise<void> {
  const base = dirname(root);
  const other = join(base, "other");
  await git(["clone", join(base, "remote.git"), other]);
  await git(["-C", other, "checkout", "-q", "-B", "main", "origin/main"]);
  await git(["-C", other, "config", "user.name", "Test"]);
  await git(["-C", other, "config", "user.email", "test@example.com"]);
  await git(["-C", other, "config", "commit.gpgsign", "false"]);
  await writeFile(join(root, "facts", "seed.md"), "# ours\n");
  await git(["-C", root, "commit", "-qam", "ours"]);
  await writeFile(join(other, "facts", "seed.md"), "# theirs\n");
  await git(["-C", other, "commit", "-qam", "theirs"]);
  await git(["-C", other, "push", "-q", "origin", "main"]);
}

test("a direct_commit into a diverged vault fails cleanly instead of leaving it mid-rebase", async () => {
  const root = await setupRepo();
  await diverge(root);

  await writeFile(join(root, "facts", "new.md"), "new\n");
  await assert.rejects(
    () => landWrite(root, { onWrite: "direct_commit", message: "memory: add fact", paths: ["facts/new.md"] }),
    /diverged from its remote with conflicting changes/,
  );
  assert.equal(await rebaseInProgress(root), false, "the vault must not be left inside a rebase");
  await assert.rejects(() => git(["-C", root, "cat-file", "-e", "HEAD:facts/new.md"]), "nothing must be committed");
  assert.match(await readVaultFile(root, "facts/new.md"), /new/, "the caller still owns the file it wrote");
  // The conflicting local commit is intact, for a human to resolve.
  assert.match(await git(["-C", root, "log", "-1", "--format=%s", "main"]), /ours/);
});

test("a landing is refused while a rebase is stopped in the vault, and the rebase is left alone", async () => {
  const root = await setupRepo();
  await writeFile(join(root, "facts", "second.md"), "second\n");
  await git(["-C", root, "add", "--", "facts/second.md"]);
  await git(["-C", root, "commit", "-qm", "second"]);
  await git(["-C", root, "push", "-q", "origin", "main"]);
  // Someone stopped an interactive rebase on the first commit to edit it. The
  // tree is clean, so nothing but the rebase state stands in the way.
  await git(["-C", root, "-c", "sequence.editor=sed -i 1s/^pick/edit/", "rebase", "-i", "HEAD~1"]);
  assert.equal(await rebaseInProgress(root), true);
  const headBefore = await revParse(root, "HEAD");

  await writeFile(join(root, "facts", "new.md"), "new\n");
  await assert.rejects(
    () => landWrite(root, { onWrite: "direct_commit", message: "memory: add fact", paths: ["facts/new.md"] }),
    /in the middle of a rebase/,
  );
  assert.equal(await rebaseInProgress(root), true, "a rebase the landing did not start is not aborted");
  assert.equal(await revParse(root, "HEAD"), headBefore, "and the checkout is not moved off it");
  await assert.rejects(() => git(["-C", root, "cat-file", "-e", "HEAD:facts/new.md"]), "nothing is committed");

  // The person's rebase still finishes. Then the same write lands.
  await git(["-C", root, "-c", "core.editor=true", "rebase", "--continue"]);
  assert.equal(await rebaseInProgress(root), false);
  const result = await landWrite(root, { onWrite: "direct_commit", message: "memory: add fact", paths: ["facts/new.md"] });
  assert.equal(result.mode, "direct_commit");
});

test("without a remote the commit still lands locally, and is kept for the next push", async () => {
  const root = await setupRepo();
  const remote = join(dirname(root), "remote.git");
  const moved = `${remote}.moved`;
  await rename(remote, moved);
  try {
    await writeFile(join(root, "facts", "offline.md"), "offline\n");
    await assert.rejects(() =>
      landWrite(root, { onWrite: "direct_commit", message: "memory: add fact", paths: ["facts/offline.md"] }),
    );
    assert.equal(await isTracked(root, "facts/offline.md"), true, "committed locally while offline");
    assert.equal(await discardUnlanded(root, "facts/offline.md"), false, "a committed record is never discarded");
  } finally {
    await rename(moved, remote);
  }
});
