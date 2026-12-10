from __future__ import annotations

import hmac
import os
from contextlib import AsyncExitStack
from datetime import datetime, timezone
from urllib.parse import quote

from fastapi import FastAPI, Header, HTTPException, Response
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.background import BackgroundTask
from vercel import blob, workflow

from app.core.config import load_enabled_cases
from app.storage.blob_store import BlobStore
from app.workflows import monitor_case


app = FastAPI(title="Monitor de Processos", docs_url=None, redoc_url=None)


def _authorize(authorization: str | None, secret_name: str) -> None:
    expected = os.environ.get(secret_name, "")
    if not expected:
        raise HTTPException(status_code=503, detail=f"Configure {secret_name} no ambiente antes de usar esta rota.")
    provided = authorization or ""
    if not hmac.compare_digest(provided, f"Bearer {expected}"):
        raise HTTPException(status_code=401, detail="Não autorizado.")


async def _start_scheduled_run(slot: str, authorization: str | None) -> JSONResponse:
    _authorize(authorization, "CRON_SECRET")
    cases = load_enabled_cases()
    store = BlobStore()
    started_at = datetime.now(timezone.utc).isoformat()
    outcomes: list[dict[str, str]] = []

    for case in cases:
        case_id = case["id"]
        lock = await store.acquire_case_lock(case_id)
        if lock is None:
            outcomes.append({"caseId": case_id, "status": "already_running"})
            continue
        try:
            await store.save_case_status(case_id, "running", {"slot": slot, "startedAt": started_at})
            run = await workflow.start(
                monitor_case,
                case_id=case_id,
                lock_path=lock["pathname"],
                lock_etag=lock["etag"],
            )
            outcomes.append({"caseId": case_id, "status": "started", "runId": run.run_id})
        except Exception as error:
            await store.release_case_lock(lock["pathname"], lock["etag"])
            await store.save_case_status(case_id, "error", {"slot": slot, "reason": type(error).__name__})
            outcomes.append({"caseId": case_id, "status": "start_failed", "reason": type(error).__name__})

    report = {"slot": slot, "startedAt": started_at, "cases": outcomes}
    await store.save_run_report(report)
    return JSONResponse(status_code=202, content=report)


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/cron/morning")
async def cron_morning(authorization: str | None = Header(default=None)) -> JSONResponse:
    return await _start_scheduled_run("morning", authorization)


@app.get("/api/cron/afternoon")
async def cron_afternoon(authorization: str | None = Header(default=None)) -> JSONResponse:
    return await _start_scheduled_run("afternoon", authorization)


@app.get("/api/dashboard")
async def dashboard(authorization: str | None = Header(default=None)) -> dict:
    _authorize(authorization, "DASHBOARD_TOKEN")
    store = BlobStore()
    cases = load_enabled_cases()
    sites = []
    all_events = []
    for case in cases:
        snapshot = await store.get_snapshot(case["id"])
        last_run = await store.get_case_status(case["id"])
        if snapshot:
            public_snapshot = dict(snapshot)
            for document in public_snapshot.get("documents", []):
                if document.get("status") == "downloaded":
                    document["downloadUrl"] = f"/api/documents/{quote(case['id'])}/{quote(document['id'])}"
            sites.append({"status": "ok", **public_snapshot, "lastRun": last_run})
        else:
            sites.append({"caseId": case["id"], "connector": case["connector"], "label": case.get("label") or case["connector"], "status": "pending", "lastRun": last_run})
        all_events.extend(await store.get_events(case["id"]))

    all_events.sort(key=lambda event: str(event.get("occurredAt") or ""), reverse=True)
    run_report = await store.read_json("runs/latest.json") or {"runs": []}
    return {
        "schemaVersion": 1,
        "checkedAt": max((site.get("checkedAt", "") for site in sites), default=""),
        "sites": sites,
        "events": all_events[:500],
        "runs": run_report.get("runs", []),
    }


@app.get("/api/documents/{case_id}/{document_id}")
async def document(case_id: str, document_id: str, authorization: str | None = Header(default=None)) -> Response:
    _authorize(authorization, "DASHBOARD_TOKEN")
    if not any(case.get("id") == case_id for case in load_enabled_cases()):
        raise HTTPException(status_code=404, detail="Documento não encontrado.")
    snapshot = await BlobStore().get_snapshot(case_id)
    if not snapshot:
        raise HTTPException(status_code=404, detail="Documento não encontrado.")
    item = next((document for document in snapshot.get("documents", []) if document.get("id") == document_id), None)
    if not item or item.get("status") != "downloaded" or not item.get("blobPath"):
        raise HTTPException(status_code=404, detail="Documento não encontrado.")
    stack = AsyncExitStack()
    try:
        download = await stack.enter_async_context(blob.stream_blob(item["blobPath"], access="private"))
    except blob.BlobNotFoundError:
        raise HTTPException(status_code=404, detail="Arquivo não encontrado no armazenamento.") from None
    filename = str(item.get("filename") or f"{document_id}.pdf").replace('"', "")
    return StreamingResponse(
        download,
        media_type=download.metadata.content_type or "application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
        background=BackgroundTask(stack.aclose),
    )
