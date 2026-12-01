import hashlib
import secrets
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from decimal import ROUND_HALF_EVEN, Decimal
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(username),
    currency TEXT NOT NULL, balance_cents INTEGER NOT NULL CHECK(balance_cents >= 0),
    initial_cents INTEGER NOT NULL CHECK(initial_cents >= 0)
);
CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY, from_account TEXT NOT NULL REFERENCES accounts(id),
    to_account TEXT NOT NULL REFERENCES accounts(id), amount_cents INTEGER NOT NULL,
    fee_cents INTEGER NOT NULL CHECK(fee_cents >= 0), currency TEXT NOT NULL,
    CHECK(from_account <> to_account), CHECK(amount_cents BETWEEN 100 AND 5000000)
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
    owner TEXT NOT NULL REFERENCES users(username), key TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status INTEGER NOT NULL, result TEXT NOT NULL, transfer_id TEXT UNIQUE REFERENCES transfers(id),
    PRIMARY KEY (owner, key), CHECK ((status = 201) = (transfer_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS transfers_source ON transfers(from_account);
CREATE INDEX IF NOT EXISTS transfers_destination ON transfers(to_account);
"""

CENT = Decimal("0.01")


def fee_cents(amount: Decimal) -> int:
    return int((amount * Decimal("0.0015")).quantize(CENT, rounding=ROUND_HALF_EVEN) * 100)


def money(cents: int) -> str:
    return format(Decimal(cents).scaleb(-2), ".2f")


def password_digest(value: str, salt: str) -> str:
    return hashlib.scrypt(value.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()


@contextmanager
def connect(path: Path, *, readonly: bool = False) -> Iterator[sqlite3.Connection]:
    name = f"{path.resolve().as_uri()}?mode=ro" if readonly else str(path)
    with contextmanager_connection(name, readonly) as db:
        yield db


@contextmanager
def contextmanager_connection(name: str, readonly: bool) -> Iterator[sqlite3.Connection]:
    db = sqlite3.connect(name, uri=readonly, timeout=5, isolation_level=None)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        yield db
    finally:
        db.close()


def initialize(path: Path, password: str, load_accounts: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with connect(path) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        with db:
            for username in ("qa_sender", "qa_recipient"):
                salt = secrets.token_hex(16)
                db.execute(
                    "INSERT OR IGNORE INTO users VALUES (?, ?, ?)",
                    (username, salt, password_digest(password, salt)),
                )
            accounts = [
                ("DO-1001", "qa_sender", "DOP", 10_000_000),
                ("DO-1002", "qa_sender", "DOP", 10_010),
                ("DO-2002", "qa_recipient", "DOP", 50_000),
                ("DO-3003", "qa_recipient", "USD", 50_000),
            ]
            for i in range(1, load_accounts + 1):
                accounts.extend([
                    (f"LOAD-{i:04d}", "qa_sender", "DOP", 50_000_000),
                    (f"SINK-{i:04d}", "qa_recipient", "DOP", 0),
                ])
            db.executemany("INSERT OR IGNORE INTO accounts VALUES (?, ?, ?, ?, ?)", [
                (*account, account[-1]) for account in accounts
            ])


def transfer_view(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"], "from_account": row["from_account"], "to_account": row["to_account"],
        "amount": money(row["amount_cents"]), "fee": money(row["fee_cents"]), "currency": row["currency"],
    }
