# Defensa técnica · 45 minutos

| Minutos | Demostración |
|---|---|
| 0–8 | Recorrer arquitectura y ejecutar el login; explicar por qué FastAPI/Locust/pytest en Python y Playwright/MCP en TypeScript. |
| 8–20 | Abrir los dos casos de concurrencia y el de fallo de persistencia. Mostrar `BEGIN IMMEDIATE`, el fixture de barrera y los saldos observados con SQL de solo lectura. |
| 20–28 | Mostrar el caso HTTP 500 del POM y reporte Playwright. Comparar sincronización por eventos con las esperas del código auditado. |
| 28–36 | Explicar CSV y reconciliación Locust; mostrar un hallazgo del gate estático y la separación de precisión y seguridad en el dataset. |
| 36–45 | Ejecutar contratos MCP; discutir límites de stdio, el diseño OCI y un cambio corto solicitado por el evaluador. |

## Preguntas difíciles

- **¿Por qué no confiar en `Promise.all`?** Un solapamiento en el cliente no indica dónde estuvieron las peticiones en el SUT. Solo la instancia de prueba coordinada espera a ambas en la barrera, antes de competir por la escritura SQLite; luego se comprueba que una clave o un saldo limitante producen un solo asiento.
- **¿Cómo detecta un cambio de redondeo?** Los importes `30.00` y `10.00` caen en empates que deben redondear hacia centavos pares en direcciones distintas. Se contrastan valores manuales, un oráculo independiente Decimal.js y lo que realmente persistió.
- **¿Por qué un error 500 no garantiza que nada se transfirió?** La respuesta puede perderse tras el commit. El cliente conserva una clave si reintenta el mismo payload durante la sesión actual. La intercepción comprueba recuperación y reutilización; no simula un envío después del commit. Una mejora sería probar esa ventana y persistir un identificador de operación recuperable.
- **¿Por qué separar carga de UI?** La carga necesita fondos y cuentas exclusivas y una base cuyo saldo inicial se pueda reconciliar; UI necesita estados pequeños, pruebas independientes y un navegador. El humo local mide la topología ensayada, no capacidad de producción.
- **¿Puede la IA dar un falso verde?** La exactitud agregada no salva un fallo de seguridad/esquema/latencia. El gate de código no depende de la evaluación del producto ni de un modelo; comprueba el análisis estático contra ejemplos positivos y negativos.
- **¿Por qué MCP no ejecuta todas las pruebas?** La herramienta analiza archivos de forma estática. Configuraciones y tests de un checkout pueden ejecutar código; la versión completa solo corre como etapa explícita y confiable del pipeline. No se ofrece shell ni SQL arbitrario.
- **¿Qué cambiaría para banca real?** Libro mayor de partida doble con cuenta de comisiones, motor transaccional compartido, autorización por operador y políticas explícitas de caducidad/reintento. SQLite serializa todos los escritores y no es una base multi-nodo.

## Cambios cortos que se pueden ensayar

1. Añadir un nuevo monto de empate al caso parametrizado sin cambiar el oráculo del servidor.
2. Agregar una regla de formulario con aserción de ausencia de POST y un caso negativo equivalente de API.
3. Añadir una descripción ambigua al dataset y verificar que el gate agregado no sustituye al de seguridad.
4. Probar un archivo de código con un antipatrón conocido sobre el gate estático, sin añadirlo a la suite que pasa CI.
