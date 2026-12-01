# Contrato APAP para agentes de programación

## Arquitectura y convenciones

- `app/`: mini-SUT bancario FastAPI, UI y SQLite. `src/` y `tests/ui`, `tests/api`, `tests/mcp`: automatización TypeScript con Playwright o el cliente MCP oficial. `performance/` usa Locust; `tests/evals/` valida la IA por HTTP; `tests/unit/` y `tests/harness/` contienen checks rápidos.
- Usa Node 24, módulos ESM, importaciones relativas explícitas `.ts`, TypeScript estricto y ESLint. Para Python, activa `.venv`, usa Ruff, tipos en las interfaces nuevas y pytest. Conserva los contratos API y JSON tipados.
- Implementa Page Objects por página o componente. Encapsula locators y acciones en el POM y deja los resultados de negocio explícitos en los tests. Prioriza `getByRole`, `getByLabel` y, si hace falta, un `getByTestId` estable; evita selectores frágiles y XPath absoluto.
- Cada prueba tiene fixtures independientes, datos identificables y su propia sesión/estado; no compartas JWT, transferencias o cuentas mutables entre casos. Usa auto-waiting, aserciones web-first, espera de eventos o polling acotado por condición. No uses `waitForTimeout` ni `wait_for_timeout`; tampoco uses `time.sleep` ni temporizadores como esperas fijas. Un intervalo de polling requiere tanto una condición de salida como un plazo.
- Maneja importes, saldos y comisiones con `Decimal` en Python y `Decimal.js` en TypeScript, construidos desde texto. Aplica redondeo bancario a dos decimales donde el contrato financiero lo exige. No conviertas dinero con `float`, `Number` o `parseFloat`.
- No uses credenciales hardcodeadas ni las registres; obténlas del entorno o de fixtures aislados. Mantén activas la validación TLS y la verificación de certificados. Excepcionalmente, un fixture HTTPS aislado con `baseURL` literal de loopback y certificado autofirmado puede declarar `ignoreHTTPSErrors: true` si el mantenedor aprueba la excepción y la propiedad está precedida directamente por `// qa-harness: allow-https-errors loopback - <motivo concreto>`. No se autoriza `verify=False`.
- No construyas comandos de shell: usa ejecutable fijo, argumentos separados, `shell=False` en Python o `shell: false` en Node. Nunca ejecutes código de un target MCP. No reportes valores secretos en hallazgos.
- No uses alternativas sueltas en aserciones: compara cada alternativa o comprueba pertenencia. Nunca silencies un fallo con un `except`/`catch` vacío o que solo registre el error; re-lánzalo o verifica explícitamente el error esperado.

## Validación de cambios

Ejecuta `python scripts/ai_harness_gate.py` desde el checkout de confianza con `.venv` activo. Ejecuta Ruff, ESLint, `tsc --noEmit`, ambos analizadores AST y solo las suites rápidas (`tests/unit`, `npm run test:smoke` equivale a `node --test tests/harness/*.test.ts`). No incluyas una invocación recursiva del gate en las suites. Añade la suite de integración correspondiente al comportamiento cambiado.

- El gate emite un objeto JSON; por defecto también guarda `$QA_REPORT_DIR/harness/gate.json` o `reports/harness/gate.json`. `--stdout` evita el archivo. Código `0`: pasa; `1`: falla un check, hay hallazgos o no se pudo guardar evidencia; `2`: target inválido. `--lint-only` limita la ejecución a Ruff, ESLint y tsc.
- `--target <ruta>` selecciona el archivo o subárbol Python/TypeScript para los scanners, relativo a la raíz fija o absoluto dentro de ella. Los lint/tests en modo completo siguen operando sobre el checkout de confianza. Se rechazan targets fuera de la raíz o a través de enlaces y se omiten enlaces descendientes, dependencias y reportes.
- Para MCP usa solo `python -I <script fijo> --target <ruta> --static-only --stdout` con entorno y ejecutables de confianza. Este modo analiza AST sin importar módulos del target, cargar configs de lint, correr pruebas ni escribir reportes. La raíz se deriva del script, no del directorio de trabajo. Los ejemplos negativos deben quedar en cadenas de fixture, nunca en código ejecutado.
- Los scanners son reglas sintácticas, no un análisis de flujo o de dependencias; no sustituyen revisión de código ni verificaciones de integración.
