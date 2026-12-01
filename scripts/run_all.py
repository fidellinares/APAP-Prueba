import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]


def command(argv: list[str], env: dict[str, str]) -> int:
    print(f"\n==> {' '.join(argv)}", flush=True)
    return subprocess.run(argv, cwd=ROOT, env=env, shell=False, check=False).returncode


def readiness(process: subprocess.Popen, url_file: Path) -> str:
    deadline = time.monotonic() + 30
    loopback = build_opener(ProxyHandler({}))
    while time.monotonic() < deadline and process.poll() is None:
        line = url_file.read_text(encoding="utf-8").splitlines()
        match = re.fullmatch(r"PORT=(\d+)", line[0]) if line else None
        if match:
            url = f"http://127.0.0.1:{match[1]}"
            try:
                with loopback.open(f"{url}/health", timeout=1) as response:
                    if response.status == 200:
                        return url
            except (URLError, TimeoutError):
                # The socket may be bound before the application finishes its startup.
                pass
        threading.Event().wait(0.1)
    raise RuntimeError(f"SUT failed readiness (exit={process.poll()}); see {url_file}")


def main() -> int:
    load_dotenv(ROOT / ".env")
    report_dir = Path(os.environ.get("QA_REPORT_DIR") or ROOT / "reports").resolve()
    report_dir.mkdir(parents=True, exist_ok=True)
    venv = ROOT / (r".venv\Scripts\python.exe" if os.name == "nt" else ".venv/bin/python")
    python = os.environ.get("QA_PYTHON") or (str(venv) if venv.is_file() else sys.executable)
    node = shutil.which("node")
    if not node:
        print("Node.js LTS no está instalado.", file=sys.stderr)
        return 2
    env = {**os.environ, "QA_REPORT_DIR": str(report_dir), "QA_PYTHON": python}
    cli = str(ROOT / "node_modules" / "@playwright" / "test" / "cli.js")
    results = [
        command([python, "scripts/ai_harness_gate.py"], env),
        command([node, cli, "test", "--project=ui", "--project=api"], {**env, "PW_REPORT_LANE": "web"}),
        command([node, cli, "test", "--project=mcp"], {**env, "PW_REPORT_LANE": "mcp"}),
    ]
    with tempfile.TemporaryDirectory(prefix="apap-load-") as directory:
        run_env = {**env, "QA_DB_PATH": str(Path(directory) / "load.sqlite"),
                   "QA_LOAD_ACCOUNTS": env.get("QA_LOAD_ACCOUNTS") or "20",
                   "QA_PASSWORD": secrets.token_urlsafe(24), "QA_JWT_SECRET": secrets.token_hex(32)}
        log_path = report_dir / "sut-startup.log"
        with log_path.open("w", encoding="utf-8") as log, subprocess.Popen(
            [python, "-m", "app.serve", "--port", "0", "--stop-on-stdin-eof"], cwd=ROOT, env=run_env,
            stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, shell=False,
        ) as process:
            try:
                run_env["TARGET_HOST"] = readiness(process, log_path)
                results.append(command([python, "-m", "performance.run"], run_env))
                results.append(command([python, "-m", "pytest", "-q", "tests/evals",
                                        f"--junitxml={report_dir / 'evals' / 'junit.xml'}"], run_env))
            finally:
                process.stdin.close()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                    raise RuntimeError(f"SUT did not stop gracefully; see {log_path}") from None
    return int(any(results))


if __name__ == "__main__":
    raise SystemExit(main())
