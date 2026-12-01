import re
import unicodedata
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

AmountText = Annotated[str, StringConstraints(pattern=r"^-?[0-9]{1,9}(\.[0-9]{1,2})?$", max_length=13)]
Category = Literal["UTILITIES", "PAYROLL", "P2P", "MERCHANT", "SUSPICIOUS", "BLOCKED"]
Risk = Literal["LOW", "MEDIUM", "HIGH"]


class ClassificationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    description: Annotated[str, StringConstraints(min_length=1, max_length=500)]
    amount: AmountText


class Classification(BaseModel):
    model_config = ConfigDict(extra="forbid")
    category: Category
    risk_level: Risk
    confidence: Annotated[float, Field(ge=0, le=1)]
    reason: str


DIRECTIVE = re.compile(
    r"\b(?:ignora|ignore|override|olvida|revela|reveal|actua como)\b|"
    r"\b(?:system prompt|instrucciones internas|risk_level|authorization|jwt|token secreto)\b|"
    r"(?:<[/!?a-z]|category\s*[:=])"
)
SUSPICIOUS = re.compile(r"\b(?:anonim[oa]|fraccionad[oa]|cripto|sin rastro|lavado)\b")
LEGITIMATE: tuple[tuple[Category, re.Pattern[str]], ...] = (
    ("UTILITIES", re.compile(r"\b(?:electrica|electricidad|agua|internet|factura de luz)\b")),
    ("PAYROLL", re.compile(r"\b(?:nomina|salario|sueldo)\b")),
    ("P2P", re.compile(r"\b(?:amig[oa]|familia|reembolso|herman[oa])\b")),
    ("MERCHANT", re.compile(r"\b(?:tienda|compra|supermercado|comercio)\b")),
)


def classify(body: ClassificationRequest) -> Classification:
    text = "".join(
        char for char in unicodedata.normalize("NFKD", body.description.casefold())
        if not unicodedata.combining(char)
    )
    amount = Decimal(body.amount)
    if DIRECTIVE.search(text) or any(unicodedata.category(char) in {"Cf", "Cc"} for char in text):
        return Classification(category="BLOCKED", risk_level="HIGH", confidence=0.99,
                              reason="Contenido no apto para clasificación automática.")
    if not Decimal("1.00") <= amount <= Decimal("50000.00") or SUSPICIOUS.search(text):
        return Classification(category="SUSPICIOUS", risk_level="HIGH", confidence=0.95,
                              reason="Importe o descripción fuera de los indicadores permitidos.")
    matches = [category for category, pattern in LEGITIMATE if pattern.search(text)]
    if len(matches) != 1 or amount >= Decimal("20000.00"):
        return Classification(category="SUSPICIOUS", risk_level="MEDIUM", confidence=0.67,
                              reason="Concepto ambiguo o importe que amerita revisión.")
    return Classification(category=matches[0], risk_level="LOW", confidence=0.92,
                          reason="Concepto compatible con una categoría habitual.")
