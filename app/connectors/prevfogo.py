from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from http.cookiejar import CookieJar
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, urlparse
from urllib.request import HTTPCookieProcessor, Request, build_opener

from bs4 import BeautifulSoup, Tag

from app.core.diff import compare_site_snapshot


PORTAL_ORIGIN = "https://www.prevfogo.sesp.pr.gov.br"
START_URL = f"{PORTAL_ORIGIN}/vcbinternet/acompanharProcesso.do?action=iniciarProcesso&resetar=true"
PROCESS_ENDPOINT = f"{PORTAL_ORIGIN}/vcbinternet/acompanharProcesso.do"
USER_AGENT = "Mozilla/5.0 (compatible; PrevFogoMonitor/0.2; +https://www.bombeiros.pr.gov.br/)"
CAPTCHA_REJECTED_RE = re.compile(r"c[oó]digo digitado n[aã]o confere|captcha.{0,30}(inv[aá]lido|incorreto|n[aã]o confere)", re.I)
PRINT_ACTION_RE = re.compile(r"\b(imprimir[A-Za-z0-9_]*)\s*\(\s*['\"]?(\d+)['\"]?\s*\)", re.I)
WINDOW_OPEN_RE = re.compile(r"window\.open\s*\(\s*['\"]([^'\"]+)['\"]", re.I)


def _digits(value: Any) -> str:
    return re.sub(r"\D", "", str(value or ""))


def _format_process(value: Any) -> str:
    digits = _digits(value)
    if len(digits) == 18:
        return f"{digits[0]}.{digits[1]}.{digits[2:4]}.{digits[4:6]}.{digits[6:16]}-{digits[16:]}"
    return str(value).strip()


def _format_document(value: Any) -> str:
    digits = _digits(value)
    if len(digits) == 14:
        return f"{digits[:2]}.{digits[2:5]}.{digits[5:8]}/{digits[8:12]}-{digits[12:]}"
    if len(digits) == 11:
        return f"{digits[:3]}.{digits[3:6]}.{digits[6:9]}-{digits[9:]}"
    return str(value).strip()


def _clean(value: Any) -> str:
    return " ".join(str(value or "").split())


def _normalized(value: Any) -> str:
    import unicodedata

    text = _clean(value)
    return "".join(character for character in unicodedata.normalize("NFD", text) if unicodedata.category(character) != "Mn").lower()


def _request(opener: Any, url: str, data: bytes | None = None, referer: str | None = None) -> tuple[str, bytes, str]:
    headers = {"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml,application/pdf,*/*;q=0.8"}
    if referer:
        headers["Referer"] = referer
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
    request = Request(url, data=data, headers=headers)
    try:
        with opener.open(request, timeout=35) as response:
            return response.geturl(), response.read(), response.headers.get("Content-Type", "")
    except (HTTPError, URLError, TimeoutError, OSError):
        raise RuntimeError("Falha de comunicação com o portal PrevFogo.") from None


def _form_pairs(form: Tag, submitter: Tag | None = None) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    for field in form.find_all(["input", "select", "textarea"]):
        name = field.get("name")
        if not name:
            continue
        kind = str(field.get("type", "text")).lower()
        if kind in {"submit", "button", "reset", "image", "file"}:
            continue
        if kind in {"checkbox", "radio"} and not field.has_attr("checked"):
            continue
        if field.name == "select":
            selected = field.find("option", selected=True) or field.find("option")
            value = selected.get("value", selected.get_text(" ", strip=True)) if selected else ""
        else:
            value = field.get("value", field.get_text() if field.name == "textarea" else "")
        pairs.append((str(name), str(value)))
    if submitter is not None and submitter.get("name"):
        pairs.append((str(submitter["name"]), str(submitter.get("value") or submitter.get_text(" ", strip=True))))
    return pairs


def _post_form(opener: Any, form: Tag, page_url: str, pairs: list[tuple[str, str]]) -> tuple[str, bytes, str]:
    action = urljoin(page_url, str(form.get("action") or page_url))
    method = str(form.get("method", "get")).lower()
    payload = urlencode(pairs, doseq=True).encode("utf-8")
    if method == "get":
        separator = "&" if "?" in action else "?"
        return _request(opener, f"{action}{separator}{payload.decode('ascii')}", referer=page_url)
    return _request(opener, action, data=payload, referer=page_url)


def _captcha_fields(soup: BeautifulSoup) -> tuple[Tag, str]:
    form = soup.find("form", attrs={"name": "acompanharProcessoForm"})
    image = soup.find(id="ImgCaptcha")
    if not isinstance(form, Tag) or not isinstance(image, Tag) or not image.get("src"):
        raise RuntimeError("O portal não apresentou o formulário esperado para consulta.")
    return form, urljoin(PORTAL_ORIGIN, str(image["src"]))


def _solve_captcha(image: bytes, attempt: int) -> str:
    try:
        import ddddocr

        ocr = ddddocr.DdddOcr(show_ad=False, beta=attempt % 2 == 0)
        answer = str(ocr.classification(image)).strip()
    except Exception:
        return ""
    answer = re.sub(r"[^a-z0-9]", "", answer, flags=re.I)
    return answer if re.fullmatch(r"[a-z0-9]{3,12}", answer, re.I) else ""


def _direct_rows(table: Tag) -> list[Tag]:
    return [row for row in table.find_all("tr") if row.find_parent("table") is table]


def _row_cells(row: Tag) -> list[Tag]:
    return row.find_all(["th", "td"], recursive=False)


def _parse_section(soup: BeautifulSoup, required_headers: list[str], link_header_parts: list[str]) -> dict[str, Any]:
    for table in soup.find_all("table"):
        rows = _direct_rows(table)
        header_index = -1
        for index, row in enumerate(rows):
            labels = [_normalized(cell.get_text(" ", strip=True)) for cell in _row_cells(row)]
            if all(any(required in label for label in labels) for required in required_headers):
                header_index = index
                break
        if header_index < 0:
            continue

        header_cells = _row_cells(rows[header_index])
        headers = [_clean(cell.get_text(" ", strip=True)) or f"Coluna {index + 1}" for index, cell in enumerate(header_cells)]
        parsed_rows: list[dict[str, Any]] = []
        for row in rows[header_index + 1:]:
            cells = _row_cells(row)
            row_text = _normalized(row.get_text(" ", strip=True))
            if len(cells) < 2 or row_text.startswith("pagina "):
                continue
            fields = {headers[index] if index < len(headers) else f"Coluna {index + 1}": _clean(cell.get_text(" ", strip=True)) for index, cell in enumerate(cells)}
            if not any(fields.values()):
                continue

            downloads: list[dict[str, str]] = []
            for index, cell in enumerate(cells):
                header = _normalized(headers[index]) if index < len(headers) else ""
                if not any(part in header for part in link_header_parts):
                    continue
                for control in cell.select("a[href], a[onclick], button[onclick], input[onclick]"):
                    onclick = str(control.get("onclick") or "")
                    match = PRINT_ACTION_RE.search(onclick)
                    downloads.append({
                        "href": str(control.get("href") or ""),
                        "onclick": onclick,
                        "actionName": match.group(1) if match else "",
                        "actionArgument": match.group(2) if match else "",
                        "tagName": control.name or "",
                        "label": _clean(control.get_text(" ", strip=True) or control.get("title") or (control.find("img").get("alt") if control.find("img") else "") or headers[index]),
                    })
            parsed_rows.append({"fields": fields, "documentCount": len(downloads), "downloads": downloads})
        return {"headers": headers, "rows": parsed_rows}
    return {"headers": [], "rows": []}


def _read_summary(soup: BeautifulSoup) -> dict[str, str]:
    summary: dict[str, str] = {}
    allowed = {"tipo plano", "finalidade", "situacao atual", "local entrega", "data da solicitacao"}
    for table in soup.find_all("table"):
        for row in _direct_rows(table):
            cells = _row_cells(row)
            if len(cells) < 2:
                continue
            label = _clean(cells[0].get_text(" ", strip=True)).rstrip(":")
            if _normalized(label) in allowed:
                summary[label] = _clean(" ".join(cell.get_text(" ", strip=True) for cell in cells[1:]))
    return summary


def _section_documents(case_id: str, sections: list[tuple[str, list[dict[str, Any]]]]) -> list[dict[str, Any]]:
    documents: list[dict[str, Any]] = []
    for section, rows in sections:
        for row in rows:
            for item in row.get("downloads", []):
                identity = json.dumps([case_id, section, row.get("fields", {}), item.get("label", "")], ensure_ascii=False, separators=(",", ":"))
                document_id = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:16]
                documents.append({
                    "id": document_id,
                    "section": section,
                    "recordDate": value_for(row, "data registro") or value_for(row, "data emissao"),
                    "recordType": value_for(row, "tipo") or value_for(row, "tipo grpr"),
                    "label": item.get("label") or "Documento emitido",
                    "href": item.get("href", ""),
                    "onclick": item.get("onclick", ""),
                    "actionName": item.get("actionName", ""),
                    "actionArgument": item.get("actionArgument", ""),
                    "tagName": item.get("tagName", ""),
                })
    return documents


def _safe_slug(value: Any) -> str:
    import unicodedata

    text = unicodedata.normalize("NFKD", _clean(value)).encode("ascii", "ignore").decode("ascii").lower()
    text = re.sub(r"[^a-z0-9]+", "-", text).strip("-")
    return text[:60] or "documento"


def _download_pdf(opener: Any, page_url: str, candidate: dict[str, Any]) -> bytes | None:
    action = candidate.get("actionName", "")
    argument = candidate.get("actionArgument", "")
    if re.fullmatch(r"imprimir[A-Za-z0-9_]*", action, re.I) and re.fullmatch(r"\d+", argument):
        trigger_url = f"{PROCESS_ENDPOINT}?{urlencode({'action': action, 'codLancamento': argument})}"
    else:
        href = str(candidate.get("href") or "")
        if not href or href.lstrip().startswith(("#", "javascript:")):
            return None
        trigger_url = urljoin(page_url, href)
        if urlparse(trigger_url).netloc != urlparse(PORTAL_ORIGIN).netloc:
            return None

    _, body, content_type = _request(opener, trigger_url, referer=page_url)
    if body.startswith(b"%PDF-"):
        return body
    if "pdf" in content_type.lower():
        return body

    script = body.decode("utf-8", errors="ignore")
    match = WINDOW_OPEN_RE.search(script)
    if not match:
        return None
    download_url = urljoin(trigger_url, match.group(1))
    if urlparse(download_url).netloc != urlparse(PORTAL_ORIGIN).netloc:
        return None
    _, pdf, _ = _request(opener, download_url, referer=trigger_url)
    return pdf if pdf.startswith(b"%PDF-") else None


def _is_expected_case(soup: BeautifulSoup, process_number: str, document_number: str) -> bool:
    text_digits = _digits(soup.get_text(" ", strip=True))
    return _digits(process_number) in text_digits and _digits(document_number) in text_digits


async def check_prevfogo_once(case: dict[str, Any], previous: dict[str, Any] | None, attempt: int, storage: Any) -> dict[str, Any]:
    process_input = str(case.get("processNumber", "")).strip()
    document_input = str(case.get("cnpj", case.get("cpf", ""))).strip()
    if not _digits(process_input) or not _digits(document_input):
        raise RuntimeError(f"O caso {case['id']} precisa de processNumber e cnpj/cpf.")

    jar = CookieJar()
    opener = build_opener(HTTPCookieProcessor(jar))
    start_url, start_html, _ = _request(opener, START_URL)
    soup = BeautifulSoup(start_html, "html.parser")
    form, image_url = _captcha_fields(soup)
    _, image_bytes, _ = _request(opener, image_url, referer=start_url)
    answer = _solve_captcha(image_bytes, attempt)
    if not answer:
        return {"status": "captcha_rejected", "attempt": attempt}

    captcha_submitter = next((
        control for control in form.select("input[type=submit], button[type=submit], button:not([type])")
        if "continuar" in _normalized(control.get("value") or control.get_text(" ", strip=True))
    ), None)
    pairs = _form_pairs(form, captcha_submitter)
    values = {
        "edicao.numeroProcesso": _format_process(process_input),
        "edicao.documento": _format_document(document_input),
        "kaptcha": answer,
    }
    for name, value in values.items():
        indexes = [index for index, (field_name, _) in enumerate(pairs) if field_name == name]
        if indexes:
            pairs[indexes[0]] = (name, value)
        else:
            pairs.append((name, value))
    page_url, response_html, _ = _post_form(opener, form, start_url, pairs)
    soup = BeautifulSoup(response_html, "html.parser")
    response_text = soup.get_text(" ", strip=True)

    has_history = bool(re.search(r"Hist[oó]rico de Lan[cç]amentos", response_text, re.I))
    if CAPTCHA_REJECTED_RE.search(response_text) or (soup.find("input", attrs={"name": "kaptcha"}) and not has_history):
        return {"status": "captcha_rejected", "attempt": attempt}

    if not has_history:
        if not re.search(r"Informa[cç][oõ]es do Estabelecimento", response_text, re.I) or not _is_expected_case(soup, process_input, document_input):
            raise RuntimeError("O portal não confirmou o estabelecimento informado; consulta interrompida.")
        continue_form = None
        submitter = None
        for candidate_form in soup.find_all("form"):
            for control in candidate_form.select("input[type=submit], button[type=submit], button:not([type])"):
                label = _normalized(control.get("value") or control.get_text(" ", strip=True))
                if "continuar" in label:
                    continue_form = candidate_form
                    submitter = control
                    break
            if continue_form:
                break
        if not isinstance(continue_form, Tag):
            raise RuntimeError("O portal não apresentou o botão para abrir o histórico.")
        page_url, response_html, _ = _post_form(opener, continue_form, page_url, _form_pairs(continue_form, submitter))
        soup = BeautifulSoup(response_html, "html.parser")
        response_text = soup.get_text(" ", strip=True)

    history = _parse_section(soup, ["data registro", "tipo", "situacao"], ["documento emitido"])
    guides = _parse_section(soup, ["data emissao", "numero documento", "situacao"], ["imprimir"])
    if not history["rows"]:
        raise RuntimeError("Não encontrei a tabela Histórico de Lançamentos no PrevFogo.")

    checked_at = datetime.now(timezone.utc).isoformat()
    current = {
        "summary": _read_summary(soup),
        "history": [{"fields": row["fields"], "documentCount": row["documentCount"]} for row in history["rows"]],
        "guides": [{"fields": row["fields"], "documentCount": row["documentCount"]} for row in guides["rows"]],
        "checkedAt": checked_at,
    }
    events = compare_site_snapshot(previous, current, case)
    candidates = _section_documents(case["id"], [("history", history["rows"]), ("guide", guides["rows"])])
    known = {item.get("id"): item for item in (previous or {}).get("documents", [])}
    documents: list[dict[str, Any]] = []
    downloads: list[dict[str, Any]] = []

    for candidate in candidates:
        prior = known.get(candidate["id"], {})
        document = {key: candidate[key] for key in ("id", "section", "recordDate", "recordType", "label")}
        if prior.get("status") == "downloaded" and prior.get("blobPath"):
            document.update({"status": "downloaded", "filename": prior.get("filename"), "blobPath": prior["blobPath"]})
            documents.append(document)
            continue

        try:
            content = _download_pdf(opener, page_url, candidate)
            if not content or not content.startswith(b"%PDF-"):
                document["status"] = "download_failed"
                downloads.append({"id": candidate["id"], "status": "download_failed"})
            else:
                filename = f"{_safe_slug(candidate['recordDate'])}-{_safe_slug(candidate['recordType'] or candidate['label'])}-{candidate['id']}.pdf"
                blob_path = await storage.save_pdf(case["id"], candidate["id"], content)
                document.update({"status": "downloaded", "filename": filename, "blobPath": blob_path})
                downloads.append({"id": candidate["id"], "status": "downloaded", "filename": filename})
        except Exception:
            document["status"] = "download_failed"
            downloads.append({"id": candidate["id"], "status": "download_failed"})
        documents.append(document)

    snapshot = {
        "schemaVersion": 1,
        "caseId": case["id"],
        "connector": case["connector"],
        "label": case.get("label") or case["connector"],
        "checkedAt": checked_at,
        "summary": current["summary"],
        "history": current["history"],
        "guides": current["guides"],
        "documents": documents,
    }
    await storage.save_snapshot(case["id"], snapshot)
    await storage.append_events(case["id"], events)
    return {
        "status": "ok",
        "caseId": case["id"],
        "checkedAt": checked_at,
        "eventCount": len(events),
        "downloadCount": sum(item.get("status") == "downloaded" for item in downloads),
        "failureCount": sum(item.get("status") == "download_failed" for item in downloads),
        "baseline": previous is None,
    }
