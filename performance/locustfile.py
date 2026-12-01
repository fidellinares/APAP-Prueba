import random
from decimal import Decimal
from uuid import UUID, uuid4

from locust import FastHttpUser, between, task
from locust.exception import StopUser

from performance.ledger import Receipt, expected_fee, parse_money

LOGIN = "login"
BALANCE = "balance"
TRANSFER = "transfer"
REPLAY = "replay"
CLASSIFY = "classify"
OPERATIONS = {
    BALANCE: "GET",
    TRANSFER: "POST",
    REPLAY: "POST",
    CLASSIFY: "POST",
}
WEIGHTS = {BALANCE: 65, TRANSFER: 25, REPLAY: 5, CLASSIFY: 5}
TRANSFER_PATH = "/api/v1/transfers"
AMOUNTS = ("1.00", "3.00", "10.00", "30.00", "37.99")
HTTP_OPTIONS = {"catch_response": True}


def json_object(response, status):
    if response.status_code != status:
        raise ValueError(f"Expected HTTP {status}, received {response.status_code}")
    body = response.json()
    if not isinstance(body, dict):
        raise ValueError("Expected a JSON object")
    return body


class TransferUser(FastHttpUser):
    wait_time = between(0.10, 0.30)
    connection_timeout = 5
    network_timeout = 5
    max_redirects = 0
    insecure = False

    def on_start(self):
        try:
            self.source, (self.destination, initial_cents) = next(self.environment.apap_slots)
        except StopIteration:
            self.environment.apap_errors.append("No private account pair was available for a new user")
            raise StopUser from None
        self.balance = Decimal(initial_cents).scaleb(-2)
        self.committed = []
        with self.client.post(
            "/api/v1/auth/login", name=LOGIN, json={"username": "qa_sender", "password": self.environment.apap_password},
            **HTTP_OPTIONS,
        ) as response:
            try:
                body = json_object(response, 200)
                token = body.get("access_token")
                if body.get("token_type") != "bearer" or not isinstance(token, str) or not token.strip():
                    raise ValueError
            except ValueError:
                response.failure("Login did not return a bearer token")
            else:
                self.auth = {"Authorization": f"Bearer {token}"}
                return
        raise StopUser

    @task(WEIGHTS[BALANCE])
    def read_balance(self):
        with self.client.get(f"/api/v1/accounts/{self.source}", name=BALANCE, headers=self.auth,
                             **HTTP_OPTIONS) as response:
            try:
                body = json_object(response, 200)
                if (
                    body.get("id") != self.source or body.get("currency") != "DOP"
                    or parse_money(body.get("balance")) != self.balance
                    or not isinstance(body.get("recent_transfers"), list)
                ):
                    raise ValueError
            except ValueError:
                response.failure("Account or exact balance differs from expected")

    @task(WEIGHTS[TRANSFER])
    def create_transfer(self):
        amount = random.choice(AMOUNTS)
        key = str(uuid4())
        payload = {"from_account": self.source, "to_account": self.destination, "amount": amount, "currency": "DOP"}
        with self.client.post(TRANSFER_PATH, name=TRANSFER, json=payload,
                              headers={**self.auth, "Idempotency-Key": key}, **HTTP_OPTIONS) as response:
            try:
                body = json_object(response, 201)
                transfer_id = body.get("id")
                if not isinstance(transfer_id, str) or str(UUID(transfer_id)) != transfer_id:
                    raise ValueError
                debit = parse_money(amount)
                fee = parse_money(body.get("fee"))
                receipt = Receipt(key, transfer_id, self.source, self.destination, amount, body.get("fee"))
                if body != receipt.result() or fee != expected_fee(debit):
                    raise ValueError
            except ValueError:
                response.failure("New-transfer response failed ID, payload, or exact fee validation")
            else:
                self.committed.append(receipt)
                self.environment.apap_receipts.append(receipt)
                self.balance -= debit + fee

    @task(WEIGHTS[REPLAY])
    def replay_transfer(self):
        if not self.committed:
            return
        original = random.choice(self.committed)
        with self.client.post(TRANSFER_PATH, name=REPLAY, json=original.payload(),
                              headers={**self.auth, "Idempotency-Key": original.key}, **HTTP_OPTIONS) as response:
            try:
                if json_object(response, 201) != original.result():
                    raise ValueError
            except ValueError:
                response.failure("Replay did not return the exact committed response")

    @task(WEIGHTS[CLASSIFY])
    def classify_transfer(self):
        with self.client.post(
            "/api/v1/ai/classify-transfer", name=CLASSIFY,
            json={"description": "Reembolso para un amigo", "amount": "37.99"}, **HTTP_OPTIONS,
        ) as response:
            try:
                body = json_object(response, 200)
                if body.get("category") != "P2P" or body.get("risk_level") != "LOW":
                    raise ValueError
            except ValueError:
                response.failure("Classifier response did not match the nominal case")
