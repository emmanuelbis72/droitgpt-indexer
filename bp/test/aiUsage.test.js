import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MongoClient } from "mongodb";
import { measureCall, priceCall, reportRow, usageReport, trackDocument, paymentInfo } from "../core/aiUsage.js";
import { closePaymentMongo } from "../core/paymentMongo.js";

const sample = {
  model: "deepseek-flash",
  usage: {
    prompt_tokens: 1000,
    completion_tokens: 1000,
    prompt_cache_hit_tokens: 500,
    completion_tokens_details: { reasoning_tokens: 650 },
  },
  choices: [{ finish_reason: "length", message: { content: "private" } }],
};
test("cache, peak hours, weekends and reasoning are not double billed", () => {
  const price = (iso) => priceCall(sample, new Date(iso)).increments;
  const off = price("2026-12-28T18:35:00Z");
  assert.equal(off.nanoUsd, 676500);
  assert.equal(price("2026-12-28T02:00:00Z").nanoUsd, 1353000);
  assert.equal(price("2026-12-27T02:00:00Z").nanoUsd, 676500);
  assert.equal(off.reasoning, 650);
  assert.equal(off.truncated, 1);
  assert.equal(priceCall({ ...sample, model: "unknown" }).increments.unpriced, 1);
  assert.equal(priceCall({}).increments.unpriced, 1);
  assert.equal(reportRow({ ...off, service: "memoire", revenue: 5 }).margin, 5 - 0.0006765);
  assert.equal(reportRow({ ...off, errors: 1, revenue: 5 }).margin, null);
  assert.equal(
    paymentInfo({ required: true, payment: { status: "paid", currency: "USD", amount: 3 } }).revenue,
    3,
  );
  assert.equal(paymentInfo({ required: true, payment: { status: "pending", amount: 5 } }).revenue, null);
});

function request(role) {
  const payload = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body =
    payload({ alg: "HS256" }) + "." + payload({ sub: "test", role, exp: Math.floor(Date.now() / 1000) + 60 });
  return {
    headers: {
      authorization:
        "Bearer " + body + "." + crypto.createHmac("sha256", "only-for-testing").update(body).digest("base64url"),
    },
    query: {},
  };
}
const res = {
  set() {},
  status(status) {
    this.code = status;
    return this;
  },
  json(data) {
    return data;
  },
};
test("access is derived only from the signed admin role", async () => {
  process.env.JWT_ACCESS_SECRET = "only-for-testing";
  assert.equal((await usageReport({ headers: { "x-role": "admin" } }, res)).error, "AUTH_REQUIRED");
  assert.equal((await usageReport(request("user"), res)).error, "FORBIDDEN");
});
test("concurrent accounting, paid preview association, error, retry and redaction", async (t) => {
  const docs = new Map();
  const db = {
    async updateOne(where, patch, options = {}) {
      let doc = docs.get(where._id);
      if (
        (!doc && !options.upsert) ||
        (where.$or && !where.$or.some((filter) => Object.entries(filter).every(([k, v]) => doc[k] === v)))
      )
        return { matchedCount: 0 };
      if (!doc) {
        doc = { ...patch.$setOnInsert };
        docs.set(where._id, doc);
      }
      Object.assign(doc, patch.$set);
      for (const [k, n] of Object.entries(patch.$inc || {})) doc[k] = (doc[k] || 0) + n;
      if (patch.$addToSet) doc.models = [patch.$addToSet.models];
      return { matchedCount: 1 };
    },
    find() {
      return this;
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    maxTimeMS() {
      return this;
    },
    toArray() {
      return [...docs.values()];
    },
  };
  process.env.PAYMENT_MONGODB_URI = "mongodb://127.0.0.1:1/unused";
  process.env.JWT_ACCESS_SECRET = "only-for-testing";
  t.mock.method(MongoClient.prototype, "connect", async () => {});
  t.mock.method(MongoClient.prototype, "db", () => ({ collection: () => db }));
  t.after(closePaymentMongo);
  const send = () => measureCall(async () => sample);
  const doc = { service: "memoire", jobId: "memo", revenue: 5 };
  await Promise.all([
    trackDocument(doc, async () => {
      await send();
      await send();
    }),
    trackDocument({ jobId: "p", service: "excel_app", preview: true }, send),
  ]);
  await trackDocument({ jobId: "x", service: "excel_app", revenue: 5, previewId: "p" }, async () => {});
  await assert.rejects(trackDocument(doc, () => measureCall(() => Promise.reject(Error("Failed")))));
  await trackDocument(doc, send);
  const { rows } = await usageReport(request("admin"), res);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.jobId === "x").calls, 1);
  const row = rows.find((r) => r.jobId === "memo");
  assert.equal(row.input, 3000);
  assert.equal(row.errors, 1);
  assert.equal(row.attempts, 3);
  assert.equal(row.revenue, 5);
  assert.ok(!JSON.stringify(rows).includes("private"));
});
