import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile as fsReadFile, open, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Vault git transport.
 *
 * Every external process is launched with an argument array through execFile,
 * never a shell. No record field, topic, path, or other caller value is ever
 * interpolated into a command string, so there is no command or argument
 * injection surface here. Branch names derived from caller values go through
 * sanitizeRefSegment first.
 */

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

const MAX_BUFFER = 16 * 1024 * 1024;

/** Run a program with an argv array. No shell, so values are passed literally. */
function run(file: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolveP, rejectP) => {
    execFile(file, args, { cwd, maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr).trim() || err.message;
        rejectP(new GitError(`${file} ${args.join(" ")}: ${detail}`));
      } else {
        resolveP(String(stdout));
      }
    });
  });
}

/** Run git and return trimmed stdout. */
export async function git(args: string[], cwd?: string): Promise<string> {
  return (await run("git", args, cwd)).trim();
}

/**
 * Reduce a caller-supplied label to a safe single git ref segment.
 * Throws if nothing usable remains, so a hostile label cannot become an empty
 * or malformed ref.
 */
export function sanitizeRefSegment(input: string): string {
  const cleaned = input
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  if (!cleaned || cleaned === "@") {
    throw new GitError(`cannot derive a safe ref segment from ${JSON.stringify(input)}`);
  }
  return cleaned;
}

/** A unique, collision-resistant branch name for one writeback. */
export function uniqueBranchName(label = "writeback"): string {
  const seg = sanitizeRefSegment(label);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-").replace("Z", "");
  const rand = randomBytes(3).toString("hex");
  return `cohort/${seg}-${stamp}-${rand}`;
}

/** Resolve the vault's own git root. */
export async function vaultRoot(cwd: string): Promise<string> {
  return resolve(await git(["-C", cwd, "rev-parse", "--show-toplevel"]));
}

/** Read a file inside the vault. Rejects a path that escapes the root. */
export async function readVaultFile(root: string, relPath: string): Promise<string> {
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new GitError(`path escapes the vault: ${relPath}`);
  }
  return fsReadFile(abs, "utf8");
}

/** List tracked files under a pathspec. */
export async function listTracked(root: string, pathspec = "."): Promise<string[]> {
  const out = await git(["-C", root, "ls-files", "--", pathspec]);
  return out ? out.split("\n").filter(Boolean) : [];
}

/**
 * Stage the given paths and commit them, and only them, with DCO sign-off.
 * Returns the commit sha.
 *
 * The pathspec on the commit matters. Without it git commits whatever else is
 * in the index too, so a file someone else staged (a person mid-edit, or
 * another server's record) would ride along under this commit's message.
 */
export async function stageAndCommit(root: string, message: string, paths: string[]): Promise<string> {
  if (paths.length === 0) throw new GitError("refusing to commit with no paths");
  await git(["-C", root, "add", "--", ...paths]);
  // Nothing staged for these paths can mean a landing before this one
  // committed them while it waited its turn. That is a landing that is done,
  // not a failure, as long as a commit holds every path.
  const staged = await git(["-C", root, "diff", "--cached", "--quiet", "--", ...paths]).then(
    () => false,
    () => true,
  );
  if (!staged) {
    if (!(await Promise.all(paths.map((path) => isCommitted(root, path)))).every(Boolean)) {
      throw new GitError(`nothing to commit for: ${paths.join(", ")}`);
    }
    return git(["-C", root, "rev-parse", "HEAD"]);
  }
  await git(["-C", root, "commit", "-s", "-m", message, "--", ...paths]);
  return git(["-C", root, "rev-parse", "HEAD"]);
}

/** True when git tracks the path: it is in the index, so the engine can see it. */
export async function isTracked(root: string, relPath: string): Promise<boolean> {
  return (await git(["-C", root, "ls-files", "--", relPath])).length > 0;
}

/** True when a commit holds the path: it is in the vault, and not only in this checkout's index. */
export async function isCommitted(root: string, relPath: string): Promise<boolean> {
  return git(["-C", root, "cat-file", "-e", `HEAD:${relPath}`]).then(
    () => true,
    () => false,
  );
}

/** True while a rebase is stopped in the vault, which in practice means it hit a conflict. */
export async function rebaseInProgress(root: string): Promise<boolean> {
  for (const marker of ["rebase-merge", "rebase-apply"]) {
    const path = await git(["-C", root, "rev-parse", "--git-path", marker]);
    if (existsSync(resolve(root, path))) return true;
  }
  return false;
}

/**
 * Take a record file back off disk after its landing failed, so that proposing
 * the same record again is not refused as a duplicate of a file that never
 * reached the vault. A record that was committed locally is kept: it only
 * lacks a push. Returns true when something was removed. Never throws: a
 * cleanup problem must not hide the error that triggered the cleanup.
 *
 * `written` is the text the landing wrote. When it is given, a file is removed
 * only if it still holds exactly that text: anything else at the path by now
 * is somebody's, and it stays.
 */
export async function discardUnlanded(root: string, relPath: string, written?: string): Promise<boolean> {
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  const isWhatWasWritten = async (): Promise<boolean> => {
    if (written === undefined) return true;
    return (await fsReadFile(abs, "utf8").catch(() => null)) === written;
  };
  try {
    if (await isCommitted(root, relPath)) return false;
    const ours = await isWhatWasWritten();
    if (!(await isTracked(root, relPath))) {
      if (!ours) return false;
      await rm(abs, { force: true });
      return true;
    }
    // The entry leaves the index first, waiting out a busy index. When the
    // index will not let go at all, the file still goes: with it gone the path
    // reads as free again, and the next landing's `add` replaces the stale entry.
    try {
      await whileIndexIsBusy(() => git(["-C", root, "rm", "--cached", "-q", "--", relPath]));
    } catch {
      if (!ours) return false;
      await rm(abs, { force: true });
      return true;
    }
    if (ours) await rm(abs, { force: true });
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveP) => setTimeout(resolveP, ms));
}

/**
 * Git will not touch the index while another git holds `index.lock`, which is
 * a moment's contention when a person's own git overlaps a landing. The step
 * is tried again for a few seconds, a little longer each time, before its
 * error is passed on.
 */
async function whileIndexIsBusy(step: () => Promise<string>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await step();
      return;
    } catch (err) {
      if (attempt >= 13 || !/index\.lock/.test(err instanceof Error ? err.message : String(err))) throw err;
      await sleep(50 * (attempt + 1));
    }
  }
}

/** True when a process with this id is running. */
function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process is there and belongs to somebody else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The landing lock, kept in the repository's own folder next to index.lock. */
const LANDING_LOCK = "cohort-landing.lock";
/** How long a landing waits for the one before it before it gives up with an error. */
const LANDING_WAIT_MS = 30_000;
/** A lock whose holder is gone is taken over once it is this old. */
const DEAD_HOLDER_MS = 10_000;
/** No landing takes this long: each of its git commands is stopped long before. */
const ABANDONED_MS = 15 * 60_000;
/** How long a refusal to make the lock file passes for a moment's contention before it is reported. */
const MOMENT_MS = 2_000;

/** Make the lock file, and only when it is not there. It holds the holder's process id. */
async function createExclusive(path: string): Promise<void> {
  const handle = await open(path, "wx");
  await handle.writeFile(`${process.pid}\n`).catch(() => undefined);
  await handle.close().catch(() => undefined);
}

/**
 * One landing at a time in a checkout, across every process that writes to it.
 *
 * A landing is several git commands: pull, add, commit, push. Two agents, each
 * with its own server process, write to one checkout, and interleaved those
 * commands collide on git's index and ref locks. A landing that failed after
 * its `add` left the record staged, and the next proposal of that record was
 * refused as a duplicate of a file no commit held. The lock is a file created
 * with `wx`, so only one caller can create it; the others wait. A lock left by
 * a process that died, or held far longer than any landing takes, is taken
 * over, and a rename makes sure only one waiter can take it.
 *
 * `create` makes the lock file. It is a parameter so that a test can make the
 * system refuse.
 *
 * Returns the function that releases it. The caller runs its landing between
 * the two.
 */
export async function acquireLandingLock(
  root: string,
  create: (path: string) => Promise<void> = createExclusive,
): Promise<() => Promise<void>> {
  const commonDir = (await git(["-C", root, "rev-parse", "--git-common-dir"])).trim();
  const path = resolve(root, commonDir, LANDING_LOCK);
  const started = Date.now();
  let refusedSince: number | undefined;
  for (;;) {
    try {
      await create(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") {
        refusedSince = undefined;
        if (await takeOverAbandoned(path)) continue;
        if (Date.now() - started >= LANDING_WAIT_MS) {
          throw new GitError("another write is landing in this vault; wait a moment and propose the record again");
        }
        await sleep(20 + Math.floor(Math.random() * 30));
        continue;
      }
      if (code === "EPERM" || code === "EBUSY") {
        // Windows answers this for a moment while another process deletes the
        // file. That is neither a lock somebody holds nor a folder that cannot
        // be written in. A refusal that stays is the latter, and is the error.
        refusedSince ??= Date.now();
        if (Date.now() - refusedSince < MOMENT_MS) {
          await sleep(5 + Math.floor(Math.random() * 10));
          continue;
        }
      }
      throw err;
    }
    return async () => {
      // A release that stays undone would hold the checkout until this process
      // ends, so it is tried again before it is reported.
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rm(path, { force: true });
          return;
        } catch (err) {
          if (attempt >= 8) throw err;
          await sleep(25 * (attempt + 1));
        }
      }
    };
  }
}

/** Take the lock over from a holder that cannot release it. True when the caller should try again at once. */
async function takeOverAbandoned(path: string): Promise<boolean> {
  let holder: string;
  let ageMs: number;
  try {
    holder = ((await fsReadFile(path, "utf8")).trim().split(/\s+/)[0] ?? "");
    ageMs = Date.now() - (await stat(path)).mtimeMs;
  } catch {
    return false; // released, or being written, between the two reads
  }
  const pid = Number(holder);
  const abandoned = ageMs > ABANDONED_MS || (ageMs > DEAD_HOLDER_MS && !isRunning(pid));
  if (!abandoned) return false;
  // Only one waiter can rename the file away; the others find it gone or taken, and try again.
  const aside = `${path}.abandoned.${process.pid}`;
  await rename(path, aside).catch(() => null);
  await rm(aside, { force: true }).catch(() => null);
  return true;
}

export async function currentBranch(root: string): Promise<string> {
  return git(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"]);
}

export async function revParse(root: string, ref: string): Promise<string> {
  return git(["-C", root, "rev-parse", ref]);
}

/** The vault's default branch, or "main" when it cannot be resolved. */
export async function defaultBranch(root: string): Promise<string> {
  try {
    const ref = await git(["-C", root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    return ref.replace(/^origin\//, "");
  } catch {
    return "main";
  }
}

export async function createBranch(root: string, name: string): Promise<void> {
  // checkout -b works on every git; switch is newer and the project targets old git.
  await git(["-C", root, "checkout", "-b", name]);
}

export async function push(root: string, branch: string, setUpstream = false): Promise<void> {
  const args = ["-C", root, "push"];
  if (setUpstream) args.push("-u");
  args.push("origin", branch);
  await git(args);
}

/** Open a pull request. Injectable so the orchestrator is testable without GitHub. */
export type PrOpener = (p: {
  root: string;
  base: string;
  head: string;
  title: string;
  body: string;
}) => Promise<string>;

/** Default opener: gh pr create with an argv array (no shell). Returns the PR URL. */
export const ghPrOpener: PrOpener = async ({ root, base, head, title, body }) =>
  (await run("gh", ["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body], root)).trim();

export interface WriteRequest {
  onWrite: "direct_commit" | "pull_request";
  message: string;
  paths: string[];
  label?: string;
  title?: string;
  body?: string;
}

export interface WriteResult {
  mode: "direct_commit" | "pull_request";
  commit: string;
  branch: string;
  prUrl?: string;
}

/**
 * Land a write per the on_write mode.
 *
 * pull_request always creates a fresh branch and commits there, so a
 * pull_request write can never land on the default branch directly. The policy
 * decision of which mode to use lives in the write gate (a later ticket); this
 * module only carries it out.
 *
 * A landing that cannot finish throws and leaves the vault usable: never
 * stopped inside a rebase. The caller owns the record file (see the gate).
 */
export async function landWrite(
  root: string,
  req: WriteRequest,
  opts: { prOpener?: PrOpener } = {},
): Promise<WriteResult> {
  const base = await defaultBranch(root);

  if (req.onWrite === "direct_commit") {
    // One landing at a time in this checkout, whichever process it comes from.
    const release = await acquireLandingLock(root);
    try {
      return await landDirectCommit(root, req, base);
    } finally {
      // A release that fails must not turn a landing that is done into an error.
      await release().catch(() => undefined);
    }
  }

  const branch = uniqueBranchName(req.label ?? "writeback");
  await createBranch(root, branch);
  const commit = await stageAndCommit(root, req.message, req.paths);
  await push(root, branch, true);
  const opener = opts.prOpener ?? ghPrOpener;
  const prUrl = await opener({
    root,
    base,
    head: branch,
    title: req.title ?? req.message.split("\n", 1)[0] ?? req.message,
    body: req.body ?? "",
  });
  return { mode: "pull_request", commit, branch, prUrl };
}

/** A direct-commit landing. The caller holds the landing lock. */
async function landDirectCommit(root: string, req: WriteRequest, base: string): Promise<WriteResult> {
  // A landing that stopped between its add and its commit leaves its record
  // staged, and a pull refuses to run over a staged entry. This landing writes
  // the same paths anyway, so such an entry goes first; the file stays.
  for (const path of req.paths) {
    if ((await isTracked(root, path)) && !(await isCommitted(root, path))) {
      await whileIndexIsBusy(() => git(["-C", root, "rm", "--cached", "-q", "--", path]));
    }
  }
  // A rebase stopped in the vault belongs to whoever started it. Nothing can
  // be committed inside that state, and switching the checkout away from it
  // would leave their `git rebase --continue` unable to finish.
  if (await rebaseInProgress(root)) {
    throw new GitError("the vault is in the middle of a rebase; finish or abort it before writing");
  }
  if ((await currentBranch(root)) !== base) {
    await git(["-C", root, "checkout", base]);
  }
  try {
    await git(["-C", root, "pull", "--rebase"]);
  } catch {
    // A pull that stops on a conflict leaves the vault mid-rebase. No rebase
    // was in progress a moment ago, so this one is the pull's own, and it is
    // taken back out. Nothing can commit inside that state, so report the
    // divergence instead of going on to a commit that cannot succeed.
    if (await rebaseInProgress(root)) {
      await git(["-C", root, "rebase", "--abort"]);
      throw new GitError(
        "the vault has diverged from its remote with conflicting changes: pull and resolve them by hand before writing again",
      );
    }
    // Best-effort: offline, no upstream yet, or a dirty tree. The commit and
    // push still run, and the push reports a remote that cannot take them.
  }
  const commit = await stageAndCommit(root, req.message, req.paths);
  await push(root, base);
  return { mode: "direct_commit", commit, branch: base };
}
