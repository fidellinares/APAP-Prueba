import json
import sqlite3
from contextlib import closing
from decimal import Decimal
from uuid import uuid4

import pytest

from app.database import initialize
from performance.ledger import Receipt, expected_fee, parse_money, prepare_database, reconcile
from performance.run import slo_gates


@pytest.fixture
def ledger(tmp_path):
    path = tmp_path / "load.sqlite"
    initialize(path, "synthetic-password-only", 2)
    return path, prepare_database(path, 2)


def commit(path, *, with_key=True):
    receipt = Receipt(str(uuid4()), str(uuid4()), "LOAD-0001", "SINK-0001", "30.00", "0.04")
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("INSERT INTO transfers VALUES (?, ?, ?, 3000, 4, 'DOP')",
                   (receipt.transfer_id, receipt.source, receipt.destination))
        db.execute("UPDATE accounts SET balance_cents = balance_cents - 3004 WHERE id = ?", (receipt.source,))
        db.execute("UPDATE accounts SET balance_cents = balance_cents + 3000 WHERE id = ?", (receipt.destination,))
        if with_key:
            db.execute("INSERT INTO idempotency_keys VALUES ('qa_sender', ?, ?, 201, ?, ?)",
                       (receipt.key, json.dumps(receipt.payload()), json.dumps(receipt.result()), receipt.transfer_id))
    return receipt


def test_reconciles_exact_account_movements_and_fee(ledger):
    path, pairs = ledger
    result = reconcile(path, pairs, [commit(path)])
    assert result["passed"] and result["fee_cents"] == 4
    with pytest.raises(ValueError, match="fresh, dedicated"):
        prepare_database(path, 2)


def test_rejects_mismatched_accounts_even_if_total_is_conserved(ledger):
    path, pairs = ledger
    receipt = commit(path)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("UPDATE accounts SET balance_cents = balance_cents + 1 WHERE id = 'LOAD-0001'")
        db.execute("UPDATE accounts SET balance_cents = balance_cents - 1 WHERE id = 'SINK-0001'")
    result = reconcile(path, pairs, [receipt])
    assert not result["passed"]
    assert {error.split()[0] for error in result["errors"]} == {"LOAD-0001", "SINK-0001"}


def test_rejects_orphan_transfer_and_duplicate_new_receipt(ledger):
    path, pairs = ledger
    receipt = commit(path)
    orphan = commit(path, with_key=False)
    result = reconcile(path, pairs, [receipt, receipt])
    assert not result["passed"]
    assert any("Duplicate transfer ID" in error for error in result["errors"])
    assert any(orphan.transfer_id in error and "0 idempotency rows" in error for error in result["errors"])


def test_money_preserves_exact_precision_and_half_even_fee():
    with pytest.raises(ValueError, match="two-decimal"):
        parse_money(30.0)
    with pytest.raises(ValueError, match="two-decimal"):
        parse_money("30.000")
    assert expected_fee(parse_money("30.00")) == Decimal("0.04")
    assert expected_fee(parse_money("10.00")) == Decimal("0.02")


@pytest.mark.parametrize(("requests", "failures", "p95", "expected"), [
    (101, 1, 499, {"p95": True, "error_rate": True}),
    (100, 1, 500, {"p95": False, "error_rate": False}),
    (0, 0, None, {"p95": False, "error_rate": False}),
])
def test_slo_thresholds_are_strict_and_reject_no_traffic(requests, failures, p95, expected):
    assert slo_gates(requests, failures, p95) == expected
