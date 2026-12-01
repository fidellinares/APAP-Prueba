const session = JSON.parse(sessionStorage.getItem("qa.session") ?? "null");
if (!session) location.replace("/login");

const form = document.querySelector("form");
const refresh = document.querySelector("#refresh");
const balance = document.querySelector('[data-testid="balance"]');
const rows = document.querySelector("tbody");
const status = document.querySelector("#status");
const error = document.querySelector("#error");
const source = document.querySelector("#from_account");
const headers = { Authorization: `Bearer ${session?.access_token}` };
let pendingTransfer;

function busy(value) {
  form.setAttribute("aria-busy", String(value));
  for (const element of form.querySelectorAll("input, select, button")) element.disabled = value;
}

function render(account) {
  balance.textContent = `${account.balance} ${account.currency}`;
  rows.replaceChildren();
  for (const tx of account.recent_transfers) {
    const row = rows.insertRow();
    for (const value of [tx.id, tx.from_account, tx.to_account, tx.amount, tx.fee]) {
      row.insertCell().textContent = value;
    }
  }
}

async function loadAccount(id) {
  const response = await fetch(`/api/v1/accounts/${encodeURIComponent(id)}`, {
    headers, signal: AbortSignal.timeout(6000),
  });
  if (response.status === 401) {
    sessionStorage.removeItem("qa.session");
    location.replace("/login");
  }
  if (!response.ok) throw new Error("No se pudo consultar la cuenta.");
  render(await response.json());
}

async function refreshAccount() {
  busy(true);
  error.textContent = "";
  balance.textContent = "Consultando…";
  rows.replaceChildren();
  try {
    await loadAccount(source.value.trim());
  } catch {
    balance.textContent = "—";
    error.textContent = "No se pudo consultar la cuenta.";
  } finally {
    busy(false);
  }
}

function validate(body) {
  const match = /^([0-9]{1,9})(?:\.([0-9]{1,2}))?$/.exec(body.amount);
  if (!match) return "Ingrese un monto válido con hasta dos decimales.";
  const cents = BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  if (cents < 100n || cents > 5000000n) return "El monto debe estar entre 1.00 y 50000.00.";
  if (!body.to_account || !body.from_account) return "Complete ambas cuentas.";
  if (body.to_account === body.from_account) return "Las cuentas deben ser diferentes.";
  return "";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  status.textContent = "";
  const body = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, value.trim()]));
  error.textContent = validate(body);
  if (error.textContent) return;
  busy(true);
  status.textContent = "Enviando transferencia…";
  const payload = JSON.stringify(body);
  if (pendingTransfer?.payload !== payload) pendingTransfer = { payload, key: crypto.randomUUID() };
  try {
    const response = await fetch("/api/v1/transfers", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": pendingTransfer.key },
      body: payload,
      signal: AbortSignal.timeout(6000),
    });
    status.textContent = "";
    if (response.status === 401) {
      sessionStorage.removeItem("qa.session");
      location.replace("/login");
      return;
    }
    if (response.status >= 500) {
      error.textContent = "No se pudo confirmar la transferencia. Puede reintentar sin duplicar el débito.";
      return;
    }
    const result = await response.json();
    pendingTransfer = undefined;
    if (response.status !== 201 || typeof result.id !== "string") {
      error.textContent = result.detail ?? "No se pudo confirmar la transferencia.";
      return;
    }
    status.textContent = `Transferencia confirmada: ${result.id}`;
    try {
      await loadAccount(body.from_account);
    } catch {
      balance.textContent = "—";
      rows.replaceChildren();
      error.textContent = "Transferencia confirmada, pero no se pudo actualizar el saldo.";
    }
  } catch {
    status.textContent = "";
    error.textContent = "No se pudo confirmar la transferencia. Puede reintentar sin duplicar el débito.";
  } finally {
    busy(false);
  }
});

refresh.addEventListener("click", refreshAccount);
if (session) {
  source.value = session.default_account;
  void refreshAccount();
}
