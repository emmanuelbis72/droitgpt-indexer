import assert from "node:assert/strict";
import { after, test } from "node:test";

// Run only against an explicitly provided disposable database.
const uri = process.env.PAYMENT_TEST_MONGODB_URI;
const enabled = Boolean(uri && /droitgpt_payment_test_/.test(uri));
let store, claims;
if (enabled) {
  Object.assign(process.env, { PAYMENT_MONGODB_URI: uri, MONGODB_URI: "", REDIS_URL: "", NODE_ENV: "production", RENDER: "" });
  store = await import("../core/paymentMongo.js");
  claims = await import("../core/paymentClaims.js");
}
after(async () => { if (enabled) await store.closePaymentMongo(); });

test("MongoDB atomically reserves a paid order only once across 30 concurrent requests", { skip: !enabled }, async () => {
  const attempts = await Promise.all(Array.from({ length: 30 }, (_, i) => claims.reservePaymentClaim("mongo-race", { jobId: `job-${i}`, documentType: "businessplan" })));
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.ok((await claims.readPaymentClaim("mongo-race")).jobId);
});

test("MongoDB claims and payment records survive disconnect/reconnect without expiry", { skip: !enabled }, async () => {
  await claims.reservePaymentClaim("mongo-restart", { jobId: "original", documentType: "memoire" });
  const db = await store.paymentCollections();
  await db.payments.insertOne({ _id: "durable-order", record: { status: "paid", userKey: "user:owner", consumedAt: "2026-12-09" } });
  await store.closePaymentMongo();
  assert.equal((await claims.readPaymentClaim("mongo-restart")).jobId, "original");
  assert.equal(await claims.reservePaymentClaim("mongo-restart", { jobId: "replayed" }), false);
  const reconnected = await store.paymentCollections();
  assert.equal((await reconnected.payments.findOne({ _id: "durable-order" })).record.consumedAt, "2026-12-09");
  const indexes = await reconnected.claims.listIndexes().toArray();
  assert.ok(indexes.every((index) => index.expireAfterSeconds === undefined));
});

test("only the owning job can release an unused MongoDB reservation", { skip: !enabled }, async () => {
  await claims.reservePaymentClaim("mongo-release", { jobId: "winner" });
  await claims.releasePaymentClaim("mongo-release", "other-job");
  assert.equal((await claims.readPaymentClaim("mongo-release")).jobId, "winner");
  await claims.releasePaymentClaim("mongo-release", "winner");
  assert.equal(await claims.readPaymentClaim("mongo-release"), null);
});
