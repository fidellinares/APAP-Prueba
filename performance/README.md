# APAP load smoke

From the project root, start a dedicated local SUT with `python -m app.serve`
and run `python -m performance.run --headless` in a second shell. Set the same
`QA_PASSWORD`, `QA_DB_PATH` and `QA_LOAD_ACCOUNTS` for both processes; set
`QA_JWT_SECRET` on the SUT. Use a fresh, synthetic database and do not send
other traffic to this SUT. The runner opens the database read-only.

| Variable | Default |
|---|---|
| `TARGET_HOST` | `http://127.0.0.1:8000` |
| `LOCUST_USERS` | `4` |
| `LOCUST_SPAWN_RATE` | `4` users/s |
| `LOCUST_RUN_TIME` | `12s` |
| `LOCUST_MIN_REQUESTS` | `30` measured workload requests |
| `QA_LOAD_ACCOUNTS` | `20` runner-side cap; set explicitly on the SUT to seed accounts |
| `QA_DB_PATH` | `.data/qa.sqlite` |
| `QA_REPORT_DIR` | `reports` |

Locust weights balance/transfer/replay/classification at 65/25/5/5. Each
user owns a distinct load pair; replays are skipped until that user has a
successful original request. The observed traffic percentages are not
gates. The smoke requires successful login for every user, coverage of all
four operations, the minimum workload request count, global error rate
strictly below 1%, global p95 strictly below 500 ms, and a reconciled ledger.
Login is excluded from workload coverage and minimum sample size but included
in global latency and error rate. A failed login still blocks the run.

Reports are `locust.html`, `locust_stats.csv`, `locust_failures.csv` and
`summary.json` in `QA_REPORT_DIR/locust`. A failed gate exits nonzero.
