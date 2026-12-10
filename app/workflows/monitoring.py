from __future__ import annotations

from datetime import timedelta
from typing import Any

from vercel import workflow

from app.connectors import CONNECTORS
from app.core.config import get_case
from app.storage.blob_store import BlobStore
from app.workflows.registry import wf


@wf.step
async def check_case_once(case_id: str, attempt: int) -> dict[str, Any]:
    case = get_case(case_id)
    connector = CONNECTORS.get(case.get("connector"))
    if connector is None:
        raise RuntimeError(f"Não existe conector registrado para o caso {case_id}.")
    storage = BlobStore()
    previous = await storage.get_snapshot(case_id)
    return await connector(case, previous, attempt, storage)


@wf.step
async def release_lock(pathname: str, etag: str) -> None:
    await BlobStore().release_case_lock(pathname, etag)


@wf.step
async def update_case_status(case_id: str, status: str, details: dict[str, Any]) -> None:
    await BlobStore().save_case_status(case_id, status, details)


def _retry_delay_seconds(attempt: int) -> int:
    # O limite de 30 minutos mantém as tentativas duráveis dentro da cota Hobby.
    return min(1800, 5 * (2 ** min(max(attempt - 1, 0), 12)))


@wf.workflow
async def monitor_case(case_id: str, lock_path: str, lock_etag: str) -> dict[str, Any]:
    attempt = 1
    try:
        try:
            while True:
                result = await check_case_once(case_id, attempt)
                if result.get("status") == "manual_verification_required":
                    await update_case_status(case_id, "manual_verification_required", {
                        "checkedAt": result.get("checkedAt"),
                        "reason": result.get("reason"),
                        "portalUrl": result.get("portalUrl"),
                    })
                    return result
                if result.get("status") != "captcha_rejected":
                    await update_case_status(case_id, "completed", {
                        "checkedAt": result.get("checkedAt"),
                        "eventCount": result.get("eventCount", 0),
                        "downloadCount": result.get("downloadCount", 0),
                        "failureCount": result.get("failureCount", 0),
                    })
                    return result
                await workflow.sleep(timedelta(seconds=_retry_delay_seconds(attempt)))
                attempt += 1
        except Exception as error:
            await update_case_status(case_id, "error", {"reason": type(error).__name__})
            raise
    finally:
        await release_lock(lock_path, lock_etag)
