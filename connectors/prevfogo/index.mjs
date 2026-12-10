import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { compareSiteSnapshot, normalize, snapshotRows, valueFor } from "../../core/diff.mjs";

const START_URL =
  "https://www.prevfogo.sesp.pr.gov.br/vcbinternet/acompanharProcesso.do?action=iniciarProcesso&resetar=true";
const WAIT_TIMEOUT_MS = 10 * 60 * 1000;
const CAPTCHA_SOLVER = fileURLToPath(new URL("./captcha_solver.py", import.meta.url));

function digits(value) {
  return String(value ?? "").replace(/\D/g, "");
}

async function waitForStage(page, timeout = WAIT_TIMEOUT_MS) {
  await page.waitForFunction(
    () => {
      const text = document.body?.innerText ?? "";
      const formStillOpen = Boolean(document.querySelector('input[name="kaptcha"]'));
      return /Hist[oó]rico de Lan[cç]amentos/i.test(text) ||
        (!formStillOpen && /Informa[cç][oõ]es do Estabelecimento/i.test(text));
    },
    null,
    { timeout },
  );
}

async function waitForSubmissionResult(page, timeout = 30000) {
  await page.waitForFunction(
    () => {
      const text = document.body?.innerText ?? "";
      const formStillOpen = Boolean(document.querySelector('input[name="kaptcha"]'));
      const accepted = /Hist[oó]rico de Lan[cç]amentos/i.test(text) ||
        (!formStillOpen && /Informa[cç][oõ]es do Estabelecimento/i.test(text));
      const captchaRejected = /c[oó]digo digitado n[aã]o confere|captcha.{0,30}(inv[aá]lido|incorreto|n[aã]o confere)/i.test(text);
      const formRejected = /esse campo [eé] obrigat[oó]rio|preencha este campo/i.test(text);
      return accepted || captchaRejected || formRejected;
    },
    null,
    { timeout },
  );

  const text = await page.locator("body").innerText();
  if (/c[oó]digo digitado n[aã]o confere|captcha.{0,30}(inv[aá]lido|incorreto|n[aã]o confere)/i.test(text)) {
    return "captcha_rejected";
  }
  if (/esse campo [eé] obrigat[oó]rio|preencha este campo/i.test(text)) {
    return "form_rejected";
  }
  return "accepted";
}

async function fillMaskedInput(locator, value, label) {
  const expected = digits(value);
  await locator.fill("");
  await locator.pressSequentially(expected, { delay: 50 });
  const actual = digits(await locator.inputValue());
  if (actual !== expected) {
    throw new Error(`O campo ${label} reteve ${actual.length} de ${expected.length} dígitos; interrompi antes de enviar.`);
  }
}

async function assertFormValues(page, processInput, cnpjInput) {
  const processValue = digits(await page.locator('input[name="edicao.numeroProcesso"]').inputValue());
  const cnpjValue = digits(await page.locator('input[name="edicao.documento"]').inputValue());
  const captchaValue = (await page.locator('input[name="kaptcha"]').inputValue()).trim();
  if (processValue !== digits(processInput) || cnpjValue !== digits(cnpjInput) || !captchaValue) {
    throw new Error("Um campo obrigatório foi alterado antes do envio; interrompi sem transmitir dados incompletos.");
  }
  const emptyRequired = await page.locator('form[name="acompanharProcessoForm"]').evaluate((form) =>
    Array.from(form.querySelectorAll('input[class*="required"], select[class*="required"], textarea[class*="required"]'))
      .filter((field) => !String(field.value ?? "").trim())
      .map((field) => field.name || field.id || "campo sem nome"),
  );
  if (emptyRequired.length) {
    throw new Error(`O formulário contém campos obrigatórios vazios (${emptyRequired.join(", ")}); interrompi antes do envio.`);
  }
}

function solveCaptchaLocally(imageBytes, betaModel = false) {
  return new Promise((resolve, reject) => {
    const python = process.env.PYTHON || "python";
    const child = spawn(python, [CAPTCHA_SOLVER, betaModel ? "--beta" : "--default"], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("error", (error) => reject(new Error(`Não consegui iniciar o Python: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(errors.trim() || `O OCR local encerrou com código ${code}.`));
        return;
      }
      try {
        const result = JSON.parse(output.trim());
        const text = String(result.text ?? "").replace(/[^a-z0-9]/gi, "");
        resolve(/^[a-z0-9]{3,12}$/i.test(text) ? text : "");
      } catch (error) {
        reject(new Error(`Resposta inválida do OCR local: ${error.message}`));
      }
    });
    child.stdin.end(imageBytes);
  });
}

async function waitBeforeRetry(attempt) {
  const delayMs = Math.min(30000, 1000 * (2 ** Math.max(0, attempt - 1)));
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function reloadCaptcha(page) {
  const image = page.locator("#ImgCaptcha");
  const before = await image.getAttribute("src");
  const reload = page.locator('input[type="button"][value*="Recarregar" i]').first();
  if (await reload.count()) await reload.click();
  else await image.click();
  await page.waitForFunction(
    (oldSrc) => {
      const current = document.querySelector("#ImgCaptcha");
      return current && current.complete && current.naturalWidth > 0 && current.getAttribute("src") !== oldSrc;
    },
    before,
    { timeout: 10000 },
  );
}

async function submitWithLocalOcr(page, processInput, cnpjInput) {
  for (let attempt = 1; ; attempt += 1) {
    await fillMaskedInput(page.locator('input[name="edicao.numeroProcesso"]'), processInput, "processo");
    await fillMaskedInput(page.locator('input[name="edicao.documento"]'), cnpjInput, "CNPJ/CPF");
    const image = await page.locator("#ImgCaptcha").screenshot();
    const answer = await solveCaptchaLocally(image, attempt % 2 === 0);
    if (!answer) {
      console.log(`O OCR não produziu um código legível na tentativa ${attempt}; recarregando o CAPTCHA e continuando.`);
      await reloadCaptcha(page);
      await waitBeforeRetry(attempt);
      continue;
    }

    await page.locator('input[name="kaptcha"]').fill(answer);
    await assertFormValues(page, processInput, cnpjInput);
    await page.locator('form[name="acompanharProcessoForm"] input[type="submit"]').click();

    if (page.isClosed()) throw new Error("A janela do portal foi fechada antes da confirmação da consulta.");
    const result = await waitForSubmissionResult(page, 30000);
    if (result === "accepted") return;
    if (result === "form_rejected") {
      const text = await page.locator("body").innerText();
      const message = text.split(/\r?\n/).map((line) => line.trim())
        .filter((line) => /c[oó]digo|captcha|obrigat[oó]rio/i.test(line))
        .slice(0, 4)
        .join(" | ");
      throw new Error(`O portal sinalizou um campo obrigatório; parei sem repetir o envio.${message ? ` Mensagem: ${message}` : ""}`);
    }
    console.log(`O portal rejeitou o CAPTCHA na tentativa ${attempt}; recarregando e tentando de novo.`);
    await reloadCaptcha(page);
    await waitBeforeRetry(attempt);
  }
}

async function clickContinue(page) {
  const button = page
    .locator('input[type="submit"][value*="Continuar" i], input[type="button"][value*="Continuar" i], button:has-text("Continuar"), a:has-text("Continuar")')
    .first();
  await button.waitFor({ state: "visible", timeout: 15000 });
  await button.click();
}

async function readPortal(page) {
  return page.evaluate(() => {
    const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
    const normalize = (value) => clean(value).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    const directRows = (table) => Array.from(table.querySelectorAll("tr"))
      .filter((row) => row.closest("table") === table);

    function parseSection(requiredHeaders, linkHeaderMatchers) {
      const tables = Array.from(document.querySelectorAll("table"));
      for (const table of tables) {
        const rows = directRows(table);
        const headerIndex = rows.findIndex((row) => {
          const labels = Array.from(row.querySelectorAll(":scope > th, :scope > td"))
            .map((cell) => normalize(cell.innerText));
          return requiredHeaders.every((header) => labels.some((label) => label.includes(header)));
        });
        if (headerIndex < 0) continue;

        const headerCells = Array.from(rows[headerIndex].querySelectorAll(":scope > th, :scope > td"));
        const headers = headerCells.map((cell, index) => clean(cell.innerText) || `Coluna ${index + 1}`);
        const dataRows = rows.slice(headerIndex + 1).flatMap((row) => {
          const cells = Array.from(row.querySelectorAll(":scope > th, :scope > td"));
          if (cells.length < 2 || normalize(row.innerText).startsWith("pagina ")) return [];
          const fields = Object.fromEntries(cells.map((cell, index) => [headers[index] ?? `Coluna ${index + 1}`, clean(cell.innerText)]));
          if (Object.values(fields).every((value) => !value)) return [];

          const downloads = [];
          cells.forEach((cell, index) => {
            const label = normalize(headers[index]);
            if (!linkHeaderMatchers.some((matcher) => label.includes(matcher))) return;
            for (const anchor of cell.querySelectorAll("a[href], a[onclick], button[onclick], input[onclick]")) {
              const onclick = anchor.getAttribute("onclick") ?? "";
              const action = onclick.match(/\b(imprimir[A-Za-z0-9_]*)\s*\(\s*['"]?(\d+)['"]?\s*\)/i);
              downloads.push({
                href: anchor.getAttribute("href") ?? "",
                onclick,
                actionName: action?.[1] ?? "",
                actionArgument: action?.[2] ?? "",
                tagName: anchor.tagName.toLowerCase(),
                label: clean(anchor.innerText || anchor.title || anchor.querySelector("img")?.alt || headers[index]),
              });
            }
          });
          return [{ fields, documentCount: downloads.length, downloads }];
        });
        return { headers, rows: dataRows };
      }
      return { headers: [], rows: [] };
    }

    const history = parseSection(["data registro", "tipo", "situacao"], ["documento emitido"]);
    const guides = parseSection(["data emissao", "numero documento", "situacao"], ["imprimir"]);
    const summary = {};
    for (const table of document.querySelectorAll("table")) {
      for (const row of directRows(table)) {
        const cells = Array.from(row.querySelectorAll(":scope > th, :scope > td"));
        if (cells.length < 2) continue;
        const label = clean(cells[0].innerText).replace(/:$/, "");
        const key = normalize(label);
        if (/^(tipo plano|finalidade|situacao atual|local entrega|data da solicitacao)$/.test(key)) {
          summary[label] = clean(cells.slice(1).map((cell) => cell.innerText).join(" "));
        }
      }
    }
    return { summary, history, guides, bodyText: clean(document.body?.innerText ?? "") };
  });
}

function documentId(caseId, section, fields, label) {
  return createHash("sha256")
    .update(JSON.stringify([caseId, section, fields, label]))
    .digest("hex")
    .slice(0, 16);
}

function safeName(value) {
  return normalize(value).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "documento";
}

function extractAvailableDocuments(caseId, sections) {
  return sections.flatMap(({ name, rows }) => rows.flatMap((row) => (row.downloads ?? []).map((item) => ({
    id: documentId(caseId, name, row.fields, item.label),
    section: name,
    recordDate: valueFor(row, "data registro") || valueFor(row, "data emissao"),
    recordType: valueFor(row, "tipo") || valueFor(row, "tipo grpr"),
    label: item.label,
    href: item.href,
    onclick: item.onclick,
    actionName: item.actionName,
    actionArgument: item.actionArgument,
    tagName: item.tagName,
    fields: row.fields,
  }))));
}

async function downloadDocuments(page, candidates, existingDocuments, caseId, downloadDir) {
  await mkdir(downloadDir, { recursive: true });
  const knownDownloaded = new Set((existingDocuments ?? []).filter((item) => item.status === "downloaded").map((item) => item.id));
  const results = [];
  for (const candidate of candidates) {
    if (knownDownloaded.has(candidate.id)) continue;
    const filename = `${safeName(candidate.recordDate)}-${safeName(candidate.recordType || candidate.label)}-${candidate.id}.pdf`;
    const absolutePath = path.join(downloadDir, filename);
    const safePrintAction = /^imprimir[A-Za-z0-9_]*$/i.test(candidate.actionName ?? "") &&
      /^(a|button|input)$/.test(candidate.tagName ?? "") && /^\d+$/.test(candidate.actionArgument ?? "");
    if (safePrintAction) {
      try {
        const trigger = page.locator(`${candidate.tagName}[onclick^="${candidate.actionName}("][onclick*="${candidate.actionArgument}"]`).first();
        if (!(await trigger.count())) throw new Error("O botão de impressão deste documento não está mais disponível no portal.");
        const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
        await trigger.click({ timeout: 15000, noWaitAfter: true });
        const download = await downloadPromise;
        const failure = await download.failure();
        if (failure) throw new Error(failure);
        await download.saveAs(absolutePath);
        const header = (await readFile(absolutePath)).subarray(0, 5).toString("ascii");
        if (header !== "%PDF-") throw new Error("O arquivo emitido pelo portal não contém um cabeçalho PDF válido.");
        results.push({ ...candidate, href: undefined, onclick: undefined, actionName: undefined, actionArgument: undefined,
          status: "downloaded", filename, absolutePath });
      } catch (error) {
        results.push({ ...candidate, href: undefined, onclick: undefined, actionName: undefined, actionArgument: undefined,
          status: "download_failed", error: error.message });
      }
      continue;
    }
    if (!candidate.href || /^\s*(javascript:|#)/i.test(candidate.href)) {
      results.push({ ...candidate, href: undefined, status: "manual_required" });
      continue;
    }
    const url = new URL(candidate.href, page.url());
    if (url.origin !== "https://www.prevfogo.sesp.pr.gov.br") {
      results.push({ ...candidate, href: undefined, status: "external_link_ignored" });
      continue;
    }
    try {
      const response = await page.request.get(url.toString(), { timeout: 30000 });
      const contentType = response.headers()["content-type"] ?? "";
      if (!response.ok() || !/application\/pdf/i.test(contentType)) {
        results.push({ ...candidate, href: undefined, status: "download_not_confirmed", httpStatus: response.status(), contentType });
        continue;
      }
      await writeFile(absolutePath, await response.body());
      results.push({ ...candidate, href: undefined, status: "downloaded", filename, absolutePath });
    } catch (error) {
      results.push({ ...candidate, href: undefined, status: "download_failed", error: error.message });
    }
  }
  return results;
}

export async function checkPrevFogo({ caseConfig, previousSnapshot, projectDir, downloadRoot }) {
  const processInput = process.env.PREVFOGO_PROCESSO?.trim() || caseConfig.processNumber;
  const cnpjInput = process.env.PREVFOGO_CNPJ?.trim() || caseConfig.cnpj;
  if (!digits(processInput) || !digits(cnpjInput)) {
    throw new Error(`O caso ${caseConfig.id} precisa de processo e CNPJ/CPF em cases.local.json.`);
  }

  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    await page.goto(START_URL, { waitUntil: "load" });
    console.log(`\n${caseConfig.label ?? "PrevFogo"}: consultando com OCR local (ddddocr; repetição até aceitar o CAPTCHA).`);
    await submitWithLocalOcr(page, processInput, cnpjInput);

    let bodyText = await page.locator("body").innerText();
    const alreadyAtHistory = /Hist[oó]rico de Lan[cç]amentos/i.test(bodyText);
    if (!alreadyAtHistory) {
      const allDigits = digits(bodyText);
      if (!allDigits.includes(digits(processInput)) || !allDigits.includes(digits(cnpjInput))) {
        throw new Error("O portal mostrou dados diferentes dos informados; parei antes de avançar.");
      }
      console.log("Etapa do estabelecimento confirmada. Abrindo o histórico...");
      await clickContinue(page);
      await page.waitForFunction(
        () => /Hist[oó]rico de Lan[cç]amentos/i.test(document.body?.innerText ?? ""),
        null,
        { timeout: WAIT_TIMEOUT_MS },
      );
      bodyText = await page.locator("body").innerText();
    }

    const parsed = await readPortal(page);
    if (!parsed.history.rows.length) throw new Error("Não encontrei a tabela de Histórico de Lançamentos.");
    const checkedAt = new Date().toISOString();
    const currentForDiff = {
      summary: parsed.summary,
      history: parsed.history.rows,
      guides: parsed.guides.rows,
      checkedAt,
    };
    const diff = compareSiteSnapshot(previousSnapshot, currentForDiff, caseConfig);
    const sections = [
      { name: "history", rows: parsed.history.rows },
      { name: "guide", rows: parsed.guides.rows },
    ];
    const allDocuments = extractAvailableDocuments(caseConfig.id, sections);
    const knownDocuments = previousSnapshot?.documents ?? [];
    const downloadDir = path.join(downloadRoot, safeName(caseConfig.id));
    const downloadResults = await downloadDocuments(page, allDocuments, knownDocuments, caseConfig.id, downloadDir);
    const documentStatus = new Map(knownDocuments.map((item) => [item.id, item]));
    for (const item of downloadResults) documentStatus.set(item.id, item);
    const documents = allDocuments.map((item) => {
      const { href, fields, onclick, actionName, actionArgument, tagName, ...metadata } = item;
      const prior = documentStatus.get(item.id);
      const filePath = prior?.filePath ?? (prior?.absolutePath ? path.relative(projectDir, prior.absolutePath) : undefined);
      return { ...metadata, ...(prior ? { status: prior.status, filename: prior.filename, filePath } : { status: "available" }) };
    });

    const snapshot = {
      schemaVersion: 1,
      caseId: caseConfig.id,
      connector: caseConfig.connector,
      label: caseConfig.label ?? caseConfig.connector,
      checkedAt,
      summary: parsed.summary,
      history: snapshotRows(parsed.history),
      guides: snapshotRows(parsed.guides),
      documents,
    };
    return {
      snapshot,
      events: diff.events,
      downloads: downloadResults.map(({ id, section, recordDate, label, status, filename, absolutePath, httpStatus, contentType }) => ({
        id, section, recordDate, label, status, filename,
        path: absolutePath ? path.relative(projectDir, absolutePath) : undefined,
        httpStatus, contentType,
      })),
      baseline: !previousSnapshot,
    };
  } finally {
    await browser.close();
  }
}
