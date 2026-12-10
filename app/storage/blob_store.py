from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from vercel import blob


def _case_path(case_id: str) -> str:
    return f"cases/{case_id}"


class BlobStore:
    """Armazena snapshots e PDFs em um Vercel Blob privado."""

    async def read_json(self, pathname: str) -> Any | None:
        try:
            result = await blob.get_blob(pathname, access="private")
        except blob.BlobNotFoundError:
            return None
        return json.loads(result.body.decode("utf-8"))

    async def write_json(self, pathname: str, value: Any) -> None:
        body = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        await blob.put_blob(
            pathname,
            body,
            access="private",
            allow_overwrite=True,
            content_type="application/json; charset=utf-8",
        )

    async def get_snapshot(self, case_id: str) -> dict[str, Any] | None:
        return await self.read_json(f"{_case_path(case_id)}/snapshot.json")

    async def save_snapshot(self, case_id: str, snapshot: dict[str, Any]) -> None:
        await self.write_json(f"{_case_path(case_id)}/snapshot.json", snapshot)

    async def get_case_status(self, case_id: str) -> dict[str, Any] | None:
        return await self.read_json(f"{_case_path(case_id)}/status.json")

    async def save_case_status(self, case_id: str, status: str, details: dict[str, Any] | None = None) -> None:
        await self.write_json(f"{_case_path(case_id)}/status.json", {
            "status": status,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
            **(details or {}),
        })

    async def get_events(self, case_id: str) -> list[dict[str, Any]]:
        value = await self.read_json(f"{_case_path(case_id)}/events.json")
        return value if isinstance(value, list) else []

    async def append_events(self, case_id: str, events: list[dict[str, Any]]) -> None:
        if not events:
            return
        prior = await self.get_events(case_id)
        known = {item.get("id") for item in prior}
        merged = prior + [item for item in events if item.get("id") not in known]
        await self.write_json(f"{_case_path(case_id)}/events.json", merged[-5000:])

    async def save_pdf(self, case_id: str, document_id: str, content: bytes) -> str:
        pathname = f"documents/{case_id}/{document_id}.pdf"
        await blob.put_blob(
            pathname,
            content,
            access="private",
            allow_overwrite=True,
            content_type="application/pdf",
        )
        return pathname

    async def acquire_case_lock(self, case_id: str) -> dict[str, str] | None:
        pathname = f"locks/{case_id}.json"
        lock = {
            "caseId": case_id,
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
        try:
            result = await blob.put_blob(
                pathname,
                json.dumps(lock, separators=(",", ":")).encode("utf-8"),
                access="private",
                content_type="application/json",
            )
            return {"pathname": pathname, "etag": result.etag}
        except Exception:
            try:
                await blob.get_blob(pathname, access="private")
            except blob.BlobNotFoundError:
                raise
            return None

    async def release_case_lock(self, pathname: str, etag: str) -> None:
        try:
            await blob.delete_blob(pathname, if_match=etag)
        except Exception as delete_error:
            try:
                current = await blob.head_blob(pathname, access="private")
            except blob.BlobNotFoundError:
                return
            if current.etag != etag:
                # Uma execução antiga não pode remover o lock de uma execução nova.
                return
            raise delete_error

    async def save_run_report(self, report: dict[str, Any]) -> None:
        latest = await self.read_json("runs/latest.json") or {"runs": []}
        history = list(latest.get("runs", []))
        history.insert(0, report)
        await self.write_json("runs/latest.json", {"runs": history[:100]})
