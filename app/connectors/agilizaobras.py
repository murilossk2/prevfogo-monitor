from __future__ import annotations

from datetime import datetime, timezone
from typing import Any


CONSULTATION_URL = "https://agilizaobras.maringa.pr.gov.br/consulta"


async def check_agilizaobras_once(
    case: dict[str, Any],
    previous: dict[str, Any] | None,
    attempt: int,
    storage: Any,
) -> dict[str, Any]:
    """Reporta a etapa humana exigida pelo reCAPTCHA do portal.

    O conector Vercel não tenta resolver ou contornar o desafio. A consulta
    funcional está disponível no runner local, que abre o portal e aguarda a
    pessoa completar o reCAPTCHA antes de enviar o formulário.
    """
    del previous, attempt, storage
    return {
        "status": "manual_verification_required",
        "caseId": case["id"],
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "portalUrl": CONSULTATION_URL,
        "reason": "O portal exige confirmação humana de reCAPTCHA; a execução Vercel não enviou uma consulta.",
    }
