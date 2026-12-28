import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "droitgpt-card-test-"));
Object.assign(process.env, {
  NODE_ENV: "test", RENDER: "", REDIS_URL: "", MONGODB_URI: "", PAYMENT_MONGODB_URI: "", QDRANT_URL: "",
  JWT_ACCESS_SECRET: "card-test-secret", FLEXPAY_ENABLED: "true", FLEXPAY_CARD_ENABLED: "true",
  FLEXPAY_TOKEN: "Bearer\n fake-provider-token ", FLEXPAY_MERCHANT: "test-merchant",
  FLEXPAY_CALLBACK_URL: "https://example.invalid/payments/flexpay/callback", FLEXPAY_CURRENCY: "USD",
  FLEXPAY_CARD_RETURN_URL: "https://www.droitgpt.com/payments/return", FLEXPAY_DISABLE_QDRANT_STORE: "true",
  GENERATION_JOBS_DB_PATH: path.join(dir, "jobs.json"), PAYMENT_CLAIMS_DIR: path.join(dir, "claims"),
});
const payments = await import("../core/flexpayPayments.js");
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("Unexpected network request");
after(async () => { globalThis.fetch = originalFetch; await fs.rm(dir, { recursive: true, force: true }); });

function request(orderNumber, sub = "owner") {
  const head = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
  const sig = crypto.createHmac("sha256", process.env.JWT_ACCESS_SECRET).update(`${head}.${body}`).digest("base64url");
  return { headers: { authorization: `Bearer ${head}.${body}.${sig}`, "x-payment-order": orderNumber } };
}
function input() { return { documentType: "businessplan", userId: "owner", userKey: "user:owner", amount: 0.01, currency: "CDF", approve_url: "https://attacker.invalid" }; }
function initReply(order) { return { code: "0", orderNumber: order, url: "https://gwvisa.flexpay.cd/checkout/test" }; }
function reply(data) { return new Response(JSON.stringify(data)); }

test("card uses the merchant API contract and server prices; credentials stay server-side", async () => {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://corporateapi.flexpay.cd/api/rest/v1/paymentService");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    const payload = JSON.parse(options.body);
    assert.equal(options.headers.Authorization, "Bearer fake-provider-token");
    assert.equal(payload.type, "2");
    assert.ok(!options.body.includes("fake-provider-token"));
    assert.ok(!("authorization" in payload));
    assert.equal(payload.merchant, "test-merchant");
    assert.equal(payload.amount, "5");
    assert.equal(payload.currency, "USD");
    assert.equal(payload.callback_url, process.env.FLEXPAY_CALLBACK_URL);
    for (const key of ["approve_url", "cancel_url", "decline_url"]) {
      const target = new URL(payload[key]);
      assert.equal(target.origin, "https://www.droitgpt.com");
      assert.equal(target.pathname, "/payments/return");
      assert.equal(target.searchParams.get("reference"), payload.reference);
      assert.equal(target.searchParams.get("documentType"), "businessplan");
    }
    assert.ok(!options.body.includes("attacker.invalid"));
    assert.ok(!("phone" in payload));
    return reply(initReply("card-contract"));
  };
  const result = await payments.initiateCardPayment(input());
  assert.equal(result.status, "pending");
  assert.equal(result.method, "card");
  assert.ok(result.checkoutUrl.startsWith("https://"));
  assert.ok(!JSON.stringify(result).includes("fake-provider-token"));
});

test("disabled card or missing durable production ledger never contacts the provider", async () => {
  globalThis.fetch = async () => assert.fail("Provider contacted before readiness");
  process.env.FLEXPAY_CARD_ENABLED = "false";
  await assert.rejects(payments.initiateCardPayment(input()), /FLEXPAY_CARD_NOT_CONFIGURED/);
  process.env.FLEXPAY_CARD_ENABLED = "true";
  process.env.NODE_ENV = "production";
  try { await assert.rejects(payments.initiateCardPayment(input()), /FLEXPAY_NOT_CONFIGURED/); }
  finally { process.env.NODE_ENV = "test"; }
});

test("invalid product is rejected before contacting the provider", async () => {
  globalThis.fetch = async () => assert.fail("Provider contacted for invalid product");
  await assert.rejects(payments.initiateCardPayment({ ...input(), documentType: "free_product" }), /INVALID_DOCUMENT_TYPE/);
});

test("unsafe checkout URLs, missing orders and invalid provider replies are rejected", async () => {
  for (const url of ["javascript:alert(1)", "http://cardpayment.flexpay.cd/pay", "https://name:secret@bank.invalid/pay", "/checkout", "data:text/html,test"]) {
    globalThis.fetch = async () => reply({ ...initReply("unsafe"), url });
    await assert.rejects(payments.initiateCardPayment(input()), /FLEXPAY_INVALID_CHECKOUT_URL/);
  }
  globalThis.fetch = async () => reply({ code: "0", url: "https://bank.invalid/pay" });
  await assert.rejects(payments.initiateCardPayment(input()), /FLEXPAY_ORDER_NUMBER_MISSING/);
  globalThis.fetch = async () => new Response("<html>Bad gateway</html>");
  await assert.rejects(payments.initiateCardPayment(input()), /FLEXPAY_CARD_INIT_FAILED/);
  globalThis.fetch = async () => reply({ code: "1", message: "private-provider-data" });
  await assert.rejects(payments.initiateCardPayment(input()), (error) => {
    assert.ok(!JSON.stringify(payments.paymentErrorResponse(error)).includes("private-provider-data"));
    return true;
  });
});

test("a card redirect and forged callback cannot authorize generation", async () => {
  globalThis.fetch = async (_url, options) => options.method === "POST" ? reply(initReply("card-pending")) : reply({ code: "1", transaction: null });
  await payments.initiateCardPayment(input());
  const callback = await payments.handleFlexPayCallback({ orderNumber: "card-pending", code: "0" });
  assert.notEqual(callback.status, "paid");
  assert.ok(callback.checkoutUrl, "A checkout must remain available while Check has not found the transaction yet");
  assert.equal((await payments.verifyPaidPaymentForRequest(request("card-pending"), "businessplan")).body.error, "PAYMENT_NOT_CONFIRMED");
  await assert.rejects(payments.getOwnedPaymentStatus(request("card-pending", "attacker"), "card-pending"), /PAYMENT_NOT_FOUND/);
});

test("card success is checked with Bearer auth and consumed only once", async () => {
  let reference;
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") { reference = JSON.parse(options.body).reference; return reply(initReply("card-paid")); }
    assert.equal(url, "https://apicheck.flexpaie.com/api/rest/v1/check/card-paid");
    assert.equal(options.headers.Authorization, "Bearer fake-provider-token");
    return reply({ code: "0", transaction: { orderNumber: "card-paid", reference, status: "0", amount: "5.00", currency: "USD" } });
  };
  await payments.initiateCardPayment(input());
  const checked = await payments.getOwnedPaymentStatus(request("card-paid"), "card-paid");
  assert.equal(checked.status, "paid");
  assert.equal(checked.checkoutUrl, null);
  const claims = await Promise.all(Array.from({ length: 15 }, (_, i) => payments.claimPaymentForGeneration(request("card-paid"), "businessplan", `card-job-${i}`)));
  assert.equal(claims.filter((c) => c.ok).length, 1);
  await payments.consumePaymentForGeneration("card-paid", { jobId: claims.find((c) => c.ok).claim.jobId, documentType: "businessplan" });
  assert.equal((await payments.verifyPaidPaymentForRequest(request("card-paid"), "businessplan")).body.error, "PAYMENT_ALREADY_USED");
});

test("a provider response for another order cannot confirm this payment", async () => {
  globalThis.fetch = async (_url, options) => options.method === "POST" ? reply(initReply("card-mismatch"))
    : reply({ code: "0", transaction: { orderNumber: "someone-else", status: "0", amount: "5", currency: "USD" } });
  await payments.initiateCardPayment(input());
  assert.equal((await payments.getOwnedPaymentStatus(request("card-mismatch"), "card-mismatch")).status, "pending");
});

test("card HTTP route authenticates users and ignores buyer price and ownership fields", async () => {
  const { default: express } = await import("express");
  const app = express();
  app.use(express.json());
  app.use("/payments", (await import("../routes/payments.js")).default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/payments/card`;
  // Fetch local HTTP normally; intercept only provider traffic.
  globalThis.fetch = async (target, options) => String(target).startsWith("http://127.0.0.1:") ? originalFetch(target, options) : reply(initReply("card-http"));
  try {
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    for (const channel of ["card", "mobile-money"]) {
      for (const expectedAmount of [3, undefined]) {
        const stale = await fetch(url.replace(/card$/, channel), { method: "POST",
          headers: { ...request("").headers, "Content-Type": "application/json" },
          body: JSON.stringify({ documentType: "businessplan", expectedAmount, expectedCurrency: "USD" }) });
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).error, "PRICE_CHANGED");
      }
    }
    const response = await fetch(url, { method: "POST", headers: { ...request("").headers, "Content-Type": "application/json" }, body: JSON.stringify({ ...input(), expectedAmount: 5, expectedCurrency: "USD", userKey: "user:attacker" }) });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).payment.amount, 5);
    await assert.rejects(payments.getOwnedPaymentStatus(request("card-http", "attacker"), "card-http"), /PAYMENT_NOT_FOUND/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
