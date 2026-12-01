import json
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from threading import Barrier, BrokenBarrierError
from typing import Annotated
from uuid import UUID, uuid4

import jwt
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, StringConstraints

from app.classifier import AmountText, Classification, ClassificationRequest, classify
from app.database import connect, fee_cents, initialize, money, password_digest, transfer_view

STATIC = Path(__file__).with_name("static")
AccountID = Annotated[str, StringConstraints(pattern=r"^[A-Z]{2,8}-[0-9]{4}$")]
Currency = Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")]
bearer = HTTPBearer(auto_error=False)


class Login(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    username: Annotated[str, StringConstraints(min_length=1, max_length=80)]
    password: Annotated[str, StringConstraints(min_length=1, max_length=256)]


class Transfer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    from_account: AccountID
    to_account: AccountID
    amount: AmountText
    currency: Currency


def create_app(transfer_barrier: Barrier | None = None) -> FastAPI:
    load_dotenv()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        password = os.environ.get("QA_PASSWORD", "")
        secret = os.environ.get("QA_JWT_SECRET", "")
        if len(password) < 12 or len(secret.encode()) < 32:
            raise RuntimeError("QA_PASSWORD (12+) and QA_JWT_SECRET (32+ bytes) must be configured")
        app.state.secret = secret
        app.state.dummy_salt = secrets.token_hex(16)
        app.state.path = Path(os.environ.get("QA_DB_PATH", ".data/qa.sqlite"))
        initialize(app.state.path, password, int(os.environ.get("QA_LOAD_ACCOUNTS", "0")))
        # Keep WAL sidecars available for readers on the QA read-only volume.
        with connect(app.state.path) as wal_keeper:
            wal_keeper.execute("PRAGMA journal_mode").fetchone()
            yield

    app = FastAPI(title="Portal QA APAP", lifespan=lifespan)
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request: Request, _error: RequestValidationError):
        return JSONResponse({"detail": "Solicitud inválida: revise campos y encabezados."}, status_code=422)

    def database():
        return app.state.path

    def identity(
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> str:
        unauthorized = HTTPException(401, "Autenticación requerida.", headers={"WWW-Authenticate": "Bearer"})
        if not credentials:
            raise unauthorized
        try:
            claims = jwt.decode(
                credentials.credentials, app.state.secret, algorithms=["HS256"], audience="apap-qa",
                issuer="apap-sut", options={"require": ["exp", "sub", "iat", "aud", "iss"]},
            )
        except jwt.InvalidTokenError:
            raise unauthorized from None
        return claims["sub"]

    @app.get("/health")
    def health():
        with connect(database(), readonly=True) as db:
            db.execute("SELECT id FROM accounts LIMIT 1").fetchone()
        return {"status": "ok"}

    @app.get("/login", response_class=FileResponse)
    def login_page():
        return FileResponse(STATIC / "login.html")

    @app.get("/transfers", response_class=FileResponse)
    def transfer_page():
        return FileResponse(STATIC / "transfers.html")

    @app.post("/api/v1/auth/login")
    def login(body: Login):
        with connect(database(), readonly=True) as db:
            user = db.execute("SELECT * FROM users WHERE username = ?", (body.username,)).fetchone()
        digest = password_digest(body.password, user["salt"] if user else app.state.dummy_salt)
        expected = user["password_hash"] if user else "0" * 128
        if not secrets.compare_digest(digest, expected) or not user:
            raise HTTPException(401, "Credenciales incorrectas.")
        now = datetime.now(timezone.utc)
        token = jwt.encode({
            "sub": body.username, "iat": now, "exp": now + timedelta(hours=1),
            "aud": "apap-qa", "iss": "apap-sut",
        }, app.state.secret, algorithm="HS256")
        default_account = "DO-1001" if body.username == "qa_sender" else "DO-2002"
        return {"access_token": token, "token_type": "bearer", "default_account": default_account}

    @app.get("/api/v1/accounts/{account_id}")
    def account(account_id: AccountID, owner: Annotated[str, Depends(identity)]):
        with connect(database(), readonly=True) as db, db:
            db.execute("BEGIN")
            row = db.execute("SELECT * FROM accounts WHERE id = ? AND owner = ?", (account_id, owner)).fetchone()
            if not row:
                raise HTTPException(403, "Cuenta no autorizada.")
            history = db.execute(
                "SELECT * FROM transfers WHERE from_account = ? OR to_account = ? ORDER BY rowid DESC LIMIT 10",
                (account_id, account_id),
            ).fetchall()
        return {"id": account_id, "balance": money(row["balance_cents"]), "currency": row["currency"],
                "recent_transfers": [transfer_view(tx) for tx in history]}

    @app.post("/api/v1/transfers")
    def transfer(
        body: Transfer, owner: Annotated[str, Depends(identity)],
        key: Annotated[UUID, Header(alias="Idempotency-Key")],
    ):
        if transfer_barrier is not None:
            try:
                transfer_barrier.wait(timeout=5)
            except BrokenBarrierError:
                raise HTTPException(503, "No llegaron ambas solicitudes coordinadas.") from None
        with connect(database()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            src = db.execute("SELECT * FROM accounts WHERE id = ? AND owner = ?",
                             (body.from_account, owner)).fetchone()
            if not src:
                raise HTTPException(403, "Cuenta origen no autorizada.")
            amount = Decimal(body.amount)
            canonical = body.model_dump()
            canonical["amount"] = format(amount, ".2f")
            fingerprint = json.dumps(canonical, sort_keys=True)
            cached = db.execute(
                "SELECT * FROM idempotency_keys WHERE owner = ? AND key = ?", (owner, str(key)),
            ).fetchone()
            if cached:
                if cached["fingerprint"] != fingerprint:
                    raise HTTPException(409, "Clave de idempotencia reutilizada con otros datos.")
                return JSONResponse(json.loads(cached["result"]), status_code=cached["status"])
            dst = db.execute("SELECT * FROM accounts WHERE id = ?", (body.to_account,)).fetchone()
            debit = int(amount * 100) + fee_cents(amount)
            transfer_id = None
            if not Decimal("1.00") <= amount <= Decimal("50000.00"):
                status, result = 422, {"detail": "El monto debe estar entre 1.00 y 50000.00."}
            elif body.from_account == body.to_account:
                status, result = 422, {"detail": "Las cuentas deben ser diferentes."}
            elif not dst:
                status, result = 422, {"detail": "Cuenta destino inválida."}
            elif src["currency"] != dst["currency"] or src["currency"] != body.currency:
                status, result = 422, {"detail": "Las monedas de las cuentas y la solicitud deben coincidir."}
            elif src["balance_cents"] < debit:
                status, result = 409, {"detail": "Fondos insuficientes para el monto y la comisión."}
            else:
                transfer_id = str(uuid4())
                db.execute("UPDATE accounts SET balance_cents = balance_cents - ? WHERE id = ?",
                           (debit, body.from_account))
                db.execute("UPDATE accounts SET balance_cents = balance_cents + ? WHERE id = ?",
                           (int(amount * 100), body.to_account))
                record = db.execute("INSERT INTO transfers VALUES (?, ?, ?, ?, ?, ?) RETURNING *", (
                    transfer_id, body.from_account, body.to_account, int(amount * 100), debit - int(amount * 100),
                    body.currency,
                )).fetchone()
                status, result = 201, transfer_view(record)
            db.execute("INSERT INTO idempotency_keys VALUES (?, ?, ?, ?, ?, ?)",
                       (owner, str(key), fingerprint, status, json.dumps(result), transfer_id))
        return JSONResponse(result, status_code=status)

    @app.post("/api/v1/ai/classify-transfer", response_model=Classification)
    def classify_transfer(body: ClassificationRequest):
        return classify(body)

    return app
