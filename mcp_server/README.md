# APAP QA MCP (stdio)

Run with Node.js 24 and the repository's npm dependencies. Copy
[`mcp.example.json`](mcp.example.json) into your MCP client's
configuration and replace the example server path with the absolute path on
your machine. No HTTP listener or browser is required.

Configure `QA_DB_PATH`, `QA_REPORT_DIR`, and `QA_PYTHON` in the client's trusted
process environment, not in MCP tool arguments. Relative database and report
paths resolve from the checkout, not the client's working directory.
`QA_PYTHON` may be an absolute Python executable (including a virtual
environment) or a Python executable name on the operator's PATH. Use a
trusted checkout and a local **synthetic QA database**; MCP access grants read
access to its account summaries without banking-app authentication.

| Tool or resource | Input | Result |
|---|---|---|
| `run_quality_gate` | `target`: relative or absolute file/directory inside the checkout | Static-only status, checks, and findings. A completed gate with findings returns `passed: false`; an invalid target or execution failure is a tool error. One invocation at a time; each has a 12-second limit. |
| `get_account_state` | `account_id`: e.g. `DO-1001` | ID, currency, current and initial balances in integer cents. |
| `get_test_summary` | `suite`: `playwright`, `locust`, or `evals` | Pass status and selected aggregate metrics from the current `playwright/results.json`, `locust/summary.json`, or `evals/summary.json` in the configured report root. It does not run the suite. |
| `qa://rules/agents` | Resource URI | Checkout `AGENTS.md` in Markdown. |

Verify the real stdio client/server contract with `npm run test:mcp`.
