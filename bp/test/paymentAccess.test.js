import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "droitgpt-access-test-"));
Object.assign(process.env, {
  NODE_ENV: "test", RENDER: "", REDIS_URL: "", QDRANT_URL: "",
  MONGODB_URI: "", PAYMENT_MONGODB_URI: "",
  JWT_ACCESS_SECRET: "local-test-secret-only", OPENAI_API_KEY: "fake-test-key",
  FLEXPAY_ENABLED: "true", FLEXPAY_PAYMENT_REQUIRED: "true",
  FLEXPAY_TOKEN: "fake-test-token", FLEXPAY_MERCHANT: "fake-test-merchant",
  FLEXPAY_CALLBACK_URL: "https://example.invalid/callback", FLEXPAY_CURRENCY: "USD",
  PAYMENT_PRICE_BUSINESSPLAN_USD: "5", FLEXPAY_DISABLE_QDRANT_STORE: "true",
  GENERATION_JOBS_DB_PATH: path.join(dir, "jobs.json"), PAYMENT_CLAIMS_DIR: path.join(dir, "claims"),
});
const payments = await import("../core/flexpayPayments.js");
const { paymentIdentity } = await import("../core/paymentIdentity.js");
const { putJob } = await import("../core/jobStore.js");
const { readPaymentClaim } = await import("../core/paymentClaims.js");
after(() => fs.rm(dir, { recursive: true, force: true }));

function token(sub = "owner", extra = {}, secret = process.env.JWT_ACCESS_SECRET, alg = "HS256") {
  const header = Buffer.from(JSON.stringify({ alg, typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub, email: `${sub}@example.invalid`, exp: Math.floor(Date.now() / 1000) + 300, ...extra })).toString("base64url");
  return `${header}.${body}.${crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url")}`;
}
function req(order, sub = "owner") {
  return { headers: { authorization: `Bearer ${token(sub)}`, "x-payment-order": order, "x-generation-user": `user:${sub}` }, body: {} };
}
async function seed(id, extra = {}) {
  await putJob({ id, orderNumber: id, documentType: "businessplan", status: "paid", amount: 5, currency: "USD", userKey: "user:owner", ...extra }, { namespace: "payments" });
}

test("forged ownership headers without a signed token are rejected", () => {
  assert.throws(() => paymentIdentity({ headers: { "x-generation-user": "user:owner" } }), /AUTH_REQUIRED/);
});
test("invalid signatures, algorithms, expired tokens and future tokens are rejected", () => {
  for (const value of [token("owner", {}, "wrong-secret"), token("owner", {}, undefined, "none"), token("owner", { exp: 1 }), token("owner", { exp: "99999999999" }), token("owner", { nbf: Date.now() / 1000 + 500 })]) {
    assert.throws(() => paymentIdentity({ headers: { authorization: `Bearer ${value}` } }), /INVALID_TOKEN/);
  }
});
test("identity is taken from the signed token rather than client headers", () => {
  const request = req("none");
  request.headers["x-generation-user"] = "user:victim";
  assert.equal(paymentIdentity(request).userKey, "user:owner");
});
test("payment is required by default and cannot be disabled in production", () => {
  delete process.env.FLEXPAY_PAYMENT_REQUIRED;
  assert.equal(payments.isPaymentRequired(), true);
  process.env.FLEXPAY_PAYMENT_REQUIRED = "false";
  process.env.NODE_ENV = "production";
  assert.equal(payments.isPaymentRequired(), true);
  process.env.NODE_ENV = "test";
  process.env.FLEXPAY_PAYMENT_REQUIRED = "true";
});
test("missing order and unknown document types fail closed", async () => {
  assert.equal((await payments.verifyPaidPaymentForRequest(req(""), "businessplan")).body.error, "PAYMENT_REQUIRED");
  assert.equal((await payments.verifyPaidPaymentForRequest(req(""), "not-a-product")).statusCode, 400);
});
test("another account and legacy unbound payments are rejected", async () => {
  await seed("other-account");
  assert.equal((await payments.verifyPaidPaymentForRequest(req("other-account", "attacker"), "businessplan")).statusCode, 403);
  await seed("unbound", { userKey: "" });
  assert.equal((await payments.verifyPaidPaymentForRequest(req("unbound"), "businessplan")).statusCode, 403);
  await seed("legacy-email", { userKey: "", userEmail: "owner@example.invalid" });
  assert.equal((await payments.verifyPaidPaymentForRequest(req("legacy-email"), "businessplan")).statusCode, 403);
});
test("insufficient amount, invalid amount, currency and wrong products are rejected", async () => {
  for (const [id, extra] of [["low", { amount: 0.01 }], ["currency", { currency: "CDF" }], ["invalid", { amount: "invalid" }], ["wrong-type", { documentType: "memoire" }]]) {
    await seed(id, extra);
    assert.equal((await payments.verifyPaidPaymentForRequest(req(id), "businessplan")).ok, false);
  }
});
test("catalogue: seven services at 5 USD, independent pack at 20 USD", () => {
  const { documents } = payments.getPaymentConfig();
  assert.equal(Object.keys(documents).length, 8);
  for (const [type, doc] of Object.entries(documents)) {
    assert.equal(doc.amount, type === "businessplan_pack" ? 20 : 5);
    assert.equal(doc.currency, "USD");
  }
});

test("only previously issued and verified 3 USD orders remain usable once", async () => {
  const reference = "DGPT-BP-1234567890000-0123ABCD";
  for (const [id, extra, valid] of [["old", {}, true], ["new", { priceVersion: 2 }, false], ["no-proof", { rawCheck: null }, false]]) {
    await seed(id, { provider: "flexpay", reference, amount: 3,
      rawCheck: { code: "0", transaction: { orderNumber: id, status: "0", reference, amount: "3", currency: "USD" } }, ...extra });
    assert.equal((await payments.claimPaymentForGeneration(req(id), "businessplan", id)).ok, valid);
    if (valid) assert.equal((await payments.claimPaymentForGeneration(req(id), "businessplan", "again")).ok, false);
  }
});

test("only a confirmed payment may authorize a generation", async () => {
  await seed("failed", { status: "failed" });
  assert.equal((await payments.verifyPaidPaymentForRequest(req("failed"), "businessplan")).body.error, "PAYMENT_NOT_CONFIRMED");
});
test("a consumed payment stays blocked even if its old job is missing", async () => {
  await seed("missing-job", { consumedAt: new Date().toISOString(), consumedByJobId: "nonexistent" });
  assert.equal((await payments.verifyPaidPaymentForRequest(req("missing-job"), "businessplan")).body.error, "PAYMENT_ALREADY_USED");
});
test("twenty concurrent requests can reserve an order only once", async () => {
  await seed("race");
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => payments.claimPaymentForGeneration(req("race"), "businessplan", `job-${i}`)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  const winner = results.find((r) => r.ok);
  await payments.consumePaymentForGeneration("race", { documentType: "businessplan", jobId: winner.claim.jobId });
  assert.equal((await payments.verifyPaidPaymentForRequest(req("race"), "businessplan")).body.error, "PAYMENT_ALREADY_USED");
});
test("reservation survives a reload and cannot be released by another job", async () => {
  await seed("durable");
  assert.equal((await payments.claimPaymentForGeneration(req("durable"), "businessplan", "winner")).ok, true);
  await payments.cancelPaymentReservation("durable", "impostor");
  const reloaded = await import(`../core/paymentClaims.js?reload=${Date.now()}`);
  assert.equal((await reloaded.readPaymentClaim("durable")).jobId, "winner");
  await assert.rejects(payments.consumePaymentForGeneration("durable", { documentType: "businessplan", jobId: "impostor" }), /PAYMENT_CLAIM_MISMATCH/);
  await payments.cancelPaymentReservation("durable", "winner");
  assert.equal(await readPaymentClaim("durable"), null);
});
test("production cannot use ephemeral local storage for payment reservations", async () => {
  process.env.NODE_ENV = "production";
  try { await assert.rejects(readPaymentClaim("production"), /PAYMENT_CLAIMS_UNAVAILABLE/); }
  finally { process.env.NODE_ENV = "test"; }
});
test("payment status is private to its verified owner", async () => {
  await seed("status-private");
  await assert.rejects(payments.getOwnedPaymentStatus(req("status-private", "attacker"), "status-private"), /PAYMENT_NOT_FOUND/);
  assert.equal((await payments.getOwnedPaymentStatus(req("status-private"), "status-private")).status, "paid");
});

test("a forged callback cannot create or confirm an order", async () => {
  await assert.rejects(payments.handleFlexPayCallback({ orderNumber: "unknown-callback", code: "0" }), /PAYMENT_NOT_FOUND/);
  await seed("callback-pending", { status: "pending" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  try {
    const payment = await payments.handleFlexPayCallback({ orderNumber: "callback-pending", code: "0" });
    assert.equal(payment.status, "pending");
    assert.equal((await payments.verifyPaidPaymentForRequest(req("callback-pending"), "businessplan")).body.error, "PAYMENT_NOT_CONFIRMED");
  } finally { globalThis.fetch = originalFetch; }
});

test("provider success without a verified amount or currency cannot authorize generation", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [id, tx] of [["no-amount", { currency: "USD" }], ["no-currency", { amount: "5" }],
      ["wrong-price", { amount: "4", currency: "USD" }], ["wrong-currency", { amount: "5", currency: "CDF" }]]) {
      await seed(id, { status: "pending" });
      globalThis.fetch = async () => new Response(JSON.stringify({ code: "0", transaction: { orderNumber: id, status: "0", ...tx } }));
      assert.equal((await payments.verifyPaidPaymentForRequest(req(id), "businessplan")).body.error, "PAYMENT_AMOUNT_MISMATCH");
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("Mobile Money check with only the order in reference unlocks one NGO job for its owner", async (t) => {
  const id = "ngo-mobile-check";
  const input = { documentType: "ngo_project", phone: "0997123456", ...paymentIdentity(req("")) };
  let status = "2";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options.method === "POST") return Response.json({ code: "0", orderNumber: id });
    assert.ok(url.endsWith("/" + id));
    return Response.json({ code: "0", transaction: { reference: id, amount: "5.0", currency: "USD", status, channel: "ai" } });
  });
  const init = await payments.initiateMobileMoneyPayment(input);
  const pending = await payments.handleFlexPayCallback({ orderNumber: id, code: "0", reference: init.reference });
  assert.equal(pending.status, "pending");
  assert.equal(pending.reference, init.reference);
  status = "0";
  const paid = await payments.getOwnedPaymentStatus(req(id), id);
  assert.equal(paid.status, "paid");
  assert.equal(paid.reference, init.reference);
  assert.equal((await payments.recoverPaymentByPhone(input)).orderNumber, id);
  assert.equal((await payments.verifyPaidPaymentForRequest(req(id, "other"), "ngo_project")).ok, false);
  assert.equal((await payments.verifyPaidPaymentForRequest(req(id), "businessplan")).ok, false);
  assert.equal((await payments.claimPaymentForGeneration(req(id), "ngo_project", "ngo-1")).ok, true);
  assert.equal((await payments.claimPaymentForGeneration(req(id), "ngo_project", "ngo-2")).ok, false);
});

test("reference-only responses cannot override conflicting identifiers, initiation or price", async (t) => {
  let tx;
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "0", transaction: tx }));
  for (const [name, fields, local] of [
    ["different", { reference: "other" }], ["contradiction", { orderNumber: "other" }],
    ["missing", { reference: null }], ["merchant", { merchant: "other" }],
    ["unbound", {}, { rawInit: null }], ["wrong-init", {}, { rawInit: { code: "0", orderNumber: "other" } }],
    ["card", {}, { method: "card" }], ["price", { amount: "4" }], ["currency", { currency: "CDF" }],
  ]) {
    const id = "mobile-" + name;
    const reference = "DGPT-BP-" + name;
    await seed(id, { reference, status: "pending", method: "mobile_money", provider: "flexpay",
      rawInit: { code: "0", orderNumber: id }, ...local });
    tx = { reference: id, amount: "5", currency: "USD", status: "0", ...fields };
    const result = await payments.getOwnedPaymentStatus(req(id), id);
    assert.equal(result.verificationRequired, true, name);
    assert.equal(result.reference, reference);
    assert.equal((await payments.verifyPaidPaymentForRequest(req(id), "businessplan")).ok, false, name);
  }
});

test("phone recovery requires the same verified account and an unused order", async () => {
  const originalFetch = globalThis.fetch;
  let reference;
  globalThis.fetch = async (_url, options) => {
    if (options.method === "POST") {
      reference = JSON.parse(options.body).reference;
      return Response.json({ code: "0", orderNumber: "recover-owned" });
    }
    return Response.json({ code: "0", transaction: { orderNumber: "recover-owned", reference, status: "0", amount: "5", currency: "USD" } });
  };
  try {
    await payments.initiateMobileMoneyPayment({ documentType: "businessplan", phone: "0997123456", ...paymentIdentity(req("")) });
    await payments.getPaymentStatus("recover-owned");
    const input = { documentType: "businessplan", phone: "0997123456" };
    assert.equal(await payments.recoverPaymentByPhone({ ...input, ...paymentIdentity(req("", "attacker")) }), null);
    assert.equal((await payments.recoverPaymentByPhone({ ...input, ...paymentIdentity(req("")) })).orderNumber, "recover-owned");
    await payments.claimPaymentForGeneration(req("recover-owned"), "businessplan", "recovery-job");
    assert.equal(await payments.recoverPaymentByPhone({ ...input, ...paymentIdentity(req("")) }), null);
  } finally { globalThis.fetch = originalFetch; }
});
test("queued generation claims payment before its task runs", async () => {
  const { enqueuePaidGenerationJob } = await import("../core/paidGeneration.js");
  await seed("queue-paid");
  let invoked = 0;
  const queued = await enqueuePaidGenerationJob({
    req: req("queue-paid"), jobId: "queued-paid-job", namespace: "bp", meta: { documentType: "businessplan" },
    task: async () => { invoked++; assert.ok(await readPaymentClaim("queue-paid")); return { text: "fake-document" }; },
  });
  assert.equal(queued.accepted, true);
  await queued.completion;
  const duplicate = await enqueuePaidGenerationJob({ req: req("queue-paid"), jobId: "duplicate", namespace: "bp", meta: { documentType: "businessplan" }, task: async () => { invoked++; } });
  assert.equal(duplicate.accepted, false);
  assert.equal(invoked, 1);
});

test("a rejected queue admission releases only its unused reservation", async () => {
  const { enqueuePaidGenerationJob } = await import("../core/paidGeneration.js");
  await seed("busy-first");
  await seed("busy-second");
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const first = await enqueuePaidGenerationJob({ req: req("busy-first"), jobId: "busy-1", namespace: "bp", meta: { documentType: "businessplan" }, task: () => waiting });
  try {
    const second = await enqueuePaidGenerationJob({ req: req("busy-second"), jobId: "busy-2", namespace: "bp", meta: { documentType: "businessplan" }, task: async () => assert.fail("Rejected job executed") });
    assert.equal(second.accepted, false);
    assert.equal(second.statusCode, 429);
    assert.equal(await readPaymentClaim("busy-second"), null);
  } finally { finish({ text: "fake-document" }); await first.completion; }
});

test("every active generation route rejects anonymous and unpaid HTTP requests", async () => {
  const { default: express } = await import("express");
  const { requirePaymentIdentity } = await import("../core/paymentIdentity.js");
  const routes = [
    ["/generate-business-plan", "../routes/generateBusinessPlan.js"],
    ["/generate-ngo-project", "../routes/generateNgoProject.js"],
    ["/generate-academic", "../routes/generateLicenceMemoire.js"],
    ["/generate-excel-app", "../routes/generateExcelApp.js"],
    ["/generate-grants-management", "../routes/generateGrantsManagement.js"],
    ["/generate-legal-document", "../routes/generateLegalDocument.js"],
  ];
  const app = express();
  app.use(express.json());
  for (const [prefix, module] of routes) app.use(prefix, requirePaymentIdentity, (await import(module)).default);
  app.use("/payments", (await import("../routes/payments.js")).default);
  app.use("/business-plan-pack", (await import("../routes/businessPlanPack.js")).default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cases = [
    ["/generate-business-plan/premium", {}],
    ["/generate-business-plan/premium/rewrite", { text: "Draft for local test" }],
    ["/generate-ngo-project/premium", { ctx: { projectTitle: "Test", organization: "Test" } }],
    ["/generate-academic/licence-memoire", { topic: "Test" }],
    ["/generate-academic/licence-memoire/revise", { text: "Draft" }],
    ["/generate-excel-app", {}],
    ["/generate-grants-management", { projectName: "Test", goal: "Test", test: true }],
    ["/generate-grants-management/application-assistant", { questions: ["Test?"] }],
    ["/generate-legal-document", { title: "Test", content: "Test" }],
  ];
  try {
    for (const [url, body] of cases) {
      const headers = { "Content-Type": "application/json" };
      const anonymous = await fetch(base + url, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(anonymous.status, 401, `${url} anonymous`);
      const unpaid = await fetch(base + url, { method: "POST", headers: { ...headers, Authorization: `Bearer ${token()}` }, body: JSON.stringify(body) });
      assert.equal(unpaid.status, 402, `${url} unpaid: ${await unpaid.text()}`);
    }
    const pack = await fetch(`${base}/business-plan-pack/download`, { headers: { Authorization: `Bearer ${token()}` } });
    assert.equal(pack.status, 402);
    const status = await fetch(`${base}/payments/status/status-private`, { headers: { "X-Generation-User": "user:owner" } });
    assert.equal(status.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a paid legal document produces a PDF exactly once through the legacy proxy", async () => {
  const { default: express } = await import("express");
  const upstream = express();
  upstream.use(express.json());
  let aiCalls = 0;
  upstream.post("/chat/completions", (_req, res) => {
    aiCalls++;
    res.json({ id: "test-completion", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ARTICLE 1. Contrat de test local." }, finish_reason: "stop" }] });
  });
  const aiServer = upstream.listen(0, "127.0.0.1");
  await new Promise((resolve) => aiServer.once("listening", resolve));
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${aiServer.address().port}`;
  const backend = express();
  backend.use(express.json());
  backend.use("/generate-legal-document", (await import("../routes/generateLegalDocument.js")).default);
  const backendServer = backend.listen(0, "127.0.0.1");
  await new Promise((resolve) => backendServer.once("listening", resolve));
  process.env.BP_PAYMENT_API_BASE = `http://127.0.0.1:${backendServer.address().port}`;
  const legacy = express();
  legacy.use(express.json());
  legacy.use("/generate-pdf", (await import("../../pdf-service/generatePdf.js")).default);
  const legacyServer = legacy.listen(0, "127.0.0.1");
  await new Promise((resolve) => legacyServer.once("listening", resolve));
  const url = `http://127.0.0.1:${legacyServer.address().port}/generate-pdf`;
  try {
    await seed("legal-paid", { documentType: "legal_document" });
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token()}`, "X-Payment-Order": "legal-paid" };
    const body = JSON.stringify({ title: "Contrat", content: "Test local" });
    const anonymous = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    assert.equal(anonymous.status, 401);
    assert.equal(aiCalls, 0);
    const first = await fetch(url, { method: "POST", headers, body });
    assert.equal(first.status, 200, await (first.status !== 200 ? first.text() : Promise.resolve("")));
    assert.match(first.headers.get("content-type"), /application\/pdf/);
    const pdf = Buffer.from(await first.arrayBuffer());
    assert.ok(pdf.subarray(0, 5).equals(Buffer.from("%PDF-")));
    const replay = await fetch(url, { method: "POST", headers, body });
    assert.equal(replay.status, 402);
    assert.equal(aiCalls, 1);
  } finally {
    delete process.env.OPENAI_BASE_URL;
    delete process.env.BP_PAYMENT_API_BASE;
    for (const server of [legacyServer, backendServer, aiServer]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
