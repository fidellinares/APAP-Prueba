import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test as base } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const workspace = realpathSync(resolve(import.meta.dirname, "..", ".."));
const account = { id: "DO-1001", currency: "DOP", balance_cents: 106_123, initial_cents: 110_000 };

function seed(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE users (username TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL);
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(username),
        currency TEXT NOT NULL, balance_cents INTEGER NOT NULL CHECK(balance_cents >= 0),
        initial_cents INTEGER NOT NULL CHECK(initial_cents >= 0)
      );
    `);
    db.prepare("INSERT INTO users VALUES (?, ?, ?)").run("fixture-owner", "fixture-salt", "fixture-hash");
    db.prepare("INSERT INTO accounts VALUES (?, ?, ?, ?, ?)")
      .run(account.id, "fixture-owner", account.currency, account.balance_cents, account.initial_cents);
  } finally {
    db.close();
  }
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value), "utf8");
}

const test = base.extend<{
  mcp: { client: Client; dir: string; reports: string; dbPath: string };
}>({
  mcp: async ({}, use) => {
    const dir = mkdtempSync(join(import.meta.dirname, ".mcp-fixture-"));
    const reports = join(dir, "reports");
    const dbPath = join(dir, "fixture.sqlite");
    const client = new Client({ name: "apap-stdio-contract-tests", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(workspace, "mcp_server", "qa_mcp_server.ts")],
      cwd: dir,
      env: {
        QA_DB_PATH: dbPath,
        QA_REPORT_DIR: reports,
        QA_PYTHON: process.env.QA_PYTHON || "python",
      },
      stderr: "ignore",
    });
    try {
      seed(dbPath);
      for (const suite of ["playwright", "locust", "evals"]) mkdirSync(join(reports, suite), { recursive: true });
      await client.connect(transport);
      await use({ client, dir, reports, dbPath });
    } finally {
      try {
        await client.close();
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  },
});

function call(client: Client, name: string, args: Record<string, unknown>) {
  // The actual SDK client validates structuredContent against the discovered output schema.
  return client.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 16_000 });
}

type CallToolResult = Awaited<ReturnType<typeof call>>;

function expectSuccess(result: CallToolResult, output: Record<string, unknown>) {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual(output);
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
}

function expectError(result: CallToolResult, message?: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  if (message) expect(result.content).toEqual([{ type: "text", text: message }]);
}

test("discovers three typed tools and reads the workspace's agent rules", async ({ mcp: { client } }) => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(["get_account_state", "get_test_summary", "run_quality_gate"]);
  for (const tool of tools) {
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(tool.outputSchema).toMatchObject({ type: "object", required: expect.any(Array) });
  }
  const uri = "qa://rules/agents";
  const { resources } = await client.listResources();
  expect(resources).toEqual([expect.objectContaining({ uri, mimeType: "text/markdown" })]);
  const { contents } = await client.readResource({ uri });
  expect(contents).toEqual([{
    uri,
    mimeType: "text/markdown",
    text: readFileSync(join(workspace, "AGENTS.md"), "utf8"),
  }]);
  await expect(client.readResource({ uri: "qa://rules/unknown" })).rejects.toThrow();
});

test("only returns allowlisted account data and does not change the database", async ({ mcp: { client, dbPath, dir } }) => {
  const before = readFileSync(dbPath);
  expectSuccess(await call(client, "get_account_state", { account_id: account.id }), account);
  expectError(await call(client, "get_account_state", { account_id: "DO-9999" }), "Account not found.");
  expectError(await call(client, "get_account_state", { account_id: "not-an-account" }));
  expectError(await call(client, "get_account_state", { account_id: account.id, extra: true }));
  expect(readFileSync(dbPath).equals(before)).toBe(true);
  expect(readdirSync(dir).sort()).toEqual(["fixture.sqlite", "reports"]);
});

test("reads only fixed suite aggregates and refreshes the latest report", async ({ mcp: { client, reports } }) => {
  const playwright = join(reports, "playwright", "results.json");
  const stats = { expected: 4, unexpected: 0, flaky: 0, skipped: 1 };
  writeJson(playwright, { stats, errors: [], suites: [{ title: "fixture detail" }] });
  expectSuccess(await call(client, "get_test_summary", { suite: "playwright" }), { suite: "playwright", passed: true, metrics: stats });
  const failed = { ...stats, unexpected: 1 };
  writeJson(playwright, { stats: failed, errors: [] });
  expectSuccess(await call(client, "get_test_summary", { suite: "playwright" }), { suite: "playwright", passed: false, metrics: failed });

  const load = { requests: 42, failures: 0, p95_ms: 72.5, failure_rate: 0 };
  writeJson(join(reports, "locust", "summary.json"), { passed: true, ...load, operations: ["fixture detail"] });
  expectSuccess(await call(client, "get_test_summary", { suite: "locust" }), { suite: "locust", passed: true, metrics: load });
  const evals = { total: 4, accuracy: 0.75, max_ms: 500 };
  const evalPath = join(reports, "evals", "summary.json");
  writeJson(evalPath, { passed: false, ...evals, cases: ["fixture detail"] });
  expectSuccess(await call(client, "get_test_summary", { suite: "evals" }), { suite: "evals", passed: false, metrics: evals });

  writeJson(evalPath, { passed: true, total: "not a count" });
  expectError(await call(client, "get_test_summary", { suite: "evals" }), "The requested suite summary is unavailable or invalid.");
  expectError(await call(client, "get_test_summary", { suite: "unknown" }));
  expectError(await call(client, "get_test_summary", { suite: "locust", extra: true }));
});

test("runs the real gate without changing fixtures and returns static findings", async ({ mcp: { client, dir } }) => {
  test.setTimeout(45_000);
  const valid = join(dir, "good.ts");
  const invalid = join(dir, "invalid.py");
  writeFileSync(valid, "export const value = 1;\n");
  writeFileSync(invalid, "def broken(\n");
  const source = (path: string) => relative(workspace, path).split(sep).join("/");
  const clean = await call(client, "run_quality_gate", { target: valid });
  expect(clean.isError).not.toBe(true);
  expect(clean.structuredContent).toMatchObject({ passed: true, mode: "static-only", target: source(valid), findings: [] });
  const flagged = await call(client, "run_quality_gate", { target: relative(workspace, invalid) });
  expect(flagged.isError).not.toBe(true);
  expect(flagged.structuredContent).toMatchObject({
    passed: false,
    mode: "static-only",
    target: source(invalid),
    findings: [{ rule: "PY_SYNTAX", path: source(invalid), line: 1, column: expect.any(Number), message: expect.any(String) }],
  });
  expect(readFileSync(valid, "utf8")).toBe("export const value = 1;\n");
  expect(readdirSync(dir).sort()).toEqual(["fixture.sqlite", "good.ts", "invalid.py", "reports"]);
});

test("rejects malformed or out-of-root gate targets and symlinked suites", async ({ mcp: { client, dir, reports } }) => {
  const kind = process.platform === "win32" ? "junction" : "dir";
  const outsideWorkspace = realpathSync(tmpdir());
  const linkedTarget = join(dir, "linked-target");
  symlinkSync(outsideWorkspace, linkedTarget, kind);
  const targetError = "Target must be an unlinked file or directory within the workspace.";
  expectError(await call(client, "run_quality_gate", { target: outsideWorkspace }), targetError);
  expectError(await call(client, "run_quality_gate", { target: linkedTarget }), targetError);
  expectError(await call(client, "run_quality_gate", { target: `app${sep}..${sep}app` }), targetError);
  expectError(await call(client, "run_quality_gate", { target: false }));
  expectError(await call(client, "run_quality_gate", { target: ".", extra: true }));

  const outsideReports = join(dir, "outside-reports");
  mkdirSync(outsideReports);
  writeJson(join(outsideReports, "summary.json"), { passed: true, total: 1, accuracy: 1, max_ms: 500 });
  const evalDir = join(reports, "evals");
  rmdirSync(evalDir);
  symlinkSync(outsideReports, evalDir, kind);
  expectError(await call(client, "get_test_summary", { suite: "evals" }), "The requested suite summary is unavailable or invalid.");
  expectError(await call(client, "get_test_summary", { suite: "locust" }), "The requested suite summary is unavailable or invalid.");
});
