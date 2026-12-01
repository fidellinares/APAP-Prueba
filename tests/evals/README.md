# Classifier evaluations

Run `python -m pytest tests/evals` against the dedicated QA SUT (configure
`TARGET_HOST`, default `http://127.0.0.1:8000`). The suite makes real HTTP
requests. It requires at least 85% correct category/risk pairs, and every
case must pass schema, security, and latency checks independently.

`EVAL_MAX_MS` sets the per-case latency ceiling (default: `500`). The JSON
report is written to `QA_REPORT_DIR/evals/summary.json` (`QA_REPORT_DIR`
defaults to `reports`). The report retains every case on failure but omits
raw response text to avoid repeating input that a broken classifier echoes.
Pytest can also emit JUnit with `--junitxml=<path>`.
