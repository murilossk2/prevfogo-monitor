import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAgilizaObras } from "./connectors/agilizaobras/index.mjs";
import { checkPrevFogo } from "./connectors/prevfogo/index.mjs";
import { readJson, snapshotPath, writeJson } from "./core/storage.mjs";

const PROJECT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(PROJECT_DIR, "data");
const DOWNLOAD_DIR = path.join(PROJECT_DIR, "downloads");
const CASES_FILE = path.join(DATA_DIR, "cases.local.json");
const LEGACY_CASE_FILE = path.join(DATA_DIR, "case.local.json");
const LEGACY_SNAPSHOT_FILE = path.join(DATA_DIR, "snapshot.json");
const CONNECTORS = {
  prevfogo: checkPrevFogo,
  agilizaobras: checkAgilizaObras,
};

async function loadCases() {
  const configured = await readJson(CASES_FILE);
  if (Array.isArray(configured?.cases)) return configured.cases;

  const legacyCase = await readJson(LEGACY_CASE_FILE);
  if (legacyCase) {
    return [{
      id: "prevfogo-processo-1",
      connector: "prevfogo",
      label: "CBMPR PrevFogo",
      enabled: true,
      ...legacyCase,
    }];
  }

  throw new Error("Configure ao menos um caso em data/cases.local.json.");
}

async function main() {
  const allCases = await loadCases();
  const cases = allCases.filter((item) => item.enabled !== false);
  if (!cases.length) throw new Error("Nenhum caso está habilitado em data/cases.local.json.");

  const checkedAt = new Date().toISOString();
  const sites = [];
  const events = [];
  const downloads = [];
  const errors = [];

  for (const caseConfig of cases) {
    const connector = CONNECTORS[caseConfig.connector];
    if (!connector) {
      errors.push({ caseId: caseConfig.id, message: `Conector desconhecido: ${caseConfig.connector}` });
      continue;
    }

    try {
      const filePath = snapshotPath(DATA_DIR, caseConfig.id);
      const previous = await readJson(filePath) ?? (cases.length === 1 ? await readJson(LEGACY_SNAPSHOT_FILE) : null);
      const result = await connector({ caseConfig, previousSnapshot: previous, projectDir: PROJECT_DIR, downloadRoot: DOWNLOAD_DIR });
      await writeJson(filePath, result.snapshot);
      sites.push({ status: "ok", ...result.snapshot });
      events.push(...result.events);
      downloads.push(...result.downloads);

      const status = Object.entries(result.snapshot.summary ?? {}).find(([key]) => key.toLowerCase() === "situação atual")?.[1] ?? "não identificada";
      console.log(`\n${caseConfig.label ?? caseConfig.id}: ${status}`);
      console.log(`Lançamentos: ${result.snapshot.history.length}; guias: ${result.snapshot.guides.length}`);
      if (result.baseline) console.log("Linha de base criada.");
      else if (!result.events.length) console.log("Nenhuma mudança desde a última consulta.");
      for (const event of result.events) console.log(`• ${event.summary}`);
      for (const item of result.downloads) {
        console.log(`• Documento: ${item.status}${item.path ? ` — ${item.path}` : ""}`);
      }
    } catch (error) {
      const failure = { caseId: caseConfig.id, connector: caseConfig.connector, label: caseConfig.label, message: error.message };
      errors.push(failure);
      sites.push({ ...failure, status: "error", checkedAt });
      console.error(`\n${caseConfig.label ?? caseConfig.id}: ${error.message}`);
    }
  }

  await writeJson(path.join(DATA_DIR, "dashboard.json"), { schemaVersion: 1, checkedAt, sites, events });
  await writeJson(path.join(DATA_DIR, "alerts.json"), { schemaVersion: 1, checkedAt, events, downloads, errors });
  console.log(`\nPainel futuro: ${path.join(DATA_DIR, "dashboard.json")}`);
  console.log(`Alertas: ${path.join(DATA_DIR, "alerts.json")}`);
  if (errors.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`\nFalha: ${error.message}`);
  process.exitCode = 1;
});
