import json
import re
import sqlite3
from collections import Counter
from contextlib import closing
from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal
from pathlib import Path

MONEY = re.compile(r"[0-9]+\.[0-9]{2}")
CENT = Decimal("0.01")


def parse_money(value):
    if not isinstance(value, str) or not MONEY.fullmatch(value):
        raise ValueError("Expected an exact two-decimal money string")
    return Decimal(value)


def expected_fee(amount):
    return (amount * Decimal("0.0015")).quantize(CENT, rounding=ROUND_HALF_EVEN)


@dataclass(frozen=True)
class Receipt:
    key: str
    transfer_id: str
    source: str
    destination: str
    amount: str
    fee: str

    def payload(self):
        return {"from_account": self.source, "to_account": self.destination, "amount": self.amount,
                "currency": "DOP"}

    def result(self):
        return {**self.payload(), "id": self.transfer_id, "fee": self.fee}


def load_pair(number):
    return f"LOAD-{number:04d}", f"SINK-{number:04d}"


def snapshot(path: Path):
    with closing(sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True, timeout=5)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        return (
            db.execute("SELECT id, owner, currency, initial_cents, balance_cents FROM accounts").fetchall(),
            db.execute("SELECT id, from_account, to_account, amount_cents, fee_cents, currency FROM transfers")
            .fetchall(),
            db.execute("SELECT owner, key, fingerprint, status, result, transfer_id FROM idempotency_keys")
            .fetchall(),
            db.execute("PRAGMA foreign_key_check").fetchall(),
        )


def prepare_database(path, users):
    accounts, transfers, keys, orphans = snapshot(path)
    if transfers or keys or orphans or any(row["initial_cents"] != row["balance_cents"] for row in accounts):
        raise ValueError("Load requires a fresh, dedicated QA database with no transaction history")
    indexed = {row["id"]: row for row in accounts}
    pairs = {}
    for number in range(1, users + 1):
        source, destination = load_pair(number)
        sender, sink = indexed.get(source), indexed.get(destination)
        if (
            sender is None or sink is None or sender["owner"] != "qa_sender" or sink["owner"] != "qa_recipient"
            or sender["currency"] != "DOP" or sink["currency"] != "DOP" or sender["initial_cents"] <= 0
        ):
            raise ValueError(f"Database must contain the seeded DOP load pair {source}/{destination}")
        pairs[source] = (destination, sender["initial_cents"])
    return pairs


def reconcile(path, pairs, receipts):
    accounts, transfers, keys, orphans = snapshot(path)
    errors = []
    account_map = {row["id"]: row for row in accounts}
    transfer_map = {row["id"]: row for row in transfers}
    receipt_map = {receipt.transfer_id: receipt for receipt in receipts}
    if len(receipt_map) != len(receipts) or len({receipt.key for receipt in receipts}) != len(receipts):
        errors.append("Duplicate transfer ID or idempotency key in new-transfer responses")
    if len(transfer_map) != len(transfers):
        errors.append("Duplicate transfer ID in the database")
    if orphans:
        errors.append(f"{len(orphans)} database foreign-key violation(s)")

    ledger_delta = Counter()
    total_fees = 0
    for tx in transfers:
        tx_id = tx["id"]
        source, destination = tx["from_account"], tx["to_account"]
        amount, fee = tx["amount_cents"], tx["fee_cents"]
        if (
            source not in pairs or destination != pairs[source][0] or tx["currency"] != "DOP"
            or source not in account_map or destination not in account_map
        ):
            errors.append(f"Transfer {tx_id} does not match an assigned DOP pair")
        if type(amount) is not int or type(fee) is not int:
            errors.append(f"Transfer {tx_id} has non-integer ledger values")
            continue
        value = Decimal(amount).scaleb(-2)
        if fee != int(expected_fee(value) * 100):
            errors.append(f"Transfer {tx_id} has the wrong fee")
        total_fees += fee
        ledger_delta[source] -= amount + fee
        ledger_delta[destination] += amount
        receipt = receipt_map.get(tx_id)
        if receipt is None:
            errors.append(f"Transfer {tx_id} has no matching new-transfer response")
        elif (
            (source, destination) != (receipt.source, receipt.destination)
            or value != parse_money(receipt.amount) or Decimal(fee).scaleb(-2) != parse_money(receipt.fee)
        ):
            errors.append(f"Transfer {tx_id} disagrees with its HTTP receipt")
    for tx_id in receipt_map.keys() - transfer_map.keys():
        errors.append(f"New-transfer response {tx_id} has no committed transfer")

    key_counts = Counter(row["transfer_id"] for row in keys if row["transfer_id"] is not None)
    owner_key_counts = Counter((row["owner"], row["key"]) for row in keys)
    if any(count > 1 for count in owner_key_counts.values()):
        errors.append("Duplicate owner/idempotency key in the database")
    for row in keys:
        tx_id = row["transfer_id"]
        if row["status"] != 201 or tx_id not in transfer_map:
            errors.append(f"Idempotency row {row['key']} has no successful committed transfer")
            continue
        receipt = receipt_map.get(tx_id)
        try:
            fingerprint, result = json.loads(row["fingerprint"]), json.loads(row["result"])
        except (ValueError, TypeError):
            fingerprint = result = None
        if (
            not receipt or row["owner"] != "qa_sender" or row["key"] != receipt.key
            or fingerprint != receipt.payload() or result != receipt.result()
        ):
            errors.append(f"Idempotency row {row['key']} disagrees with its HTTP receipt")
    for tx_id in transfer_map:
        if key_counts[tx_id] != 1:
            errors.append(f"Transfer {tx_id} has {key_counts[tx_id]} idempotency rows (expected 1)")

    for row in accounts:
        expected = row["initial_cents"] + ledger_delta[row["id"]]
        if row["balance_cents"] < 0:
            errors.append(f"{row['id']} has a negative balance")
        if row["balance_cents"] != expected:
            errors.append(f"{row['id']} balance: committed {row['balance_cents']}, expected {expected}")
    actual_delta = sum(row["balance_cents"] - row["initial_cents"] for row in accounts)
    if actual_delta != -total_fees:
        errors.append(f"Total balance delta {actual_delta} does not equal negative fees {-total_fees}")
    return {
        "passed": not errors,
        "accounts": len(accounts),
        "transfers": len(transfers),
        "idempotency_rows": len(keys),
        "fee_cents": total_fees,
        "errors": errors,
    }
