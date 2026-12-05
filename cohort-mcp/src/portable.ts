import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { listTracked, readVaultFile } from "./git.js";
import { type Kind, type VaultRecord, computeId, parseRecord, serializeRecord } from "./record.js";
import { type SecretScanner, makeGitleaksScanner } from "./scan.js";

/**
 * Export and import a portable vault.
 *
 * Unlike the bridge files (a readable, lossy rendering of verified memory), the
 * portable format is a lossless JSON document carrying every record with all
 * its fields, on a common schema other tools can read.
 *
 * Import writes files but does not commit: the human reviews and commits. The
 * document is still data, whoever hands it over, so an import leaves a record
 * no further along than the write gate would:
 *
 *  - nothing it writes claims a verification. A record the document shows as
 *    verified comes in quarantined with verified_by cleared: only a human
 *    running `cohort verify` in this vault can vouch for a record
 *  - a record already in the vault stays as it is, and so does an uncommitted
 *    file at the path; nothing is overwritten
 *  - the id must be the hash of the record's text, so a record cannot arrive
 *    under another record's id
 *  - every record is scanned. A finding refuses that record; a scanner that
 *    cannot run refuses the whole import, and nothing is written
 */

const RECORD_DIRS = ["facts", "decisions", "threads"];
const DIR_FOR: Record<Kind, string> = { fact: "facts", decision: "decisions", thread: "threads" };

export const PORTABLE_VERSION = "1";

export interface PortableVault {
  version: string;
  records: VaultRecord[];
}

/** Collect every record in the vault into a deterministic portable document. */
export async function exportVault(root: string): Promise<PortableVault> {
  const tracked = await listTracked(root, ".");
  const files = tracked.filter((f) => f.endsWith(".md") && RECORD_DIRS.some((d) => f.startsWith(`${d}/`)));
  const records: VaultRecord[] = [];
  for (const f of files) {
    try {
      records.push(parseRecord(await readVaultFile(root, f)));
    } catch {
      // skip unreadable
    }
  }
  records.sort((a, b) => (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
  return { version: PORTABLE_VERSION, records };
}

export function serializePortable(pv: PortableVault): string {
  return `${JSON.stringify(pv, null, 2)}\n`;
}

/** Parse and validate a portable document. Each record is normalized through the record schema. */
export function parsePortable(json: string): PortableVault {
  const raw = JSON.parse(json) as { version?: unknown; records?: unknown };
  if (raw.version !== PORTABLE_VERSION) {
    throw new Error(`unsupported portable vault version: ${String(raw.version)}`);
  }
  if (!Array.isArray(raw.records)) {
    throw new Error("portable vault: records must be an array");
  }
  const records = raw.records.map((r) => parseRecord(serializeRecord(r as VaultRecord)));
  return { version: PORTABLE_VERSION, records };
}

export interface ImportDeps {
  scanner: SecretScanner;
}

export type ImportItem =
  | { id: string; path: string; status: "written"; claimedVerified: boolean }
  | {
      id: string;
      path: string;
      status: "skipped";
      reason: "already in the vault" | "an uncommitted file occupies this path" | "listed twice in the document";
    }
  | { id: string; path: string; status: "refused"; reason: string };

/**
 * Write a portable document's records into a vault, at their canonical paths,
 * and say what became of each. Does not commit.
 *
 * Every record is checked before the first one is written, so a refusal never
 * leaves half an import behind.
 */
export async function importVault(root: string, pv: PortableVault, deps: ImportDeps): Promise<ImportItem[]> {
  const items: ImportItem[] = [];
  const seen = new Set<string>();
  const writes: Array<{ item: ImportItem; abs: string; content: string }> = [];
  for (const incoming of pv.records) {
    const { id, kind } = incoming.meta;
    const path = `${DIR_FOR[kind]}/${id}.md`;
    if (computeId(kind, incoming.text) !== id) {
      items.push({ id, path, status: "refused", reason: "the id is not the hash of the record's text" });
      continue;
    }
    if (seen.has(id)) {
      items.push({ id, path, status: "skipped", reason: "listed twice in the document" });
      continue;
    }
    seen.add(id);
    // Whatever is at the path stays. The vault's copy is the record even when
    // the document's differs, and an uncommitted file there is somebody's.
    const abs = join(root, path);
    if (await access(abs).then(() => true, () => false)) {
      // Outside a repository nothing is tracked, so the file is somebody's.
      const tracked = await listTracked(root, path).then((files) => files.length > 0, () => false);
      items.push({
        id,
        path,
        status: "skipped",
        reason: tracked ? "already in the vault" : "an uncommitted file occupies this path",
      });
      continue;
    }
    const record: VaultRecord = {
      meta: {
        ...incoming.meta,
        status: incoming.meta.status === "verified" ? "quarantined" : incoming.meta.status,
        verified_by: null,
      },
      text: incoming.text,
    };
    const content = serializeRecord(record);
    let scan;
    try {
      scan = await deps.scanner.scan(content);
    } catch (err) {
      // Nothing has been written yet, and nothing will be: unscanned records
      // do not go in.
      throw new Error(`secret scan unavailable; nothing was imported: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    if (!scan.clean) {
      items.push({ id, path, status: "refused", reason: `secret or PII detected: ${scan.findings.join(", ")}` });
      continue;
    }
    writes.push({ item: { id, path, status: "written", claimedVerified: incoming.meta.status === "verified" }, abs, content });
  }
  for (const w of writes) {
    await mkdir(dirname(w.abs), { recursive: true });
    await writeFile(w.abs, w.content, "utf8");
    items.push(w.item);
  }
  return items;
}

/** Import a portable document file with the vault's own redaction rules. */
export async function importFile(root: string, inFile: string): Promise<ImportItem[]> {
  const pv = parsePortable(await readFile(inFile, "utf8"));
  return importVault(root, pv, { scanner: makeGitleaksScanner(join(root, "security", "redaction-rules.toml")) });
}
