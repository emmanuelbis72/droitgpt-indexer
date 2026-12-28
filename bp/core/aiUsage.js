import { AsyncLocalStorage } from "node:async_hooks";
import { paymentCollections, paymentMongoConfigured } from "./paymentMongo.js";
import { paymentIdentity } from "./paymentIdentity.js";

const active = new AsyncLocalStorage();
const services = ["businessplan", "memoire", "ngo_project", "excel_app", "grants_management"];
// USD per million tokens, off-peak. Snapshot the rate on each call, not when reading the report.
// https://api-docs.deepseek.com/quick_start/pricing/ (Chinese public holidays not inferred)
const rates = {
  "deepseek-flash": [0.003, 0.15, 0.6],
  "deepseek-v4-pro": [0.022, 0.66, 1.98],
};

export function priceCall(response, date = new Date()) {
  const model = String(response?.model || "unknown").slice(0, 80);
  const u = response?.usage;
  const input = u?.prompt_tokens,
    output = u?.completion_tokens;
  const cached = u?.prompt_cache_hit_tokens ?? u?.prompt_tokens_details?.cached_tokens;
  const valid = (n) => Number.isSafeInteger(n) && n >= 0;
  const measured = valid(input) && valid(output);
  const knownCache = valid(cached) && cached <= input;
  const h = date.getUTCHours(),
    d = date.getUTCDay();
  const peak = d >= 1 && d <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
  const rate = Object.hasOwn(rates, model) ? rates[model] : null;
  const priced = measured && rate && knownCache;
  const reasoning = u?.completion_tokens_details?.reasoning_tokens;
  return {
    model,
    increments: {
      calls: 1,
      input: measured ? input : 0,
      output: measured ? output : 0,
      cached: knownCache ? cached : 0,
      reasoning: valid(reasoning) ? reasoning : 0,
      unpriced: priced ? 0 : 1,
      // Integer billionths avoid rounding per document. Reasoning is already in completion_tokens.
      nanoUsd: priced
        ? Math.round((cached * rate[0] + (input - cached) * rate[1] + output * rate[2]) * (peak ? 2000 : 1000))
        : 0,
      truncated: response?.choices?.[0]?.finish_reason === "length" ? 1 : 0,
      empty: response?.choices?.[0]?.message?.content?.trim() ? 0 : 1,
      peakCalls: peak ? 1 : 0,
    },
  };
}

async function collection() {
  const mongo = await paymentCollections();
  return mongo?.usage;
}

async function store(work) {
  try {
    return await work();
  } catch {
    console.warn("[USAGE] storage unavailable");
    return null;
  }
}

export async function measureCall(send) {
  const state = active.getStore();
  if (!state) return send();
  let reply;
  try {
    reply = await send();
  } catch (error) {
    await store(() =>
      state.db.updateOne({ _id: state.id }, { $inc: { errors: 1 }, $set: { updatedAt: new Date() } }),
    );
    throw error;
  }
  const { model, increments } = priceCall(reply);
  const written = await store(() =>
    state.db.updateOne(
      { _id: state.id },
      { $inc: increments, $addToSet: { models: model }, $set: { updatedAt: new Date() } },
    ),
  );
  if (!written?.matchedCount) state.incomplete = true;
  return reply;
}

export function paymentInfo(check) {
  if (!check?.required) return { revenue: 0 };
  const payment = check.payment,
    amount = Number(payment?.amount);
  return {
    revenue:
      payment?.status === "paid" && payment.currency === "USD" && amount > 0 && Number.isFinite(amount)
        ? amount
        : null,
  };
}

// Only server-generated job IDs, verified payments and technical counters go into this ledger.
export async function trackDocument(
  { jobId, service, previewId, preview = false, mode = "standard", revenue = null },
  work,
) {
  if (!services.includes(service) || !jobId || !paymentMongoConfigured()) return work();
  const db = await store(collection);
  if (!db) return work();
  const now = new Date();
  let id = jobId;
  if (service === "excel_app" && previewId && !preview) {
    const linked = await store(() =>
      db.updateOne(
        { _id: previewId, service, $or: [{ preview: true }, { jobId }] },
        { $set: { jobId, preview: false, mode, revenue, startedAt: now, status: "running", updatedAt: now } },
      ),
    );
    if (linked?.matchedCount) id = previewId;
  }
  const ready = await store(() =>
    db.updateOne(
      { _id: id },
      {
        $setOnInsert: { createdAt: now, startedAt: now, jobId, service, preview, revenue, mode },
        $inc: { attempts: 1 },
        $set: { updatedAt: now, status: "running" },
      },
      { upsert: true },
    ),
  );
  if (!ready) return work();
  const state = { db, id, incomplete: false };
  let status = "error";
  try {
    const result = await active.run(state, work);
    status = preview ? "preview" : "done";
    return result;
  } finally {
    await store(() =>
      db.updateOne(
        { _id: id },
        { $set: { status, updatedAt: new Date() }, ...(state.incomplete ? { $inc: { unpriced: 1 } } : {}) },
      ),
    );
  }
}

export function reportRow(item) {
  const {
    jobId,
    service,
    status,
    mode,
    startedAt,
    updatedAt,
    models = [],
    input = 0,
    output = 0,
    cached = 0,
    reasoning = 0,
    empty = 0,
    calls = 0,
    errors = 0,
    truncated = 0,
    attempts = 0,
    unpriced = 0,
    nanoUsd = 0,
    revenue = null,
    preview = false,
  } = item;
  const cost = nanoUsd / 1e9;
  const partial = Boolean(unpriced || errors || status === "running" || (!calls && service !== "excel_app"));
  const income = preview ? 0 : revenue;
  return {
    jobId,
    service,
    status,
    mode,
    startedAt,
    updatedAt,
    models,
    input,
    output,
    cached,
    reasoning,
    calls,
    errors,
    truncated,
    attempts,
    preview,
    partial,
    cost,
    empty,
    revenue: income,
    margin: partial || income == null ? null : income - cost,
  };
}

export async function usageReport(req, res) {
  res.set("Cache-Control", "private, no-store");
  try {
    if (paymentIdentity(req).role !== "admin") return res.status(403).json({ error: "FORBIDDEN" });
  } catch {
    return res.status(401).json({ error: "AUTH_REQUIRED" });
  }
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const filter = { startedAt: { $gte: new Date(Date.now() - days * 86400000) } };
  if (services.includes(req.query.service)) filter.service = req.query.service;
  try {
    const db = await collection();
    if (!db) throw Error("No storage");
    const limit = 5000;
    const items = await db
      .find(filter)
      .sort({ startedAt: -1 })
      .limit(limit + 1)
      .maxTimeMS(8000)
      .toArray();
    return res.json({ days, limited: items.length > limit, rows: items.slice(0, limit).map(reportRow) });
  } catch {
    return res.status(503).json({ error: "USAGE_STORE_UNAVAILABLE" });
  }
}
