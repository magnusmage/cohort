import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { listTracked, readVaultFile, stageAndCommit } from "./git.js";
import { parseRecord, serializeRecord } from "./record.js";

/**
 * cohort verify: human-only promotion of a record from quarantined to verified.
 *
 * This is deliberately not an MCP tool. The model can propose and read, but it
 * cannot promote: promotion is a human action run from the terminal, and the
 * verifying human is recorded (both as the git commit author and in the
 * record's verified-by field). A record can only become verified this way.
 */

const RECORD_DIRS = ["facts", "decisions", "threads"];

export interface VerifyResult {
  id: string;
  status: "verified" | "not-found" | "already-verified" | "error";
  path?: string;
  reason?: string;
}

/** Every tracked record file that carries the id, in the order git lists them. */
export async function findRecordPaths(root: string, id: string): Promise<string[]> {
  const tracked = await listTracked(root, ".");
  const paths: string[] = [];
  for (const f of tracked) {
    if (!f.endsWith(".md") || !RECORD_DIRS.some((d) => f.startsWith(`${d}/`))) continue;
    try {
      if (parseRecord(await readVaultFile(root, f)).meta.id === id) paths.push(f);
    } catch {
      // skip unparseable files
    }
  }
  return paths;
}

/** The reason given when more than one tracked file carries an id. */
export function ambiguousIdReason(id: string, paths: string[]): string {
  return `${paths.length} tracked files carry the id ${id}: ${paths.join(", ")}. Remove the one that is not the record, then try again`;
}

export type RecordLocation =
  | { kind: "one"; path: string }
  | { kind: "none" }
  | { kind: "ambiguous"; paths: string[] };

/**
 * The one record file an id stands for. Two tracked files with one id are a
 * look-alike pair, and neither is named: taking whichever git lists first
 * would act on a file that only claims to be the record.
 */
export async function locateRecord(root: string, id: string): Promise<RecordLocation> {
  const paths = await findRecordPaths(root, id);
  const [path] = paths;
  if (path === undefined) return { kind: "none" };
  if (paths.length > 1) return { kind: "ambiguous", paths };
  return { kind: "one", path };
}

/** The one tracked record file that carries the id, or null unless there is exactly one. */
export async function findRecordPath(root: string, id: string): Promise<string | null> {
  const located = await locateRecord(root, id);
  return located.kind === "one" ? located.path : null;
}

/** Promote the given records to verified, stamping the human's handle, then commit. */
export async function verifyRecords(
  root: string,
  ids: string[],
  verifiedBy: string,
  opts: { commit?: boolean } = {},
): Promise<VerifyResult[]> {
  const results: VerifyResult[] = [];
  const changed: string[] = [];
  for (const id of ids) {
    const located = await locateRecord(root, id);
    if (located.kind === "none") {
      results.push({ id, status: "not-found" });
      continue;
    }
    if (located.kind === "ambiguous") {
      results.push({ id, status: "error", reason: ambiguousIdReason(id, located.paths) });
      continue;
    }
    const path = located.path;
    try {
      const record = parseRecord(await readVaultFile(root, path));
      if (record.meta.status === "verified") {
        results.push({ id, status: "already-verified", path });
        continue;
      }
      record.meta.status = "verified";
      record.meta.verified_by = verifiedBy;
      await writeFile(join(root, path), serializeRecord(record), "utf8");
      changed.push(path);
      results.push({ id, status: "verified", path });
    } catch (err) {
      results.push({ id, status: "error", reason: err instanceof Error ? err.message : String(err) });
    }
  }
  if ((opts.commit ?? true) && changed.length > 0) {
    await stageAndCommit(root, `memory: verify ${changed.length} record(s)`, changed);
  }
  return results;
}
