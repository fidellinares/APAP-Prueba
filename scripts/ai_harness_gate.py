"""APAP quality gate. Static-only mode parses source without loading target code."""

import argparse
import ast
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tokenize
from pathlib import Path
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[1]
IGNORED = {".git", ".venv", "venv", "node_modules", "dist", "reports", ".data",
           "__pycache__", ".pytest_cache", ".ruff_cache", "playwright-report", "test-results"}
PY_SUFFIXES = {".py", ".pyi"}
TS_SUFFIXES = {".ts", ".tsx", ".mts", ".cts"}
CHECKS = ("python-ast", "typescript-ast", "ruff", "eslint", "tsc", "python-unit", "node-smoke")


class Rule(NamedTuple):
    id: str
    message: str
    fix: str


TAUTOLOGY = Rule("PY_ASSERT_TAUTOLOGY", "A truthy literal makes the assertion pass.",
                 "Compare each alternative explicitly or use membership.")
WAIT = Rule("PY_FIXED_WAIT", "A fixed delay does not observe readiness.",
            "Wait for a locator, event, or bounded condition instead.")
MONEY = Rule("PY_FLOAT_MONEY", "A floating-point conversion can corrupt monetary arithmetic.",
             "Use Decimal constructed from text and quantize with the required rounding.")
XPATH = Rule("PY_ABSOLUTE_XPATH", "An absolute XPath couples the test to document structure.",
             "Use a role, label, or stable test ID.")
TLS = Rule("PY_TLS_DISABLED", "TLS certificate verification is disabled.",
           "Use a trusted certificate or CA bundle.")
CREDENTIAL = Rule("PY_HARDCODED_CREDENTIAL", "A credential is defined in source.",
                  "Read it from the environment, a secret store, or an isolated fixture.")
SWALLOW = Rule("PY_SWALLOWED_ASSERT", "The exception handler can silently swallow a failed assertion.",
               "Re-raise, fail explicitly, or catch only the expected non-assertion error.")
SHELL = Rule("PY_UNSAFE_COMMAND", "The call invokes a shell instead of a fixed argument vector.",
             "Use subprocess with an explicit executable and argument list, without shell.")


def finding(path, node, rule):
    return {
        "rule": rule.id, "path": path, "line": node.lineno, "column": node.col_offset + 1,
        "severity": "error", "message": rule.message, "fix": rule.fix,
    }


def syntax_finding(path, line, column, rule="PY_SYNTAX"):
    return {
        "rule": rule, "path": path, "line": line, "column": column, "severity": "error",
        "message": "Python source could not be parsed." if rule == "PY_SYNTAX" else "Cannot read source.",
        "fix": "Correct the source syntax and use a supported source encoding.",
    }


def name_of(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return f"{name_of(node.value)}.{node.attr}".lstrip(".")
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return ""


def words(text):
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", text).lower()


def money_hint(node):
    return any(
        re.search(r"\b(?:amount|balance|fee|commission|price|money|total|importe|monto|saldo)\b",
                  words(name_of(part)).replace("_", " "))
        for part in ast.walk(node)
        if isinstance(part, (ast.Name, ast.Attribute, ast.Subscript))
        or isinstance(part, ast.Constant) and isinstance(part.value, str)
    )


def is_credential(name):
    return bool(re.search(
        r"(?:^|[_-])(?:password|passwd|passphrase|token|secret|api[_-]?key|authorization)(?:$|[_-])",
        words(name).split(".")[-1],
    ))


def has_secret_literal(node):
    return isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes)) and bool(
        node.value.strip()
    )


def embedded_secret(name, node, path):
    if not is_credential(name) or not has_secret_literal(node):
        return False
    key = words(name).split(".")[-1]
    return not (
        (key == "token_type" and node.value == "bearer")
        or (key == "authorization" and path.startswith("tests/") and node.value == "Bearer not-a-jwt")
    )


def absolute_xpath(value):
    return bool(re.match(r"^(?:(?:xpath\s*=\s*)?/(?!/)|(?:xpath\s*=\s*)?//html(?:/|\[|$))",
                         value.strip(), re.IGNORECASE))


def catches_assertion(node):
    if node is None:
        return True
    candidates = node.elts if isinstance(node, ast.Tuple) else (node,)
    return any(name_of(part).split(".")[-1] in {"AssertionError", "Exception", "BaseException"}
               for part in candidates)


def contains_assertion(body):
    pending = list(body)
    while pending:
        node = pending.pop()
        if isinstance(node, ast.Assert) or (
            isinstance(node, ast.Call) and name_of(node.func).split(".")[-1].startswith("assert")
        ):
            return True
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            pending.extend(ast.iter_child_nodes(node))
    return False


def diagnostic_only(statement):
    if isinstance(statement, ast.Pass):
        return True
    if isinstance(statement, ast.Return):
        return statement.value is None or (
            isinstance(statement.value, ast.Constant) and statement.value.value is None
        )
    if not isinstance(statement, ast.Expr):
        return False
    if isinstance(statement.value, ast.Constant):
        return statement.value.value is Ellipsis or isinstance(statement.value.value, str)
    if isinstance(statement.value, ast.Call):
        return name_of(statement.value.func) == "print" or name_of(
            statement.value.func
        ).split(".")[-1] in {"debug", "info", "warning", "error", "exception", "critical", "log"}
    return False


def scan_python(source, path):
    try:
        tree = ast.parse(source, filename=path)
    except SyntaxError as exc:
        return [syntax_finding(path, exc.lineno or 1, exc.offset or 1)]

    results = []
    aliases = {}
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            aliases.update({item.asname: item.name for item in node.names if item.asname})
        elif isinstance(node, ast.ImportFrom):
            aliases.update({item.asname or item.name: f"{node.module}.{item.name}" for item in node.names})

    def report(node, rule):
        results.append(finding(path, node, rule))

    def call_name(node):
        raw = name_of(node.func)
        head, separator, tail = raw.partition(".")
        return aliases.get(head, head) + separator + tail

    def check_predicate(node):
        if isinstance(node, ast.BoolOp):
            if isinstance(node.op, ast.Or):
                literal = next((value for value in node.values
                                if isinstance(value, ast.Constant) and bool(value.value)), None)
                if literal is not None:
                    report(literal, TAUTOLOGY)
            for value in node.values:
                check_predicate(value)
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            check_predicate(node.operand)

    def converted_money(node):
        if any(money_hint(arg) for arg in node.args):
            return True
        parent = parents.get(node)
        while isinstance(parent, (ast.BinOp, ast.UnaryOp)):
            parent = parents.get(parent)
        if isinstance(parent, (ast.Assign, ast.AnnAssign, ast.NamedExpr)):
            targets = parent.targets if isinstance(parent, ast.Assign) else [parent.target]
            return any(money_hint(target) for target in targets)
        return False

    def bounded_poll(node):
        current = node
        while (parent := parents.get(current)) is not None:
            if isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.For, ast.AsyncFor)):
                break
            if isinstance(parent, ast.While):
                if current not in parent.body or not isinstance(parent.test, ast.BoolOp):
                    return False

                def deadline_check(test):
                    return isinstance(test, ast.Compare) and any(
                        re.search(r"\b(?:deadline|timeout)\b", words(name_of(part)).replace("_", " "))
                        for part in ast.walk(test) if isinstance(part, (ast.Name, ast.Attribute))
                    )

                checks = [deadline_check(test) for test in parent.test.values]
                return isinstance(parent.test.op, ast.And) and any(checks) and not all(checks)
            current = parent
        return False

    for node in ast.walk(tree):
        if isinstance(node, ast.Assert):
            check_predicate(node.test)
        elif isinstance(node, (ast.Try, ast.TryStar)):
            assertion = contains_assertion(node.body)
            for handler in node.handlers:
                direct = handler.type is not None and name_of(handler.type).endswith("AssertionError")
                if (assertion or direct) and catches_assertion(handler.type) and all(
                    diagnostic_only(statement) for statement in handler.body
                ):
                    report(handler, SWALLOW)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if any(
                embedded_secret(name_of(target.slice if isinstance(target, ast.Subscript) else target),
                                node.value, path)
                for target in targets
            ):
                report(node, CREDENTIAL)
        elif isinstance(node, ast.Dict):
            for key, value in zip(node.keys, node.values, strict=True):
                if embedded_secret(name_of(key), value, path):
                    report(value, CREDENTIAL)
        elif isinstance(node, ast.Call):
            call = call_name(node)
            method = call.split(".")[-1]
            if method == "wait_for_timeout" or (call == "time.sleep" and not bounded_poll(node)):
                report(node, WAIT)
            if call in {"float", "builtins.float"} and converted_money(node):
                report(node, MONEY)
            if method in {"locator", "wait_for_selector", "query_selector", "query_selector_all",
                          "find_element", "find_elements", "xpath", "click", "fill"}:
                for arg in node.args:
                    if isinstance(arg, ast.Constant) and isinstance(arg.value, str) and absolute_xpath(
                        arg.value
                    ):
                        report(arg, XPATH)
            if method in {"assertTrue", "assertFalse"} and node.args:
                check_predicate(node.args[0])
            if method in {"fill", "type"} and isinstance(node.func, ast.Attribute) and node.args:
                receiver = node.func.value
                if isinstance(receiver, ast.Call) and name_of(receiver.func).endswith(
                    (".locator", ".get_by_label", ".get_by_placeholder", ".get_by_test_id")
                ) and any(is_credential(name_of(arg).strip("#[]")) for arg in receiver.args):
                    if has_secret_literal(node.args[0]):
                        report(node.args[0], CREDENTIAL)
            if call in {"os.system", "os.popen", "asyncio.create_subprocess_shell",
                        "subprocess.getoutput", "subprocess.getstatusoutput"}:
                report(node, SHELL)
            for kw in node.keywords:
                if kw.arg == "verify" and isinstance(kw.value, ast.Constant) and kw.value.value is False:
                    report(kw, TLS)
                if embedded_secret(kw.arg or "", kw.value, path):
                    report(kw, CREDENTIAL)
                if (call.startswith("subprocess.") and kw.arg == "shell"
                        and not (isinstance(kw.value, ast.Constant) and kw.value.value is False)):
                    report(kw, SHELL)
    return sorted(results, key=lambda item: (item["line"], item["column"], item["rule"]))


def is_link(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def selected_target(value):
    candidate = Path(value)
    if ".." in candidate.parts:
        raise ValueError("Parent traversal is not supported.")
    if not candidate.is_absolute():
        if candidate.anchor:
            raise ValueError("Use a workspace-relative or fully absolute path.")
        candidate = ROOT / candidate
    if candidate == ROOT:
        return ROOT
    relative = candidate.relative_to(ROOT)
    current = ROOT
    for component in relative.parts:
        if component.lower() in IGNORED:
            raise ValueError("Target is in an excluded directory.")
        current /= component
        if is_link(current.lstat()):
            raise ValueError("Symlink or reparse-point targets are not allowed.")
    if not current.is_dir() and not (current.is_file() and current.suffix.lower() in PY_SUFFIXES | TS_SUFFIXES):
        raise ValueError("Target must be a directory or a supported Python/TypeScript source file.")
    return current


def python_files(path):
    info = path.lstat()
    if is_link(info):
        return
    if stat.S_ISDIR(info.st_mode):
        for entry in sorted(path.iterdir()):
            if entry.name.lower() not in IGNORED:
                yield from python_files(entry)
    elif stat.S_ISREG(info.st_mode) and path.suffix.lower() in PY_SUFFIXES:
        yield path


def scan_python_tree(target):
    results = []
    for path in python_files(target):
        relative = path.relative_to(ROOT).as_posix()
        try:
            with tokenize.open(path) as source:
                results.extend(scan_python(source.read(), relative))
        except (OSError, UnicodeError, SyntaxError):
            results.append(syntax_finding(relative, 1, 1, "PY_READ"))
    return results


def run_command(argv, *, env=None, timeout=120):
    return subprocess.run(argv, cwd=ROOT, shell=False, env=env, capture_output=True,
                          encoding="utf-8", errors="replace", timeout=timeout, check=False)


def scan_typescript_tree(target, node, *, timeout):
    env = {key: value for key, value in os.environ.items()
           if not key.upper().startswith("NODE_")}
    command = run_command([node, str(ROOT / "scripts" / "typescript_static_gate.ts"), str(target)],
                          env=env, timeout=timeout)
    if command.returncode:
        raise ValueError("Trusted TypeScript scanner did not complete successfully.")
    findings = json.loads(command.stdout)
    if not isinstance(findings, list):
        raise ValueError("Trusted TypeScript scanner did not return a findings array.")
    return findings


def trusted_node():
    executable = "node.exe" if os.name == "nt" else "node"
    for entry in os.get_exec_path():
        path = Path(entry.strip('"'))
        if path.is_absolute() and (node := shutil.which(str(path / executable))):
            return node
    return None


def run_gate(target, mode):
    checks = []
    findings = []
    node = trusted_node()
    python = [sys.executable, "-B", "-m"]
    commands = {
        "ruff": [*python, "ruff", "check", "--no-cache", "."],
        "eslint": [node, str(ROOT / "node_modules" / "eslint" / "bin" / "eslint.js"), "."],
        "tsc": [node, str(ROOT / "node_modules" / "typescript" / "bin" / "tsc"), "--noEmit"],
        "python-unit": [*python, "pytest", "-q", "-p", "no:cacheprovider", "tests/unit"],
        "node-smoke": [node, "--test", "tests/harness/*.test.ts"],
    }
    for name in CHECKS:
        if (mode == "static-only" and name in commands) or (
            mode == "lint-only" and name not in {"ruff", "eslint", "tsc"}
        ):
            checks.append({"name": name, "status": "skipped"})
            continue
        try:
            if name in commands:
                argv = commands[name]
                if not argv[0]:
                    raise ValueError("Node 24 executable was not found.")
                completed = run_command(argv)
                check = {"name": name, "status": "failed" if completed.returncode else "passed",
                         "exitCode": completed.returncode}
                if completed.returncode:
                    check["detail"] = (completed.stdout + completed.stderr).strip()[-6000:]
                checks.append(check)
            else:
                if name == "python-ast":
                    detected = scan_python_tree(target)
                else:
                    if node is None:
                        raise ValueError("Node 24 executable was not found.")
                    detected = scan_typescript_tree(target, node, timeout=8 if mode == "static-only" else 120)
                findings.extend(detected)
                checks.append({"name": name, "status": "failed" if detected else "passed",
                               "exitCode": int(bool(detected))})
        except (OSError, ValueError, RecursionError, subprocess.SubprocessError) as exc:
            checks.append({"name": name, "status": "failed", "exitCode": 1,
                           "detail": str(exc) if mode != "static-only" else type(exc).__name__})
    return {
        "passed": all(check["status"] != "failed" for check in checks),
        "mode": mode, "target": target.relative_to(ROOT).as_posix(), "checks": checks,
        "findings": sorted(findings, key=lambda item: (item["path"], item["line"],
                                                      item["column"], item["rule"])),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--static-only", action="store_true", help="Parse only; never execute target code.")
    group.add_argument("--lint-only", action="store_true", help="Run Ruff, ESLint, and tsc only.")
    parser.add_argument("--target", default=".", help="Workspace-relative or contained absolute source path.")
    parser.add_argument("--stdout", action="store_true", help="Suppress saving the JSON report to disk.")
    args = parser.parse_args(argv)
    mode = "static-only" if args.static_only else "lint-only" if args.lint_only else "full"
    try:
        target = selected_target(args.target)
    except (OSError, ValueError):
        report = {"passed": False, "mode": mode, "target": None, "checks": [
            {"name": "target", "status": "failed", "exitCode": 2,
             "detail": "Expected an existing, non-symlink source path within the workspace."},
        ], "findings": []}
        print(json.dumps(report, indent=2))
        return 2
    report = run_gate(target, mode)
    if mode != "static-only" and not args.stdout:
        output = ROOT / (os.environ.get("QA_REPORT_DIR") or "reports") / "harness" / "gate.json"
        try:
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        except OSError as exc:
            report["passed"] = False
            report["checks"].append({"name": "report", "status": "failed", "exitCode": 1,
                                     "detail": str(exc)})
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
