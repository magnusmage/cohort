import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  type PrOpener,
  createBranch,
  currentBranch,
  git,
  landWrite,
  listTracked,
  readVaultFile,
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

/** The writeback branches, local and on the remote. Empty once a landing left nothing behind. */
async function writebackBranches(root: string): Promise<string[]> {
  const refs = await git(["-C", root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  return refs.split("\n").filter((r) => r.includes("/cohort/"));
}

async function worktreeCount(root: string): Promise<number> {
  return (await git(["-C", root, "worktree", "list"])).trim().split("\n").length;
}

test("a pull_request write leaves the checkout alone, and the next one does not stack on it", async () => {
  const root = await setupRepo();
  const opener: PrOpener = async ({ head }) => `https://example.test/pr/${head}`;
  const write = async (name: string) => {
    await writeFile(join(root, "facts", name), `# ${name}\n`);
    return landWrite(
      root,
      { onWrite: "pull_request", message: `feat: ${name}`, paths: [`facts/${name}`], label: name.replace(".md", "") },
      { prOpener: opener },
    );
  };
  const first = await write("first.md");
  const second = await write("second.md");

  assert.equal(await currentBranch(root), "main", "the checkout stays on the default branch");
  assert.equal((await git(["-C", root, "rev-list", "--count", `origin/main..${second.branch}`])).trim(), "1", "the second pull request carries one commit");
  const secondTree = await git(["-C", root, "ls-tree", "-r", "--name-only", second.branch, "facts"]);
  assert.match(secondTree, /facts\/second\.md/);
  assert.doesNotMatch(secondTree, /facts\/first\.md/, "the first record is not in the second pull request");
  assert.equal(await worktreeCount(root), 1, "no worktree is left behind");
  await assert.rejects(() => access(join(root, "facts", "second.md")), "the record is on its branch, not left in the checkout");
  assert.ok((await revParse(root, first.branch)).length > 0, "the first branch still exists locally");
});

test("a pull_request write starts at the remote's tip, not at unpushed local commits", async () => {
  const root = await setupRepo();
  await writeFile(join(root, "facts", "wip.md"), "# work in progress\n");
  await git(["-C", root, "add", "-A"]);
  await git(["-C", root, "commit", "-m", "wip: not for anyone else"]);
  const remoteTip = await revParse(root, "origin/main");

  await writeFile(join(root, "facts", "new.md"), "# new\n");
  const result = await landWrite(
    root,
    { onWrite: "pull_request", message: "feat: new", paths: ["facts/new.md"] },
    { prOpener: async () => "https://example.test/pr/1" },
  );

  assert.equal(await revParse(root, `${result.branch}^`), remoteTip, "the branch starts where the remote is");
  const tree = await git(["-C", root, "ls-tree", "-r", "--name-only", result.branch, "facts"]);
  assert.doesNotMatch(tree, /wip\.md/, "the unpushed commit is not in the pull request");
  assert.equal(await currentBranch(root), "main", "the checkout still holds the unpushed commit");
});

test("a pull_request write whose pull request cannot be opened leaves nothing behind, and goes through when tried again", async () => {
  const root = await setupRepo();
  await writeFile(join(root, "facts", "new.md"), "# new\n");
  const request = { onWrite: "pull_request" as const, message: "feat: new", paths: ["facts/new.md"] };

  await assert.rejects(
    () => landWrite(root, request, { prOpener: async () => { throw new Error("gh: not logged in"); } }),
    /gh: not logged in.*nothing was left behind/,
  );
  assert.deepEqual(await writebackBranches(root), [], "no writeback branch, local or remote");
  assert.equal(await worktreeCount(root), 1, "no worktree is left behind");
  assert.equal(await currentBranch(root), "main");
  await assert.rejects(() => access(join(root, "facts", "new.md")), "the record is not left in the checkout");

  await writeFile(join(root, "facts", "new.md"), "# new\n");
  const result = await landWrite(root, request, { prOpener: async () => "https://example.test/pr/1" });
  assert.equal(result.mode, "pull_request");
});

test("a pull_request write whose push fails leaves no branch behind", async () => {
  const root = await setupRepo();
  const remote = (await git(["-C", root, "remote", "get-url", "origin"])).trim();
  await rename(remote, `${remote}.gone`);
  try {
    await writeFile(join(root, "facts", "new.md"), "# new\n");
    await assert.rejects(
      () => landWrite(root, { onWrite: "pull_request", message: "feat: new", paths: ["facts/new.md"] }, { prOpener: async () => "https://example.test/pr/1" }),
      /push [\s\S]*does not appear to be a git repository[\s\S]*nothing was left behind/,
    );
  } finally {
    await rename(`${remote}.gone`, remote);
  }
  assert.deepEqual(await writebackBranches(root), []);
  assert.equal(await worktreeCount(root), 1);
  assert.equal(await currentBranch(root), "main");
  await assert.rejects(() => access(join(root, "facts", "new.md")));
});

test("two pull_request writes at once each get a branch of their own", async () => {
  const root = await setupRepo();
  const opener: PrOpener = async ({ head }) => `https://example.test/pr/${head}`;
  await writeFile(join(root, "facts", "a.md"), "# a\n");
  await writeFile(join(root, "facts", "b.md"), "# b\n");
  const [a, b] = await Promise.all([
    landWrite(root, { onWrite: "pull_request", message: "feat: a", paths: ["facts/a.md"] }, { prOpener: opener }),
    landWrite(root, { onWrite: "pull_request", message: "feat: b", paths: ["facts/b.md"] }, { prOpener: opener }),
  ]);
  assert.notEqual(a.branch, b.branch);
  for (const [result, mine, theirs] of [[a, "a", "b"], [b, "b", "a"]] as const) {
    const count = (await git(["-C", root, "rev-list", "--count", `origin/main..${result.branch}`])).trim();
    assert.equal(count, "1", `the branch for ${mine} carries one commit`);
    const tree = await git(["-C", root, "ls-tree", "-r", "--name-only", result.branch, "facts"]);
    assert.match(tree, new RegExp(`facts/${mine}\\.md`), `the branch for ${mine} holds its record`);
    assert.doesNotMatch(tree, new RegExp(`facts/${theirs}\\.md`), `the branch for ${mine} does not hold the other record`);
  }
  assert.equal(await currentBranch(root), "main");
  assert.equal(await worktreeCount(root), 1);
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
