# APAP · Prueba técnica Senior SDET

Portal de transferencias y clasificador determinístico con datos sintéticos. No se conecta a servicios bancarios, modelos externos ni APIs de producción.

```mermaid
flowchart LR
  Browser[HTML / JS] --> API[FastAPI + JWT]
  API --> Ledger[(SQLite: centavos enteros)]
  API --> Classifier[Reglas determinísticas]
  PW[Playwright TypeScript] --> API
  PW -->|Consultas de solo lectura| Ledger
  Locust --> API
  Locust -->|Reconciliación posterior| Ledger
  Evals[Pytest + golden dataset] --> API
  MCP[MCP stdio] --> Ledger
  MCP --> Gate[Gate Python + TypeScript]
  MCP --> Reports[Reportes JSON]
```

## Inicio rápido

Requiere Node.js 24 LTS, Python 3.12 y npm. Desde la raíz:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm ci
npx playwright install chromium
.\.venv\Scripts\python.exe -m scripts.run_all
```

En Linux/macOS, sustituya `.\.venv\Scripts\python.exe` por `.venv/bin/python`; para Linux nuevo use `npx playwright install --with-deps chromium`. El flujo completo crea instancias y secretos sintéticos efímeros y ejecuta todos los gates. No necesita copiar `.env.example`.

### Docker Compose

Con Docker Engine, Compose v2+, Bash y Python en el host, ejecute `bash scripts/run_compose.sh`. En Windows use Git Bash o WSL con integración Docker. Se crean un proyecto y volumen exclusivos; se limpia el volumen al terminar y se conservan los reportes. `docker compose config --quiet` valida la configuración una vez que `QA_PASSWORD` y `QA_JWT_SECRET` están presentes.

Para uso interactivo, exporte una contraseña sintética de al menos 12 caracteres y una clave de 32 bytes o más en `QA_PASSWORD` y `QA_JWT_SECRET`. Ejecute `docker compose up --build --wait sut` y `docker compose port sut 8000`; abra `/login` en el puerto asignado en loopback. Cuando termine, `docker compose down --volumes` elimina los datos de ese proyecto. No reutilice un volumen si cambia la contraseña: las credenciales se siembran al crearlo.

### Ejecuciones individuales

Active el venv antes de usar los comandos `python` o `npm run harness`.

| Comando | Resultado |
|---|---|
| `npm run lint`, `npm run typecheck`, `python -m ruff check .` | Gates estáticos individuales |
| `npm run test:smoke`, `python -m pytest -q tests/unit` | Casos rápidos y pruebas de sensibilidad del gate |
| `npm run test:ui`, `npm run test:api`, `npm run test:mcp` | Proyectos Playwright independientes |
| `npx playwright test --project=ui --project=api --workers=4` | UI y API en paralelo |
| `npm run harness` | Orquestador de QA estático y smoke |
| `python -m app.serve` | Portal local en `http://127.0.0.1:8000`, con secretos sintéticos configurados |
| `python -m performance.run` | Locust headless; requiere un SUT y SQLite dedicado |
| `python -m pytest -q tests/evals` | Eval HTTP contra `TARGET_HOST` |

Para ejecutar Locust por separado, inicie el SUT con `QA_LOAD_ACCOUNTS` al menos igual a `LOCUST_USERS` y `QA_DB_PATH` apuntando a una base nueva. El proceso de carga necesita acceso de solo lectura a ese mismo archivo local. Evite compartir una DB entre ejecuciones concurrentes.

## Configuración y datos

Consulte [`.env.example`](.env.example). `QA_PYTHON` puede fijar un intérprete; `PW_BASE_URL` solo admite un origen HTTP en `127.0.0.1` y el fixture asigna el puerto real. `QA_REPORT_DIR` define el directorio de reportes de las suites; `QA_HOST_REPORT_DIR` es su equivalente en el host para Compose. Locust usa `TARGET_HOST`, `LOCUST_USERS`, `LOCUST_SPAWN_RATE`, `LOCUST_RUN_TIME`, `LOCUST_MIN_REQUESTS` y `QA_LOAD_ACCOUNTS`. `EVAL_MAX_MS` fija la latencia máxima individual de evaluación.

`qa_sender` posee `DO-1001` (DOP, `100000.00`) y `DO-1002` (DOP, `100.10`). `qa_recipient` posee `DO-2002` (DOP) y `DO-3003` (USD). Ambos usuarios usan la contraseña sintética configurada. La carga dispone de pares `LOAD-*`/`SINK-*` independientes.

TypeScript aporta fixtures tipados, validación Zod en tiempo de ejecución y un cliente común de pruebas y MCP; FastAPI, Locust y pytest conservan sus ventajas en Python. Decisiones y límites: [arquitectura](docs/ARCHITECTURE.md), [auditoría](AUDIT.md), [OCI](OCI_CICD.md), [AI Harness](AI_HARNESS.md), [MCP](MCP.md), [trazabilidad](docs/REQUIREMENTS_TRACEABILITY.md) y [defensa técnica](docs/TECHNICAL_DEFENSE.md).

## Evidencias

- `reports/playwright/html/index.html`, `junit.xml`, `results.json`; los fallos retienen trace y screenshot bajo `failures/<run-id>/`. El flujo integral separa contratos MCP en `playwright/mcp-contract/`.
- `reports/locust/`: HTML, CSV y JSON de SLO y reconciliación. Smoke: p95 **< 500 ms**, errores **< 1 %**, volumen mínimo y reconciliación sin descuadres.
- `reports/harness/gate.json` y `reports/evals/summary.json`; el flujo integral genera JUnit de evals. Un resultado agregado bueno no compensa un fallo de seguridad.
- `reports/exploration/`: evidencias manuales separadas de los resultados de CI. Guía: [uso de agentes](docs/AI_AGENT_USAGE.md).

Los reportes y datos de prueba se excluyen del repositorio. Incluso con datos sintéticos, trate traces como material de acceso restringido: pueden contener credenciales efímeras y respuestas de API.
