from __future__ import annotations

import hashlib
import json
import unicodedata
from typing import Any, Callable


def normalize(value: Any) -> str:
    text = " ".join(str(value or "").split())
    return "".join(char for char in unicodedata.normalize("NFD", text) if unicodedata.category(char) != "Mn").lower()


def value_for(row: dict[str, Any] | None, label_part: str) -> str:
    wanted = normalize(label_part)
    fields = (row or {}).get("fields") or {}
    for label, value in fields.items():
        if wanted in normalize(label):
            return str(value or "")
    return ""


def _event_id(case_id: str, event_type: str, identity: str, old: Any, new: Any, fields: dict[str, Any]) -> str:
    material = json.dumps([case_id, event_type, identity, old or "", new or "", fields or {}], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]


def _make_event(case: dict[str, Any], event_type: str, identity: str, fields: dict[str, Any], details: dict[str, Any] | None = None) -> dict[str, Any]:
    details = details or {}
    date = value_for({"fields": fields}, "data registro") or value_for({"fields": fields}, "data emissao")
    status = value_for({"fields": fields}, "situacao")
    type_name = value_for({"fields": fields}, "tipo") or value_for({"fields": fields}, "tipo grpr")
    number = value_for({"fields": fields}, "numero documento")
    messages = {
        "process_status_changed": f"Situação atual mudou para {details.get('to', '')}",
        "history_added": f"Novo lançamento: {type_name}{f' em {date}' if date else ''}{f' — {status}' if status else ''}",
        "history_status_changed": f"Situação do lançamento {type_name}{f' de {date}' if date else ''}: {details.get('from', '')} → {details.get('to', '')}",
        "payment_guide_added": f"Nova guia {number or type_name}{f' emitida em {date}' if date else ''}{f' — {status}' if status else ''}",
        "payment_status_changed": f"Situação da guia {number or type_name}: {details.get('from', '')} → {details.get('to', '')}",
        "document_added": f"Novo documento em {type_name or 'registro'}{f' de {date}' if date else ''}",
        "history_updated": f"Lançamento atualizado: {type_name}{f' em {date}' if date else ''}",
        "payment_guide_updated": f"Guia atualizada: {number or type_name}{f' emitida em {date}' if date else ''}",
    }
    event = {
        "id": _event_id(case["id"], event_type, identity, details.get("from"), details.get("to"), fields),
        "caseId": case["id"],
        "connector": case["connector"],
        "label": case.get("label") or case["connector"],
        "type": event_type,
        "occurredAt": date,
        "summary": messages.get(event_type, event_type),
        "fields": fields,
    }
    event.update(details)
    return event


def _row_identity(row: dict[str, Any], category: str) -> str:
    if category == "history":
        values = [value_for(row, "data registro"), value_for(row, "tipo")]
    else:
        values = [value_for(row, "data emissao"), value_for(row, "tipo grpr"), value_for(row, "numero documento")]
    return "|".join(normalize(value) for value in values)


def _compare_rows(case: dict[str, Any], previous: list[dict[str, Any]], current: list[dict[str, Any]], category: str) -> list[dict[str, Any]]:
    identity: Callable[[dict[str, Any]], str] = lambda row: _row_identity(row, category)
    old_by_id = {identity(row): row for row in previous}
    events: list[dict[str, Any]] = []

    for row in current:
        key = identity(row)
        old = old_by_id.get(key)
        if old is None:
            event_type = "history_added" if category == "history" else "payment_guide_added"
            events.append(_make_event(case, event_type, key, row.get("fields", {})))
            continue

        old_status = value_for(old, "situacao")
        new_status = value_for(row, "situacao")
        status_changed = bool(old_status and new_status and normalize(old_status) != normalize(new_status))
        if status_changed:
            event_type = "history_status_changed" if category == "history" else "payment_status_changed"
            events.append(_make_event(case, event_type, key, row.get("fields", {}), {"from": old_status, "to": new_status}))

        if int(row.get("documentCount", 0)) > int(old.get("documentCount", 0)):
            events.append(_make_event(case, "document_added", key, row.get("fields", {})))

        if row.get("fields") != old.get("fields") and not status_changed:
            event_type = "history_updated" if category == "history" else "payment_guide_updated"
            events.append(_make_event(case, event_type, key, row.get("fields", {})))

    return events


def compare_site_snapshot(previous: dict[str, Any] | None, current: dict[str, Any], case: dict[str, Any]) -> list[dict[str, Any]]:
    if not previous:
        return []
    events: list[dict[str, Any]] = []
    old_status = next((value for key, value in previous.get("summary", {}).items() if normalize(key) == "situacao atual"), "")
    new_status = next((value for key, value in current.get("summary", {}).items() if normalize(key) == "situacao atual"), "")
    if old_status and new_status and normalize(old_status) != normalize(new_status):
        events.append(_make_event(case, "process_status_changed", "current-status", {}, {"from": old_status, "to": new_status}))
    events.extend(_compare_rows(case, previous.get("history", []), current.get("history", []), "history"))
    events.extend(_compare_rows(case, previous.get("guides", []), current.get("guides", []), "guide"))
    return events
