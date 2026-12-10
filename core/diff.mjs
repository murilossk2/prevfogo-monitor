import { createHash } from "node:crypto";

export function normalize(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function valueFor(row, labelPart) {
  const wanted = normalize(labelPart);
  const entry = Object.entries(row?.fields ?? {}).find(([label]) => normalize(label).includes(wanted));
  return entry?.[1] ?? "";
}

export function snapshotRows(section) {
  return (section?.rows ?? []).map(({ fields, documentCount }) => ({ fields, documentCount }));
}

function eventId(caseId, type, identity, from, to, fields) {
  return createHash("sha256")
    .update(JSON.stringify([caseId, type, identity, from ?? "", to ?? "", fields ?? {}]))
    .digest("hex")
    .slice(0, 16);
}

function makeEvent(caseConfig, type, identity, fields, details = {}) {
  const date = valueFor({ fields }, "data registro") || valueFor({ fields }, "data emissao");
  const status = valueFor({ fields }, "situacao");
  const typeName = valueFor({ fields }, "tipo") || valueFor({ fields }, "tipo grpr");
  const number = valueFor({ fields }, "numero documento");
  const summaryByType = {
    process_status_changed: `Situação atual mudou para ${details.to}`,
    history_added: `Novo lançamento: ${typeName}${date ? ` em ${date}` : ""}${status ? ` — ${status}` : ""}`,
    history_status_changed: `Situação do lançamento ${typeName}${date ? ` de ${date}` : ""}: ${details.from} → ${details.to}`,
    payment_guide_added: `Nova guia ${number || typeName}${date ? ` emitida em ${date}` : ""}${status ? ` — ${status}` : ""}`,
    payment_status_changed: `Situação da guia ${number || typeName}: ${details.from} → ${details.to}`,
    document_added: `Novo documento em ${typeName || "registro"}${date ? ` de ${date}` : ""}`,
    history_updated: `Lançamento atualizado: ${typeName}${date ? ` em ${date}` : ""}`,
    payment_guide_updated: `Guia atualizada: ${number || typeName}${date ? ` emitida em ${date}` : ""}`,
  };
  const signature = eventId(caseConfig.id, type, identity, details.from, details.to, fields);
  return {
    id: signature,
    caseId: caseConfig.id,
    connector: caseConfig.connector,
    label: caseConfig.label ?? caseConfig.connector,
    type,
    occurredAt: date,
    summary: summaryByType[type] ?? type,
    fields,
    ...details,
  };
}

function historyIdentity(row) {
  return [valueFor(row, "data registro"), valueFor(row, "tipo")].map(normalize).join("|");
}

function guideIdentity(row) {
  return [
    valueFor(row, "data emissao"),
    valueFor(row, "tipo grpr"),
    valueFor(row, "numero documento"),
  ].map(normalize).join("|");
}

function compareRows({ caseConfig, previousRows, currentRows, identity, category }) {
  const previous = new Map((previousRows ?? []).map((row) => [identity(row), row]));
  const events = [];
  const downloadRows = [];

  for (const row of currentRows ?? []) {
    const key = identity(row);
    const old = previous.get(key);
    if (!old) {
      const type = category === "history" ? "history_added" : "payment_guide_added";
      events.push(makeEvent(caseConfig, type, key, row.fields));
      if ((row.documentCount ?? 0) > 0) downloadRows.push({ ...row, section: category });
      continue;
    }

    const oldStatus = valueFor(old, "situacao");
    const newStatus = valueFor(row, "situacao");
    if (oldStatus && newStatus && normalize(oldStatus) !== normalize(newStatus)) {
      const type = category === "history" ? "history_status_changed" : "payment_status_changed";
      events.push(makeEvent(caseConfig, type, key, row.fields, { from: oldStatus, to: newStatus }));
    }

    if ((row.documentCount ?? 0) > (old.documentCount ?? 0)) {
      events.push(makeEvent(caseConfig, "document_added", key, row.fields));
      downloadRows.push({ ...row, section: category });
    }

    if (JSON.stringify(row.fields) !== JSON.stringify(old.fields) &&
        !(oldStatus && newStatus && normalize(oldStatus) !== normalize(newStatus))) {
      const type = category === "history" ? "history_updated" : "payment_guide_updated";
      events.push(makeEvent(caseConfig, type, key, row.fields));
    }
  }

  return { events, downloadRows };
}

export function compareSiteSnapshot(previous, current, caseConfig) {
  if (!previous) return { events: [], downloadRows: [] };
  const events = [];
  const downloadRows = [];
  const oldStatus = Object.entries(previous.summary ?? {}).find(([key]) => normalize(key) === "situacao atual")?.[1] ?? "";
  const newStatus = Object.entries(current.summary ?? {}).find(([key]) => normalize(key) === "situacao atual")?.[1] ?? "";
  if (oldStatus && newStatus && normalize(oldStatus) !== normalize(newStatus)) {
    events.push(makeEvent(caseConfig, "process_status_changed", "current-status", {}, { from: oldStatus, to: newStatus }));
  }

  for (const result of [
    compareRows({ caseConfig, previousRows: previous.history, currentRows: current.history, identity: historyIdentity, category: "history" }),
    compareRows({ caseConfig, previousRows: previous.guides, currentRows: current.guides, identity: guideIdentity, category: "guide" }),
  ]) {
    events.push(...result.events);
    downloadRows.push(...result.downloadRows);
  }

  return { events, downloadRows };
}
