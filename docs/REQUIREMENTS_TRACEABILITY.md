# Trazabilidad APAP

| ID | Reto | Requisito | Implementación | Validación | Evidencia | Estado |
|---|---|---|---|---|---|---|
| SUT-01 | SUT | Login, JWT, UI, saldo e historial | `app/` | Seed, éxito UI y API | `reports/playwright/junit.xml` | verificado |
| SUT-02 | SUT | Precisión, autorización, atomicidad, idempotencia | `app/` | Half-even, DB, rollback y barrera de concurrencia | `reports/playwright/junit.xml` | verificado |
| R1-01 | 1 | Cinco hallazgos y correcciones verificables | `AUDIT.md` | Revisión documental y referencias a los tests | `AUDIT.md` | verificado |
| R2-01 | 2 | POM, fixtures aislados, UI y error 500 | `tests/ui/`, `src/qa/` | Proyecto `ui`, 6/6 | HTML, JUnit y trace de fallo observado | verificado |
| R2-02 | 2 | API y SQLite: bordes, acceso, replay y concurrencia | `tests/api/` | Proyecto `api`, 18/18 | `reports/playwright/html/` y JUnit | verificado |
| R3-01 | 3 | Carga ponderada, SLOs y reconciliación | `performance/` | Smoke headless y tests de límites estrictos | `reports/locust/`: HTML, CSV y JSON | verificado |
| R4-01 | 4 | Compose aislado y reproducible | `Dockerfile`, `docker-compose.yml` | `bash scripts/run_compose.sh` terminó con código 0 y desmontó el proyecto | `reports/compose-apap-verify-c7f686dc24/` | verificado |
| R4-02 | 4 | Etapas OCI, publicación y arquitectura | `oci/build_spec.yaml`, `OCI_CICD.md` | YAML parseado, sintaxis Bash válida; sin tenancy | Sin publicación en Object Storage | bloqueado |
| R5-01 | 5 | Contrato de agentes y gate estático/completo | `AGENTS.md`, `scripts/` | AST, lint, tipos, 13 unitarias Python y 3 smoke Node | `reports/harness/gate.json` | verificado |
| R5-02 | 5 | Golden dataset, esquema, seguridad, accuracy y latencia | `tests/evals/` | 3 pruebas pytest; 21 casos HTTP | `reports/evals/summary.json` y JUnit | verificado |
| R6-01 | 6 | MCP stdio, tres tools y un recurso tipados | `mcp_server/` | Descubrimiento e invocación con cliente real | `reports/playwright/mcp-contract/junit.xml` | verificado |
| R6-02 | 6 | Contención de rutas, DB solo lectura y comandos fijos | `mcp_server/`, `tests/mcp/` | 5 contratos totales, incluidos negativos defensivos | `reports/playwright/mcp-contract/junit.xml` | verificado |

## Plan de implementación

1. Construir el SUT y el modelo transaccional; auditar la suite original contra ese diseño.
2. Ejecutar UI/API contra instancias y bases exclusivas por prueba; contrastar HTTP con SQLite.
3. Medir carga sobre datos sintéticos dedicados y reconciliar cuentas tras la corrida.
4. Integrar análisis estático, evals HTTP y contratos del servidor MCP stdio.
5. Orquestar los gates con Compose y OCI, conservando evidencia también cuando fallen.
6. Ejecutar el flujo, revisar sensibilidad de los gates y actualizar estados con evidencia real.

## Evidencia de la ejecución final

`.\.venv\Scripts\python.exe -m scripts.run_all` terminó con código **0** en Windows (Node 24.11.1, Python 3.12.2): **48 pruebas aprobadas, 0 fallidas**. Los 21 casos HTTP del dataset forman parte de una prueba de evaluación agregada y no se suman otra vez.

- **Locust:** 4 usuarios, rampa de 4/s, 12 s configurados. 226 peticiones del perfil más 4 logins (230 globales), p95 global de **35 ms**, **0 errores**. Se reconciliaron 44 cuentas y 45 transferencias con 45 claves asociadas; comisiones acumuladas de 104 centavos. Es un smoke local, no una proyección de capacidad.
- **Evals:** **21/21** categorías y riesgos correctos, esquema y seguridad aprobados; latencia máxima individual **24.382 ms** frente al límite de 500 ms.
- **Sensibilidad:** los detectores rechazan el antipatrón de auditoría; las pruebas cubren `500 ms` y `1 %` exactos, falta de tráfico, diferencias de saldo, falta de clave y respuestas del clasificador que repiten un canario sintético. Playwright prueba dos empates de redondeo, el replay y rollback por fallo de persistencia.

## Verificación con Docker Compose

Docker Desktop con motor Linux y Compose v5.8.1 construyó las imágenes del proyecto, comprobó el healthcheck y ejecutó todas las suites. `bash scripts/run_compose.sh` terminó con código **0** y retiró el contenedor, el volumen y la red de la ejecución.

- **Playwright UI/API:** 24/24 con cuatro workers. **MCP:** 5/5.
- **Locust:** 228 solicitudes incluidas las de login, p95 global de **73 ms**, **0 errores** y 69 transferencias reconciliadas.
- **AI Harness:** siete checks aprobados. **Evals:** 3/3 pruebas de pytest y 21/21 casos del dataset correctos.

El código validado está publicado en [fidellinares/APAP-Prueba](https://github.com/fidellinares/APAP-Prueba), rama `main`, commit `175717d`.

## Pendientes de infraestructura

En OCI falta una tenancy con runner, Vault y bucket privado para ejecutar el pipeline y verificar la publicación real. La validación de Compose fue local; no equivale a una ejecución en OCI.
