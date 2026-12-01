# Plan de pruebas: portal de transferencias

| Trazabilidad | Escenario | Pasos y resultado esperado |
|---|---|---|
| SUT-01, R2-01 | Transferencia confirmada | Iniciar sesión como `qa_sender`; verificar el saldo inicial; enviar `30.00 DOP` a `DO-2002`; correlacionar el ID que devuelve HTTP 201 con el estado y una única fila. Confirmar saldo `99969.96 DOP`. |
| R2-01 | Validación de formulario | Probar `0.99`, `50000.01` y la misma cuenta como destino por separado. Esperar alerta relevante, ningún POST, saldo e historial intactos. |
| R2-01 | Resiliencia y recuperación | Interceptar el POST y retenerlo hasta comprobar `aria-busy`, estado de envío y botón deshabilitado. Entregar HTTP 500; verificar alerta, ausencia de éxito y saldo inalterado. Retirar intercepción y reintentar: misma clave y un solo débito persistido. |
| SUT-02, R2-02 | Éxito y límites de dinero | Leer el saldo inicial de ambas cuentas; contrastar HTTP, oráculo Decimal.js y SQLite. `30.00` y `10.00` discriminan ambos lados del empate half-even; aceptar los extremos `1.00` y `50000.00`. |
| R2-02 | Reglas de negocio | Rechazar mínimos/máximos excedidos, negativos, misma cuenta, cuentas de distinta moneda, moneda de solicitud incorrecta y saldo que cubre el monto pero no la comisión. Verificar saldos e inexistencia de transferencia. |
| R2-02 | Identidad y autorización | Sin token, token inválido, consulta ajena y débito desde cuenta ajena: 401/403 y ningún cambio en la base. |
| R2-02 | Replay | Enviar una clave dos veces: mismo HTTP/JSON, mismo ID y un único débito. Reutilizar la clave con otro importe: 409 con saldos intactos. Repetir con dos peticiones coordinadas. |
| R2-02 | Contención de saldo | Dos peticiones contra `DO-1002`, saldo `100.10`, cada una por `100.00` más comisión: ambas se rechazarían. Para demostrar exactamente un ganador, usar `99.00` más `0.15`; juntas exceden el saldo. Esperar 201 y 409, una fila y saldo `0.95`. |
| R2-02 | Rollback a media operación | En una base desechable, provocar un error de integridad determinístico al insertar la transferencia; verificar que no quedan ni movimientos, ni claves, ni cambios de saldo. |

Cada caso usa una instancia local con base exclusiva. Solo los dos casos de concurrencia habilitan la barrera de dos participantes justo antes de `BEGIN IMMEDIATE`; no dependen de coincidencia temporal del cliente.
