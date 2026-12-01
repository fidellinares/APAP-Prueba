# Arquitectura y decisiones

**SUT.** Un solo proceso FastAPI sirve páginas estáticas, login y API. JWT HS256 verifica expiración, emisor y audiencia; las contraseñas de demostración se derivan con scrypt y sal por usuario. El origen debe pertenecer al sujeto; el destino puede pertenecer a otra persona. El historial y saldo se leen en una misma transacción consistente.

**Invariantes financieros.** Validación decimal en el borde y almacenamiento entero en centavos. Para `30.00 × 0.0015 = 0.045`, half-even produce `0.04`; para `10.00`, `0.015` produce `0.02`. `BEGIN IMMEDIATE` serializa los escritores antes de consultar estado, y agrupa débito, crédito, asiento y clave. Un fallo SQL revierte la operación. Las comisiones se descuentan del sistema simulado, sin una cuenta contable explícita.

**Idempotencia.** Se guarda el HTTP/JSON original por `(usuario, UUID)` y payload canónico (importe normalizado a dos decimales). La misma solicitud repite la respuesta exacta, incluidas las negativas de negocio almacenadas. Otra solicitud con la misma clave devuelve 409; no se guardan fallos previos a autorización/validación ni excepciones 5xx. El formulario conserva la clave en memoria para el mismo payload tras un fallo incierto; no es una cola durable y se pierde al recargar la página.

**Aislamiento.** Cada prueba UI/API arranca su propia API y DB en un directorio temporal; una barrera exclusiva de los dos casos de concurrencia coordina la llegada al límite transaccional. La carga/evals usan otro proceso y otro SQLite. Las pruebas de MCP arrancan su propio proceso stdio y no dependen de ejecución previa de UI o Locust. El análisis de código y el clasificador no requieren acceso a un LLM.

**Límites de producción.** SQLite en WAL permite lectores concurrentes pero un escritor a la vez; no es apropiado como base distribuida. Evolución: libro mayor de partida doble y cuenta de comisiones, motor transaccional compartido con estrategia de bloqueos, auditoría durable, cuotas, rotación de claves, almacenamiento de sesión HttpOnly, métricas por endpoint y versionado del esquema. No desplegar este SUT sintético como un sistema bancario.
