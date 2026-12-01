import json
import os
import subprocess
import sys
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

from scripts import ai_harness_gate as gate

AUDIT_DEFECTS = """\
import time as clock
import subprocess
TOKEN = "fixture-only-marker"
page.locator("xpath=/html/body/div[1]/form/input[2]").fill(TOKEN)
page.wait_for_timeout(5000)
clock.sleep(1)
assert "Transfer" in toast or "Success"
resp = requests.get(url, verify=False)
assert resp.status_code == 200 or 201
assert float(latest["amount"]) + float(fee_from(latest)) == 100.25
try:
    assert resp.status_code == 204
except Exception as error:
    print(error)
try:
    assert response_ok
except AssertionError:
    pass
subprocess.run(approved_argv, shell=True)
"""

VALID_CODE = """\
from decimal import Decimal
from time import perf_counter, sleep
import subprocess
import os
# assert resp.status_code == 200 or 201
example = 'page.wait_for_timeout(5000); verify=False'
assert resp.status_code in {200, 201}
assert "Transfer" in toast or "Success" in toast
page.get_by_role("status").wait_for()
response = requests.get(url, verify=ca_bundle)
headers = {"Authorization": f"Bearer {os.environ['QA_TOKEN']}"}
headers_for_invalid_jwt = {"Authorization": "Bearer not-a-jwt"}
credentials = {"password": ""}
response = {"access_token": live_token, "token_type": "bearer"}
assert message == "Invalid password"
assert amount == Decimal("100.10")
timeout = float(settings["timeout"])
while not server.started and perf_counter() < deadline:
    sleep(0.01)
try:
    assert important
except AssertionError:
    raise
try:
    assert important
except ValueError:
    pass
try:
    decode(source)
except Exception as error:
    log.warning(error)
subprocess.run(approved_argv, check=True, shell=False)
"""


def test_original_audit_defects_have_precise_actionable_findings():
    findings = gate.scan_python(AUDIT_DEFECTS, "original.py")
    assert Counter(item["rule"] for item in findings) == {
        "PY_ASSERT_TAUTOLOGY": 2,
        "PY_FIXED_WAIT": 2,
        "PY_ABSOLUTE_XPATH": 1,
        "PY_FLOAT_MONEY": 2,
        "PY_TLS_DISABLED": 1,
        "PY_HARDCODED_CREDENTIAL": 1,
        "PY_SWALLOWED_ASSERT": 2,
        "PY_UNSAFE_COMMAND": 1,
    }
    tautologies = [item["line"] for item in findings if item["rule"] == "PY_ASSERT_TAUTOLOGY"]
    assert tautologies == [7, 9]
    assert all(item["path"] == "original.py" and item["severity"] == "error" and item["fix"]
               and item["column"] > 0 for item in findings)
    assert "fixture-only-marker" not in json.dumps(findings)


def test_valid_code_and_fixture_strings_pass_but_invalid_syntax_fails():
    assert gate.scan_python(VALID_CODE, "tests/valid.py") == []
    assert gate.scan_python("while active:\n    time.sleep(1)\n", "loop.py")[0]["rule"] == "PY_FIXED_WAIT"
    assert gate.scan_python("def broken(:", "invalid.py")[0]["rule"] == "PY_SYNTAX"


def test_static_only_ignores_target_code_configs_and_report_path():
    with TemporaryDirectory(prefix="gate-scope-", dir=gate.ROOT) as directory:
        base = Path(directory)
        target = base / "selected"
        target.mkdir()
        (target / "sentinel.py").write_text("raise RuntimeError('fixture must not run')\n", encoding="utf-8")
        (target / "sentinel.ts").write_text("throw new Error('fixture must not run');\n", encoding="utf-8")
        (target / "eslint.config.mjs").write_text("throw new Error('do not load config');\n", encoding="utf-8")
        (base / "outside.py").write_text("assert code == 200 or 201\n", encoding="utf-8")
        report_path = base / "evidence"
        env = {**os.environ, "QA_REPORT_DIR": str(report_path)}
        completed = subprocess.run(
            [sys.executable, "-I", str(gate.ROOT / "scripts" / "ai_harness_gate.py"),
             "--target", str(target.relative_to(gate.ROOT)), "--static-only", "--stdout"],
            cwd=target, env=env, shell=False, capture_output=True, text=True, timeout=30, check=False,
        )
        report = json.loads(completed.stdout)
        assert completed.returncode == 0, report
        assert report["passed"] and not report["findings"]
        assert {check["name"] for check in report["checks"] if check["status"] == "passed"} == {
            "python-ast", "typescript-ast",
        }
        assert not report_path.exists()


def test_containment_and_symlink_handling():
    with pytest.raises(ValueError):
        gate.selected_target(str(gate.ROOT.parent))
    with pytest.raises(ValueError):
        gate.selected_target("tests/../scripts")
    with TemporaryDirectory(prefix="gate-links-", dir=gate.ROOT) as directory:
        parent = Path(directory)
        target = parent / "target"
        target.mkdir()
        outside = parent / "outside"
        outside.mkdir()
        (outside / "sentinel.py").write_text("assert code == 200 or 201\n", encoding="utf-8")
        (outside / "sentinel.ts").write_text("expect(code === 200 || 201).toBeTruthy();\n", encoding="utf-8")
        link = target / "linked"
        try:
            link.symlink_to(outside, target_is_directory=True)
        except OSError as exc:
            pytest.skip(f"This host does not allow test symlinks: {exc}")
        with pytest.raises(ValueError):
            gate.selected_target(str(link))
        assert gate.run_gate(target, "static-only")["passed"]


def test_cli_exit_codes_and_report_persistence(monkeypatch, capsys):
    with TemporaryDirectory(prefix="gate-report-", dir=gate.ROOT) as directory:
        output = Path(directory) / "harness" / "gate.json"
        monkeypatch.setenv("QA_REPORT_DIR", directory)
        assert gate.main(["--static-only", "--stdout", "--target", str(gate.ROOT.parent)]) == 2
        assert json.loads(capsys.readouterr().out)["checks"][0]["name"] == "target"
        source = output.parent.parent / "bad.py"
        source.write_text("assert code == 200 or 201\n", encoding="utf-8")
        assert gate.main(["--static-only", "--stdout", "--target", str(source)]) == 1
        assert json.loads(capsys.readouterr().out)["findings"][0]["rule"] == "PY_ASSERT_TAUTOLOGY"
        assert not output.exists()
        monkeypatch.setattr(gate, "run_gate", lambda target, mode: {"passed": False, "mode": mode})
        assert gate.main([]) == 1
        assert json.loads(output.read_text(encoding="utf-8")) == json.loads(capsys.readouterr().out)
