from __future__ import annotations

import json
import os
import re
from typing import Any


CASE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def load_enabled_cases() -> list[dict[str, Any]]:
    raw = os.environ.get("MONITOR_CASES_JSON", "").strip()
    if not raw:
        raise RuntimeError("MONITOR_CASES_JSON não foi configurado.")

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        raise RuntimeError("MONITOR_CASES_JSON precisa conter um JSON válido.") from None

    if not isinstance(payload, list):
        raise RuntimeError("MONITOR_CASES_JSON deve ser uma lista de casos.")

    enabled: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in payload:
        if not isinstance(item, dict) or item.get("enabled", True) is False:
            continue
        case_id = str(item.get("id", "")).strip()
        connector = str(item.get("connector", "")).strip()
        if not CASE_ID_RE.fullmatch(case_id):
            raise RuntimeError("Cada caso precisa de um id simples, em minúsculas, sem dados pessoais.")
        if case_id in seen:
            raise RuntimeError("Os ids dos casos precisam ser únicos.")
        if not connector:
            raise RuntimeError(f"O caso {case_id} precisa indicar o conector.")
        seen.add(case_id)
        enabled.append(item)

    if not enabled:
        raise RuntimeError("Nenhum caso está habilitado em MONITOR_CASES_JSON.")
    return enabled


def get_case(case_id: str) -> dict[str, Any]:
    for case in load_enabled_cases():
        if case["id"] == case_id:
            return case
    raise RuntimeError(f"O caso {case_id} não está configurado ou está desabilitado.")
