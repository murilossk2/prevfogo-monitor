import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const START_URL = "https://agilizaobras.maringa.pr.gov.br/consulta";
const PORTAL_ORIGIN = new URL(START_URL).origin;
const PYPASSER_SOLVER = new URL("./pypasser_solver.py", import.meta.url);

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalize(value) {
  return clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function digits(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

function valueFor(fields, labelPart) {
  const wanted = normalize(labelPart);
  const entry = Object.entries(fields ?? {}).find(([label]) => normalize(label).includes(wanted));
  return entry ? clean(entry[1]) : "";
}

function safeName(value) {
  return normalize(value).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "documento";
}

async function readResult(page) {
  return page.evaluate(() => {
    const cleanText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
    const normalizeText = (value) => cleanText(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const directRows = (table) => Array.from(table.querySelectorAll("tr"))
      .filter((row) => row.closest("table") === table);
    const tables = Array.from(document.querySelectorAll("table"));
    let history = null;

    for (const table of tables) {
      const rows = directRows(table);
      const headerIndex = rows.findIndex((row) => {
        const labels = Array.from(row.querySelectorAll(":scope > th, :scope > td")).map((cell) => normalizeText(cell.innerText));
        return ["situacao", "tramitado em", "status", "recebido em"]
          .every((part) => labels.some((label) => label.includes(part)));
      });
      if (headerIndex < 0) continue;

      const headers = Array.from(rows[headerIndex].querySelectorAll(":scope > th, :scope > td"))
        .map((cell, index) => cleanText(cell.innerText) || `Coluna ${index + 1}`);
      const dataRows = rows.slice(headerIndex + 1).flatMap((row) => {
        const cells = Array.from(row.querySelectorAll(":scope > th, :scope > td"));
        if (cells.length < 2) return [];
        const fields = Object.fromEntries(cells.map((cell, index) => [headers[index] ?? `Coluna ${index + 1}`, cleanText(cell.innerText)]));
        if (Object.values(fields).every((value) => !value)) return [];
        const links = Array.from(row.querySelectorAll("a[href]"))
          .map((anchor) => ({ href: anchor.href, label: cleanText(anchor.innerText || anchor.title || anchor.querySelector("img")?.alt || "Documento") }))
          .filter((item) => item.href);
        return [{ fields, links }];
      });
      history = { headers, rows: dataRows };
      break;
    }

    const summary = {};
    for (const table of tables) {
      for (const row of directRows(table)) {
        const cells = Array.from(row.querySelectorAll(":scope > th, :scope > td"));
        if (cells.length < 2) continue;
        const label = cleanText(cells[0].innerText).replace(/:$/, "");
        const key = normalizeText(label);
        if (/^(situacao|status|protocolo|numero do processo|data(?: de| da)?\b)/.test(key) && !/(cpf|cnpj|email|celular|requerente)/.test(key)) {
          summary[label] = cleanText(cells.slice(1).map((cell) => cell.innerText).join(" "));
        }
      }
    }

    return { summary, history, bodyText: cleanText(document.body?.innerText ?? "") };
  });
}

function rowKey(row) {
  const fields = row.fields ?? {};
  const tramitation = valueFor(fields, "tramitado em");
  const received = valueFor(fields, "recebido em");
  const stableDate = tramitation || received;
  return stableDate ? normalize(stableDate) : JSON.stringify(fields);
}

function makeEvent(caseConfig, type, row, details = {}) {
  const fields = row?.fields ?? {};
  const tramitation = valueFor(fields, "tramitado em");
  const received = valueFor(fields, "recebido em");
  const status = valueFor(fields, "status");
  const situation = valueFor(fields, "situacao");
  const identity = row ? rowKey(row) : "process-status";
  const summaries = {
    history_added: `Nova tramitação${status ? `: ${status}` : ""}${tramitation ? ` — tramitada em ${tramitation}` : ""}`,
    history_status_changed: `Status da tramitação alterado${status ? ` para ${status}` : ""}${tramitation ? ` — ${tramitation}` : ""}`,
    history_updated: `Tramitação atualizada${status ? `: ${status}` : ""}`,
    process_status_changed: `Situação do processo alterada: ${details.from ?? ""} → ${details.to ?? ""}`,
    document_added: `Novo documento${status ? ` em ${status}` : ""}${tramitation ? ` — ${tramitation}` : ""}`,
  };
  return {
    id: hash([caseConfig.id, type, identity, details.from ?? "", details.to ?? "", fields]),
    caseId: caseConfig.id,
    connector: "agilizaobras",
    label: caseConfig.label ?? "Agiliza Obras — Maringá",
    type,
    occurredAt: received || tramitation || "",
    summary: summaries[type] ?? type,
    fields,
    ...(situation ? { situation } : {}),
    ...details,
  };
}

function compareHistory(caseConfig, previous, current) {
  if (!previous) return [];
  const oldRows = new Map((previous.history ?? []).map((row) => [rowKey(row), row]));
  const events = [];

  for (const row of current.history ?? []) {
    const key = rowKey(row);
    const old = oldRows.get(key);
    if (!old) {
      events.push(makeEvent(caseConfig, "history_added", row));
      continue;
    }
    const oldStatus = valueFor(old.fields, "status");
    const newStatus = valueFor(row.fields, "status");
    const oldSituation = valueFor(old.fields, "situacao");
    const newSituation = valueFor(row.fields, "situacao");
    if (normalize(oldStatus) !== normalize(newStatus) || normalize(oldSituation) !== normalize(newSituation)) {
      events.push(makeEvent(caseConfig, "history_status_changed", row, { from: oldStatus || oldSituation, to: newStatus || newSituation }));
    } else if (JSON.stringify(old.fields) !== JSON.stringify(row.fields)) {
      events.push(makeEvent(caseConfig, "history_updated", row));
    }
  }

  const oldSummary = previous.summary ?? {};
  const newSummary = current.summary ?? {};
  const oldStatus = Object.entries(oldSummary).find(([label]) => normalize(label).includes("situacao") || normalize(label) === "status");
  const newStatus = Object.entries(newSummary).find(([label]) => normalize(label).includes("situacao") || normalize(label) === "status");
  if (oldStatus && newStatus && normalize(oldStatus[1]) !== normalize(newStatus[1])) {
    events.push(makeEvent(caseConfig, "process_status_changed", null, { from: oldStatus[1], to: newStatus[1] }));
  }
  return events;
}

async function waitForManualRecaptcha(page) {
  const timeout = Number(process.env.AGILIZAOBRAS_MANUAL_TIMEOUT_MS || 10 * 60 * 1000);
  console.log("Resolva o reCAPTCHA manualmente na janela do portal. A consulta só será enviada após essa confirmação.");
  await page.waitForFunction(() => {
    const field = document.querySelector('textarea[name="g-recaptcha-response"]');
    return Boolean(field && field.value.trim());
  }, null, { timeout });
}

function isPyPasserEnabled() {
  return String(process.env.AGILIZAOBRAS_PYPASSER_ENABLED ?? "false").trim().toLowerCase() === "true";
}

function solveRecaptchaWithPyPasser() {
  return new Promise((resolve, reject) => {
    const python = process.env.PYTHON || "python";
    const child = spawn(python, [fileURLToPath(PYPASSER_SOLVER)], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    const timeoutMs = Number(process.env.AGILIZAOBRAS_PYPASSER_TIMEOUT_MS || 180000);
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(new Error(`Não consegui iniciar o PyPasser: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (timedOut) {
        reject(new Error(`O PyPasser excedeu o limite de ${timeoutMs} ms.`));
        return;
      }
      if (code !== 0) {
        reject(new Error(errors.trim() || `O PyPasser encerrou com código ${code}.`));
        return;
      }
      try {
        const result = JSON.parse(output.trim());
        const token = String(result.token ?? "").trim();
        if (!result.solved || !token) throw new Error("O PyPasser não confirmou o reCAPTCHA.");
        resolve(token);
      } catch (error) {
        reject(new Error(`Resposta inválida do PyPasser: ${error.message}`));
      }
    });
  });
}

async function downloadAvailableDocuments(page, caseConfig, rows, previous, downloadRoot) {
  const oldById = new Map((previous?.documents ?? []).map((document) => [document.id, document]));
  const documents = [];
  const downloads = [];
  const downloadDir = path.join(downloadRoot, safeName(caseConfig.id));
  await mkdir(downloadDir, { recursive: true });

  for (const row of rows) {
    for (const link of row.links ?? []) {
      let url;
      try { url = new URL(link.href, START_URL); } catch { continue; }
      if (url.origin !== PORTAL_ORIGIN) continue;
      const id = hash([caseConfig.id, rowKey(row), link.label, url.pathname, url.search]);
      const prior = oldById.get(id);
      if (prior?.status === "downloaded" && prior.filePath) {
        documents.push(prior);
        continue;
      }
      const entry = {
        id,
        section: "history",
        recordDate: valueFor(row.fields, "tramitado em") || valueFor(row.fields, "recebido em"),
        label: link.label || "Documento assinado",
        status: "available",
      };
      try {
        const response = await page.request.get(url.toString(), { timeout: 30000 });
        if (!response.ok()) throw new Error(`HTTP ${response.status()}`);
        const body = await response.body();
        const contentType = response.headers()["content-type"] ?? "";
        if (body.subarray(0, 5).toString("ascii") !== "%PDF-" && !/application\/pdf/i.test(contentType)) {
          documents.push(entry);
          continue;
        }
        const filename = `${safeName(entry.recordDate)}-${safeName(entry.label)}-${id}.pdf`;
        const absolutePath = path.join(downloadDir, filename);
        await writeFile(absolutePath, body);
        const relativePath = path.relative(path.dirname(path.dirname(downloadDir)), absolutePath);
        const saved = { ...entry, status: "downloaded", filename, filePath: relativePath };
        documents.push(saved);
        downloads.push({ id, label: entry.label, status: "downloaded", path: relativePath });
      } catch {
        const failed = { ...entry, status: "download_failed" };
        documents.push(failed);
        downloads.push({ id, label: entry.label, status: "download_failed" });
      }
    }
  }

  const newIds = new Set(documents.map((item) => item.id));
  for (const document of previous?.documents ?? []) {
    if (!newIds.has(document.id)) documents.push(document);
  }
  return { documents, downloads };
}

export async function checkAgilizaObras({ caseConfig, previousSnapshot, projectDir, downloadRoot }) {
  const processNumber = clean(caseConfig.processNumber);
  const cpfCnpj = clean(caseConfig.cpfCnpj ?? caseConfig.cpf ?? caseConfig.cnpj);
  if (!/^\d{1,8}\/\d{4}$/.test(processNumber) || !/^(?:\d{11}|\d{14})$/.test(digits(cpfCnpj))) {
    throw new Error(`O caso ${caseConfig.id} precisa de processo no formato número/ano e CPF/CNPJ válido.`);
  }

  const pypasserEnabled = isPyPasserEnabled();
  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(START_URL, { waitUntil: "domcontentloaded" });
    await page.locator("#protocolo").fill(processNumber);
    await page.locator("#cpf").fill(digits(cpfCnpj));
    if (pypasserEnabled) {
      console.log("PyPasser está habilitado para o reCAPTCHA do Agiliza Obras.");
      const token = await solveRecaptchaWithPyPasser();
      await page.locator('textarea[name="g-recaptcha-response"]').evaluate((field, value) => {
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new Event("change", { bubbles: true }));
      }, token);
    } else {
      await waitForManualRecaptcha(page);
    }
    if (digits(await page.locator("#protocolo").inputValue()) !== digits(processNumber) ||
        digits(await page.locator("#cpf").inputValue()) !== digits(cpfCnpj)) {
      throw new Error("Os campos do protocolo mudaram antes do envio; consulta interrompida.");
    }
    await page.locator("#btnSearch").click();

    await page.waitForFunction(() => {
      const text = document.body?.innerText ?? "";
      const labels = Array.from(document.querySelectorAll("table tr"))
        .flatMap((row) => Array.from(row.querySelectorAll(":scope > th, :scope > td")))
        .map((cell) => cell.innerText.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim());
      const hasHistory = ["situacao", "tramitado em", "status", "recebido em"]
        .every((part) => labels.some((label) => label.includes(part)));
      const normalized = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      const explicitError = /captcha.{0,80}(invalido|incorreto|obrigatorio|nao confere|nao validado)|nao foi possivel validar|protocolo.{0,60}(nao encontrado|nao localizado)|nenhum processo encontrado/.test(normalized);
      return hasHistory || explicitError;
    }, null, { timeout: 45000 });

    const parsed = await readResult(page);
    const normalizedBody = normalize(parsed.bodyText);
    if (/captcha.{0,80}(invalido|incorreto|obrigatorio|nao confere|nao validado)|nao foi possivel validar/.test(normalizedBody) && !parsed.history?.rows?.length) {
      throw new Error("O portal não confirmou o reCAPTCHA; a consulta não foi registrada e precisa de nova validação manual.");
    }
    if (!parsed.history?.rows?.length) {
      throw new Error("O portal não apresentou a tabela de Histórico de Tramitação.");
    }
    if (!digits(parsed.bodyText).includes(digits(processNumber))) {
      throw new Error("O portal não confirmou que o resultado corresponde ao protocolo informado.");
    }

    const checkedAt = new Date().toISOString();
    const history = parsed.history.rows.map((row) => ({ fields: row.fields, documentCount: row.links.length }));
    const summary = { ...parsed.summary };
    if (history[0]) {
      const latestSituation = valueFor(history[0].fields, "situacao");
      const latestStatus = valueFor(history[0].fields, "status");
      const latestDate = valueFor(history[0].fields, "tramitado em");
      if (latestSituation) summary["Situação atual"] = latestSituation;
      if (latestStatus) summary["Último status"] = latestStatus;
      if (latestDate) summary["Última tramitação em"] = latestDate;
    }
    const current = { summary, history, guides: [], checkedAt };
    const events = compareHistory(caseConfig, previousSnapshot, current);
    const { documents, downloads } = await downloadAvailableDocuments(
      page,
      caseConfig,
      parsed.history.rows,
      previousSnapshot,
      downloadRoot,
    );
    const knownDocumentIds = new Set((previousSnapshot?.documents ?? []).map((item) => item.id));
    for (const document of documents) {
      if (!knownDocumentIds.has(document.id)) {
        const sourceRow = parsed.history.rows.find((row) => row.links.some((link) => hash([caseConfig.id, rowKey(row), link.label, new URL(link.href, START_URL).pathname, new URL(link.href, START_URL).search]) === document.id));
        events.push(makeEvent(caseConfig, "document_added", sourceRow));
      }
    }

    const snapshot = {
      schemaVersion: 1,
      caseId: caseConfig.id,
      connector: "agilizaobras",
      label: caseConfig.label ?? "Agiliza Obras — Maringá",
      checkedAt,
      summary,
      history,
      guides: [],
      documents,
    };
    return { snapshot, events, downloads, baseline: !previousSnapshot };
  } finally {
    await browser.close();
  }
}
