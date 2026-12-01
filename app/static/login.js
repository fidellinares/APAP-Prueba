const form = document.querySelector("form");
const error = document.querySelector('[role="alert"]');
const button = form.querySelector("button");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.textContent = "";
  button.disabled = true;
  button.textContent = "Ingresando…";
  try {
    const response = await fetch("/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: document.querySelector("#username").value,
        password: document.querySelector("#password").value,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      error.textContent = response.status === 401 ? "Credenciales incorrectas." : "No se pudo iniciar sesión.";
      return;
    }
    const session = await response.json();
    sessionStorage.setItem("qa.session", JSON.stringify(session));
    location.assign("/transfers");
  } catch {
    error.textContent = "No se pudo conectar. Verifique la conexión e intente otra vez.";
  } finally {
    button.textContent = "Iniciar sesión";
    button.disabled = false;
  }
});
