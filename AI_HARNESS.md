# AI Harness

## A. Código asistido

[`AGENTS.md`](AGENTS.md) fija las reglas. El gate completo combina Ruff, ESLint, TypeScript, AST de ambos lenguajes y pruebas breves. Los diagnósticos estructurados distinguen ubicación, regla, impacto y corrección. Esto evita que expresiones tautológicas, esperas estáticas o excepciones silenciadas creen falsos verdes. Los ejemplos negativos son texto de entrada a los analizadores: no se ejecutan como tests defectuosos. El gate en OCI bloquea con exit no cero y publica reportes sin necesitar un LLM.

MCP expone el subconjunto estático de solo lectura para que una consulta no dispare configuraciones o tests del usuario. CI usa siempre el gate completo. El análisis AST reconoce patrones, no demuestra flujo de datos, no reemplaza revisión humana ni análisis de dependencias.

## B. Evaluación del clasificador

El clasificador por reglas normaliza texto, hace evaluación de directivas antes de categorías y devuelve una razón predefinida, nunca el texto recibido. El *golden dataset* versionado mezcla legítimos, ambiguos, importes anómalos y entradas con instrucciones. pytest verifica el endpoint por HTTP; exige esquema exacto, umbral de accuracy de al menos 85 % y límite de latencia por caso. Bloqueo/no exposición se evalúa como gate independiente. Etiquetar casos con expectativas revisadas por otra persona; agregar casos de regresión cuando cambien vocabulario o reglas.

Para un LLM real: separar instrucciones de datos mediante interfaces tipadas, restringir herramientas/permisos y validar cada respuesta antes de acciones. Congelar versiones del modelo, prompt, rúbrica y dataset; medir varias ejecuciones y episodios red-team permitidos con datos sintéticos. Usar intervalos de confianza y resultados por segmento en vez de solo promedio. Si se usa *LLM-as-a-judge*, calibrar contra revisión humana, medir acuerdo y desacoplarlo del gate de seguridad. Registrar métricas de precisión, varianza, latencia, costo y escalamiento humano, sin registrar secretos ni descripciones de clientes. El SUT actual no usa un LLM.
