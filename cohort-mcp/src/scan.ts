import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Secret and PII scanning for the write gate.
 *
 * The default scanner shells out to gitleaks with the vault's own rules. If the
 * binary or the rules are missing, it throws ScannerUnavailable, and the gate
 * treats that as a hard refusal: never commit unscanned (fail closed). The
 * SecretScanner interface lets tests inject clean, dirty, and unavailable
 * scanners without the binary.
 */

export class ScannerUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScannerUnavailable";
  }
}

export interface ScanResult {
  clean: boolean;
  findings: string[];
}

export interface SecretScanner {
  scan(content: string): Promise<ScanResult>;
}

interface ExecOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

/** How long one gitleaks run may take. One that takes longer is stopped, and counts as no result. */
export const SCAN_TIMEOUT_MS = 60_000;

/** What execFile reports when the program did not exit 0. */
export interface RunError extends Error {
  code?: number | string | null;
  killed?: boolean;
  signal?: string;
}

/** How a run ended. Only a clean exit, and gitleaks' own exit 1 for findings, are results. */
export type RunEnd =
  | { kind: "clean" }
  | { kind: "exit"; code: number }
  | { kind: "no-result"; reason: string };

/**
 * Read the end of a run off the error execFile reports.
 *
 * The error is null only when the program exited 0. Everything else has to be
 * sorted out here. Reading a missing exit code as 0 turned a run that was
 * killed, ran out of memory, or could not start into a clean scan.
 */
export function classifyRun(err: RunError | null, timeoutMs = SCAN_TIMEOUT_MS): RunEnd {
  if (!err) return { kind: "clean" };
  if (err.killed) return { kind: "no-result", reason: `did not finish within ${timeoutMs / 1000} s and was stopped` };
  if (err.signal) return { kind: "no-result", reason: `was stopped with ${err.signal}` };
  if (typeof err.code === "number") return { kind: "exit", code: err.code };
  if (err.code === "ENOENT") return { kind: "no-result", reason: "not found; install it to scan writes" };
  return { kind: "no-result", reason: `could not run (${err.message})` };
}

function execOutcome(file: string, args: string[]): Promise<ExecOutcome> {
  return new Promise((resolveP, rejectP) => {
    execFile(
      file,
      args,
      // SIGKILL, so that a run which stops answering is stopped for good.
      { maxBuffer: 16 * 1024 * 1024, timeout: SCAN_TIMEOUT_MS, killSignal: "SIGKILL" },
      (err, stdout, stderr) => {
        const end = classifyRun(err);
        if (end.kind === "no-result") {
          rejectP(new ScannerUnavailable(`gitleaks ${end.reason}`));
          return;
        }
        resolveP({ code: end.kind === "exit" ? end.code : 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** A gitleaks-backed scanner using the vault's rules. Throws if it cannot run. */
export function makeGitleaksScanner(rulesPath: string): SecretScanner {
  return {
    async scan(content: string): Promise<ScanResult> {
      try {
        await access(rulesPath);
      } catch {
        throw new ScannerUnavailable(`redaction rules not found at ${rulesPath}`);
      }
      const dir = await mkdtemp(join(tmpdir(), "cohort-scan-"));
      const target = join(dir, "record.md");
      const report = join(dir, "report.json");
      try {
        await writeFile(target, content, "utf8");
        const outcome = await execOutcome("gitleaks", [
          "detect",
          "--no-git",
          "--source",
          dir,
          "--config",
          rulesPath,
          "--report-format",
          "json",
          "--report-path",
          report,
          "--redact",
          "--no-banner",
        ]);
        if (outcome.code === 0) return { clean: true, findings: [] };
        if (outcome.code === 1) {
          let findings: string[] = [];
          try {
            const parsed = JSON.parse(await readFile(report, "utf8")) as Array<{ RuleID?: string }>;
            findings = parsed.map((f) => f.RuleID ?? "secret").filter((v, i, a) => a.indexOf(v) === i);
          } catch {
            findings = ["secret"];
          }
          return { clean: false, findings };
        }
        throw new ScannerUnavailable(`gitleaks exited ${outcome.code}: ${outcome.stderr.trim()}`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
