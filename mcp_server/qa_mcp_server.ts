import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { constants, accessSync, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const workspace = realpathSync(resolve(import.meta.dirname, ".."));
const dbPath = resolve(workspace, process.env.QA_DB_PATH ?? ".data/qa.sqlite");
const reportRoot = resolve(workspace, process.env.QA_REPORT_DIR ?? "reports");
const python = process.env.QA_PYTHON ?? "python";
const gateTimeout = 12_000;
const gateOutputLimit = 256 * 1024;
const rulesUri = "qa://rules/agents";

const count = z.number().int().nonnegative();
const accountId = z.string().regex(/^[A-Z]{2,8}-[0-9]{4}$/);
const accountOutput = z.strictObject({
  id: accountId,
  currency: z.string().regex(/^[A-Z]{3}$/),
  balance_cents: count,
  initial_cents: count,
});
const gateReport = z.object({
  passed: z.boolean(),
  mode: z.literal("static-only"),
  checks: z.array(z.object({
    name: z.string().max(80),
    status: z.enum(["passed", "failed", "skipped"]),
  })),
  findings: z.array(z.object({
    rule: z.string().max(80),
    path: z.string().max(1024),
    line: count,
    column: count,
    message: z.string().max(1024),
  })),
});
const gateOutput = gateReport.extend({ target: z.string() });

const suites = z.enum(["playwright", "locust", "evals"]);
const reportPaths = {
  playwright: join("playwright", "results.json"),
  locust: join("locust", "summary.json"),
  evals: join("evals", "summary.json"),
} satisfies Record<z.infer<typeof suites>, string>;
const playwrightMetrics = z.strictObject({ expected: count, unexpected: count, flaky: count, skipped: count });
const locustMetrics = z.object({
  requests: count,
  failures: count,
  p95_ms: z.number().nonnegative().nullable(),
  failure_rate: z.number().min(0).max(1),
});
const evalMetrics = z.object({
  total: count,
  accuracy: z.number().min(0).max(1),
  max_ms: z.number().nonnegative(),
});
// SDK v1 requires an object at the root of an advertised tool schema.
const reportOutput = z.strictObject({
  suite: suites,
  passed: z.boolean(),
  metrics: z.union([playwrightMetrics, z.strictObject(locustMetrics.shape), z.strictObject(evalMetrics.shape)]),
});

function isWithin(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function checkedPath(root: string, candidate: string, kind: "file" | "directory" | "either"): string {
  if (!isWithin(root, candidate)) throw new Error("Outside trusted root");
  let path = root;
  for (const component of relative(root, candidate).split(sep).filter(Boolean)) {
    path = join(path, component);
    if (lstatSync(path).isSymbolicLink()) throw new Error("Linked paths are not allowed");
  }
  const canonical = realpathSync(path);
  if (!isWithin(root, canonical) || relative(candidate, canonical) !== "") throw new Error("Unexpected real path");
  const stat = lstatSync(canonical);
  if (!(kind !== "directory" && stat.isFile()) && !(kind !== "file" && stat.isDirectory())) {
    throw new Error("Unexpected file type");
  }
  return canonical;
}

function readBounded(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Not a bounded regular file");
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const read = readSync(fd, buffer, used, buffer.length - used, null);
      if (read === 0) break;
      used += read;
    }
    if (used !== stat.size) throw new Error("File size changed; retry");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used));
  } finally {
    closeSync(fd);
  }
}

function validateTarget(target: string): string {
  // Treat both separators as path boundaries and reject Windows device/stream syntax.
  if (target.split(/[\\/]/).includes("..") || /[\u0000-\u001f]/u.test(target)) {
    throw new Error("Invalid target");
  }
  if (process.platform === "win32") {
    const local = target.replace(/^[a-z]:[\\/]/i, "");
    if (local.includes(":") || /^[\\/]/.test(local) || local.split(/[\\/]/).some((part) => part !== "." && /[. ]$/.test(part))) {
      throw new Error("Invalid Windows path");
    }
  }
  return checkedPath(workspace, resolve(workspace, target), "either");
}

const trustedPath = (process.env.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry));

function pythonExecutable(): string {
  const windows = process.platform === "win32";
  if (isAbsolute(python)) {
    if (windows && !/\.exe$/i.test(python)) throw new Error("Expected a Python executable");
    if (!lstatSync(realpathSync(python)).isFile()) throw new Error("Python executable is unavailable");
    // Keep the configured name so Python can detect a virtual environment via pyvenv.cfg.
    return python;
  }
  if (!/^python(?:[0-9]+(?:\.[0-9]+)*)?(?:\.exe)?$/i.test(python)) throw new Error("Invalid QA_PYTHON");
  const name = windows && !/\.exe$/i.test(python) ? `${python}.exe` : python;
  for (const directory of trustedPath) {
    try {
      const path = join(directory, name);
      if (!lstatSync(realpathSync(path)).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Try the next operator-supplied absolute PATH directory.
    }
  }
  throw new Error("Python executable is unavailable");
}

function runGate(target: string, signal: AbortSignal): Promise<z.infer<typeof gateReport>> {
  const script = checkedPath(workspace, join(workspace, "scripts", "ai_harness_gate.py"), "file");
  const env = {
    PATH: [dirname(process.execPath), ...trustedPath].join(delimiter),
    NoDefaultCurrentDirectoryInExePath: "1",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  return new Promise((accept, reject) => {
    let result: { stdout: string; error: ExecFileException | null } | undefined;
    const child = execFile(pythonExecutable(), ["-I", script, "--target", target, "--static-only", "--stdout"], {
      cwd: workspace,
      env,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      killSignal: "SIGKILL",
      timeout: gateTimeout,
      maxBuffer: gateOutputLimit,
      signal,
    }, (error, stdout) => {
      result = { stdout, error };
    });
    child.once("close", () => {
      try {
        if (!result) throw new Error("Gate did not return a result");
        if (result.error && result.error.code !== 1) throw result.error;
        const report = gateReport.parse(JSON.parse(result.stdout));
        if (report.passed !== !result.error) throw new Error("Gate status mismatch");
        accept(report);
      } catch (parseError) {
        reject(parseError);
      }
    });
  });
}

function lookupAccount(id: string): z.infer<typeof accountOutput> | undefined {
  const root = dirname(dbPath);
  const path = checkedPath(root, dbPath, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(`${path}${suffix}`, { throwIfNoEntry: false })) {
      checkedPath(root, `${path}${suffix}`, "file");
    }
  }
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false, timeout: 500 });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
    const row = db.prepare("SELECT id, currency, balance_cents, initial_cents FROM accounts WHERE id = ?").get(id);
    return row === undefined ? undefined : accountOutput.parse(row);
  } finally {
    db.close();
  }
}

function readSummary(suite: z.infer<typeof suites>): z.infer<typeof reportOutput> {
  const path = checkedPath(reportRoot, join(reportRoot, reportPaths[suite]), "file");
  const data: unknown = JSON.parse(readBounded(path, 8 * 1024 * 1024));
  if (suite === "playwright") {
    const { stats: metrics, errors } = z.object({
      stats: playwrightMetrics, errors: z.array(z.unknown()),
    }).parse(data);
    return { suite, passed: metrics.expected + metrics.flaky > 0 && metrics.unexpected === 0 && errors.length === 0, metrics };
  }
  const { passed } = z.object({ passed: z.boolean() }).parse(data);
  if (suite === "locust") return { suite, passed, metrics: locustMetrics.parse(data) };
  return { suite, passed, metrics: evalMetrics.parse(data) };
}

function success(output: Record<string, unknown>) {
  return { structuredContent: output, content: [{ type: "text" as const, text: JSON.stringify(output) }] };
}

function failure(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const server = new McpServer({ name: "apap-qa", version: "1.0.0" });
const annotations = { readOnlyHint: true, openWorldHint: false };
const shutdown = new AbortController();
let gateActive = false;

server.registerTool("run_quality_gate", {
  description: "Run the fixed APAP static QA gate on a file or directory within the workspace.",
  inputSchema: z.strictObject({ target: z.string().min(1).max(1024).refine((value) => value.trim().length > 0) }),
  outputSchema: gateOutput,
  annotations,
}, async ({ target }, { signal }) => {
  if (gateActive) return failure("The quality gate is busy.");
  let path: string;
  try {
    path = validateTarget(target);
  } catch {
    return failure("Target must be an unlinked file or directory within the workspace.");
  }
  gateActive = true;
  try {
    const report = await runGate(path, AbortSignal.any([signal, shutdown.signal]));
    return success({ ...report, target: relative(workspace, path).split(sep).join("/") || "." });
  } catch {
    return failure("The quality gate could not complete within its execution limits.");
  } finally {
    gateActive = false;
  }
});

server.registerTool("get_account_state", {
  description: "Read a synthetic QA account's currency and integer-cent balances from the configured database.",
  inputSchema: z.strictObject({ account_id: accountId }),
  outputSchema: accountOutput,
  annotations,
}, ({ account_id }) => {
  try {
    const account = lookupAccount(account_id);
    return account ? success(account) : failure("Account not found.");
  } catch {
    return failure("Account data is unavailable.");
  }
});

server.registerTool("get_test_summary", {
  description: "Read allowlisted aggregates from the latest local Playwright, Locust, or evals report.",
  inputSchema: z.strictObject({ suite: suites }),
  outputSchema: reportOutput,
  annotations,
}, ({ suite }) => {
  try {
    return success(readSummary(suite));
  } catch {
    return failure("The requested suite summary is unavailable or invalid.");
  }
});

server.registerResource("agent-rules", rulesUri, {
  description: "The APAP workspace's AGENTS.md rules.",
  mimeType: "text/markdown",
}, () => {
  try {
    const path = checkedPath(workspace, join(workspace, "AGENTS.md"), "file");
    return { contents: [{ uri: rulesUri, mimeType: "text/markdown", text: readBounded(path, 256 * 1024) }] };
  } catch {
    throw new McpError(ErrorCode.InternalError, "Agent rules are unavailable.");
  }
});

process.stdin.once("end", () => shutdown.abort());
await server.connect(new StdioServerTransport());
