import argparse
import csv
import json
import math
import os
import re
import sqlite3
from dataclasses import dataclass
from html import escape
from pathlib import Path
from urllib.parse import urlsplit

import gevent
from dotenv import load_dotenv

from performance.ledger import prepare_database, reconcile

MAX_P95_MS = 500
DURATION = re.compile(r"(?:[0-9]+|(?:[0-9]+h)?(?:[0-9]+m)?(?:[0-9]+s)?)")


def positive_int(name, default):
    try:
        value = int(os.environ.get(name, default))
        if value > 0:
            return value
    except ValueError:
        pass
    raise ValueError(f"{name} must be a positive integer")


@dataclass(frozen=True)
class Config:
    target: str
    users: int
    spawn_rate: float
    seconds: int
    minimum: int
    db: Path

    @classmethod
    def read(cls):
        from locust.util.timespan import parse_timespan

        target = os.environ.get("TARGET_HOST", "http://127.0.0.1:8000")
        try:
            url = urlsplit(target)
            _ = url.port
            valid = (
                url.scheme in {"http", "https"} and url.hostname and not url.username
                and url.password is None and not url.query and not url.fragment and url.path in {"", "/"}
            )
        except ValueError:
            valid = False
        if not valid:
            raise ValueError("TARGET_HOST must be an HTTP(S) origin with no credentials")
        users = positive_int("LOCUST_USERS", "4")
        available = positive_int("QA_LOAD_ACCOUNTS", "20")
        if not users <= min(available, 9999):
            raise ValueError("LOCUST_USERS exceeds the number of addressable QA_LOAD_ACCOUNTS")
        try:
            rate = float(os.environ.get("LOCUST_SPAWN_RATE", "4"))
            if not math.isfinite(rate) or rate <= 0:
                raise ValueError
        except ValueError:
            raise ValueError("LOCUST_SPAWN_RATE must be a positive, finite number") from None
        try:
            duration = os.environ.get("LOCUST_RUN_TIME", "12s")
            if not DURATION.fullmatch(duration):
                raise ValueError
            seconds = parse_timespan(duration)
            if seconds <= 0:
                raise ValueError
        except (OverflowError, ValueError):
            raise ValueError("LOCUST_RUN_TIME must be a positive Locust duration (e.g. 12s)") from None
        return cls(target.rstrip("/"), users, rate, seconds,
                   positive_int("LOCUST_MIN_REQUESTS", "30"), Path(os.environ.get("QA_DB_PATH", ".data/qa.sqlite")))


def metrics(entry):
    return {
        "requests": entry.num_requests,
        "failures": entry.num_failures,
        **{
            f"p{percentile}_ms": entry.get_response_time_percentile(percentile / 100) if entry.num_requests else None
            for percentile in (50, 95, 99)
        },
    }


def slo_gates(requests, failures, p95):
    return {
        "p95": p95 is not None and p95 < MAX_P95_MS,
        "error_rate": requests > 0 and failures * 100 < requests,
    }


def summarize(stats, config, ledger, errors):
    from locust.stats import StatsEntry

    from performance.locustfile import LOGIN, OPERATIONS, WEIGHTS

    entries = {name: stats.get(name, method) for name, method in {LOGIN: "POST", **OPERATIONS}.items()}
    operations = {name: metrics(entry) for name, entry in entries.items()}
    workload = StatsEntry(None, "workload", "")
    for name in OPERATIONS:
        workload.extend(entries[name])
    workload_metrics = metrics(workload)
    requests = workload_metrics["requests"]
    all_requests, failures = stats.total.num_requests, stats.total.num_failures
    p95 = metrics(stats.total)["p95_ms"]
    gates = {
        "configured": config is not None,
        "minimum_requests": config is not None and requests >= config.minimum,
        "all_users_logged_in": (
            config is not None and operations[LOGIN]["requests"] == config.users
            and operations[LOGIN]["failures"] == 0
        ),
        "workload_coverage": all(operations[name]["requests"] > 0 for name in OPERATIONS),
        "no_runner_errors": not errors,
        "reconciliation": ledger["passed"],
        **slo_gates(all_requests, failures, p95),
    }
    return {
        **workload_metrics,
        "passed": all(gates.values()),
        "failures": failures,
        "workload_p95_ms": workload_metrics["p95_ms"],
        "p95_ms": p95,
        "failure_rate": failures / all_requests if all_requests else 0.0,
        "total_requests_including_login": all_requests,
        "min_requests": config.minimum if config else None,
        "max_p95_ms": MAX_P95_MS,
        "max_error_rate": 0.01,
        "target_weights": WEIGHTS,
        "gates": gates,
        "operations": operations,
        "reconciliation": ledger,
        "errors": errors,
    }


def write_reports(report_dir, summary, env):
    from locust.html import get_html_report
    from locust.stats import PERCENTILES_TO_REPORT, StatsCSV

    (report_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    exporter = StatsCSV(env, PERCENTILES_TO_REPORT)
    for kind, export in (("stats", exporter.requests_csv), ("failures", exporter.failures_csv)):
        with (report_dir / f"locust_{kind}.csv").open("w", encoding="utf-8", newline="") as stream:
            export(csv.writer(stream))
    html = (
        get_html_report(env, show_download_link=False) if env.runner is not None
        else '<!doctype html><html lang="en"><meta charset="utf-8"><title>APAP Locust report</title>'
        f"<h1>Load did not start</h1><pre>{escape(json.dumps(summary, indent=2))}</pre></html>"
    )
    (report_dir / "locust.html").write_text(html, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description="Ejecutar el smoke de Locust con reconciliación SQLite")
    parser.add_argument("--headless", action="store_true", help="Sin UI; es el modo predeterminado y único")
    parser.parse_args()
    # FastHttpUser uses cooperative I/O without globally patching threads and sockets.
    os.environ["LOCUST_SKIP_MONKEY_PATCH"] = "1"
    from locust.env import Environment
    from locust.stats import stats_history

    from performance.locustfile import TransferUser

    load_dotenv()
    report_dir = Path(os.environ.get("QA_REPORT_DIR", "reports")) / "locust"
    report_dir.mkdir(parents=True, exist_ok=True)
    env = Environment(user_classes=[TransferUser], stop_timeout=6)
    errors = env.apap_errors = []
    env.apap_receipts = []
    config = None
    ledger = {"passed": False, "transfers": 0, "fee_cents": 0, "errors": ["Reconciliation did not run"]}
    try:
        config = Config.read()
        env.apap_password = os.environ.get("QA_PASSWORD", "")
        if len(env.apap_password) < 12:
            raise ValueError("QA_PASSWORD must match the QA SUT's configured password (12+ characters)")
        pairs = prepare_database(config.db, config.users)
        env.host = config.target
        env.apap_slots = iter(pairs.items())
        runner = env.create_local_runner()
        history = gevent.spawn(stats_history, runner)
        try:
            runner.start(config.users, spawn_rate=config.spawn_rate)
            gevent.sleep(config.seconds)
        finally:
            history.kill()
            runner.quit()
        if runner.exceptions:
            errors.append(f"{sum(item['count'] for item in runner.exceptions.values())} Locust task exception(s)")
        ledger = reconcile(config.db, pairs, env.apap_receipts)
    except (ValueError, sqlite3.Error) as exc:
        errors.append(str(exc))
    except Exception as exc:
        errors.append(f"Load run could not finish: {type(exc).__name__}")
    summary = summarize(env.stats, config, ledger, errors)
    write_reports(report_dir, summary, env)
    print(f"APAP load {'PASS' if summary['passed'] else 'FAIL'}: {summary['requests']} workload requests; "
          f"p95={summary['p95_ms']} ms; {summary['failures']} failures; {report_dir / 'summary.json'}")
    return 0 if summary["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
