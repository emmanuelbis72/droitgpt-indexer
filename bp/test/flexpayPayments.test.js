import assert from "node:assert/strict";
import { after, test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Use fake credentials and isolated storage; never contact a payment provider.
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "droitgpt-payment-test-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  RENDER: "",
  JWT_ACCESS_SECRET: "local-test-secret-only",
  PAYMENT_CLAIMS_DIR: path.join(dataDir, "claims"),
  FLEXPAY_ENABLED: "true",
  FLEXPAY_TOKEN: "test-token",
  FLEXPAY_MERCHANT: "test-merchant",
  FLEXPAY_CALLBACK_URL: "https://example.invalid/payments/flexpay/callback",
  FLEXPAY_CURRENCY: "USD",
  FLEXPAY_DISABLE_QDRANT_STORE: "true",
  QDRANT_URL: "",
  REDIS_URL: "",
  MONGODB_URI: "", PAYMENT_MONGODB_URI: "",
  GENERATION_JOBS_DB_PATH: path.join(dataDir, "jobs.json"),
});
const { initiateMobileMoneyPayment, getPaymentStatus, refreshPaymentStatus, paymentErrorResponse } =
  await import("../core/flexpayPayments.js");
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  await fs.rm(dataDir, { recursive: true, force: true });
});

const input = { documentType: "businessplan", phone: "0997123456" };

test("mobile and check use configured URLs and a single Bearer prefix", async (t) => {
  const mobile = "https://mobile.example.invalid/api/rest/v1/paymentService";
  const check = "https://check.example.invalid/api/rest/v1/check";
  let reference;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(options.redirect, "error");
    if (options.method === "POST") {
      assert.equal(url, mobile);
      const data = JSON.parse(options.body);
      reference = data.reference;
      assert.equal(data.type, "1");
      assert.equal(data.amount, "3");
      assert.equal(data.currency, "USD");
      assert.ok(!options.body.includes("test-token"));
      assert.equal(data.merchant, "test-merchant");
      assert.equal(data.phone, "243997123456");
      assert.equal(data.callback_url, process.env.FLEXPAY_CALLBACK_URL);
      assert.ok(!("callbackUrl" in data));
      return Response.json({ code: "0", orderNumber: "test-mobile-order" });
    }
    assert.equal(options.method, "GET");
    assert.equal(url, check + "/test-mobile-order");
    return Response.json({ code: "0", transaction: { orderNumber: "test-mobile-order", reference,
      status: "0", amount: "3", amountCustomer: "3.08", currency: "USD" } });
  });
  const original = process.env;
  try {
    process.env = { ...original, FLEXPAY_TOKEN: "Bearer\n test-token", FLEXPAY_MOBILE_URL: mobile,
      FLEXPAY_CHECK_URL: check + "/ORDER_NUMBER_A_REMPLACER" };
    const payment = await initiateMobileMoneyPayment(input);
    assert.equal(payment.status, "pending");
    assert.equal((await refreshPaymentStatus(payment.orderNumber)).status, "paid");
  } finally {
    process.env = original;
  }
});

test("DNS failures distinguish init from check, never replay a debit or expose an order", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND", message: "private-data" } });
  });
  await assert.rejects(initiateMobileMoneyPayment(input), (err) => {
    assert.equal(err.message, "FLEXPAY_DNS_UNAVAILABLE");
    assert.equal(err.statusCode, 503);
    assert.match(err.details, /pas pu être envoyée/);
    return true;
  });
  await assert.rejects(refreshPaymentStatus("private-order"), (err) => {
    assert.match(err.details, /ne payez pas/);
    return true;
  });
  assert.equal(network.mock.callCount(), 2);
  const logs = warnings.mock.calls.map(call => call.arguments);
  assert.deepEqual(logs.map(args => args[1].operation), ["mobile-money", "check"]);
  assert.doesNotMatch(JSON.stringify(logs), /private-|test-token|997123456/);
});

test("credentials are never sent to a non-HTTPS payment endpoint", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Insecure request"));
  const original = process.env.FLEXPAY_MOBILE_URL;
  try {
    process.env.FLEXPAY_MOBILE_URL = "http://mobile.example.invalid/paymentService";
    await assert.rejects(initiateMobileMoneyPayment(input), /FLEXPAY_INVALID_ENDPOINT/);
    assert.equal(network.mock.callCount(), 0);
  } finally {
    if (original === undefined) delete process.env.FLEXPAY_MOBILE_URL;
    else process.env.FLEXPAY_MOBILE_URL = original;
  }
});

test("a truncated response warns about a possible debit without a second POST", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => ({
    text: async () => { throw new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }); },
  }));
  await assert.rejects(initiateMobileMoneyPayment(input), (err) => {
    assert.equal(err.message, "FLEXPAY_UNREACHABLE");
    assert.match(err.details, /débité/);
    return true;
  });
  assert.equal(network.mock.callCount(), 1);
});

test("HTTP authentication failures give actionable details without exposing provider data", async () => {
  for (const status of [401, 403]) {
    globalThis.fetch = async () => new Response(JSON.stringify({ token: "private-provider-data" }), { status });
    await assert.rejects(initiateMobileMoneyPayment(input), (error) => {
      const response = paymentErrorResponse(error);
      assert.equal(response.statusCode, 502);
      assert.equal(response.body.error, `FLEXPAY_HTTP_${status}`);
      assert.match(response.body.details, /authentification/);
      assert.ok(!JSON.stringify(response).includes("private-provider-data"));
      return true;
    });
  }
});

test("timeouts ask users to check an existing payment before retrying", async () => {
  globalThis.fetch = async () => { throw new DOMException("Aborted", "AbortError"); };
  await assert.rejects(initiateMobileMoneyPayment(input), (error) => {
    const response = paymentErrorResponse(error);
    assert.equal(response.statusCode, 504);
    assert.equal(response.body.error, "FLEXPAY_TIMEOUT");
    assert.match(response.body.details, /transaction deja en cours/);
    return true;
  });
});

test("connection failures become explicit payment service errors", async () => {
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(initiateMobileMoneyPayment(input), (error) => {
    const response = paymentErrorResponse(error);
    assert.equal(response.statusCode, 502);
    assert.equal(response.body.error, "FLEXPAY_UNREACHABLE");
    return true;
  });
});

test("FlexPaie pending, refund and cancellation statuses do not grant access", async (t) => {
  let status;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const orderNumber = "test-status-" + status;
    if (options.method === "POST") {
      assert.equal(url, "https://corporateapi.flexpay.cd/api/rest/v1/paymentService");
      return Response.json({ code: "0", orderNumber });
    }
    return Response.json({ code: "0", transaction: { orderNumber, status, amount: "3", currency: "USD" } });
  });
  for (status of [1, 2, 3, 4, 5]) {
    const payment = await initiateMobileMoneyPayment(input);
    assert.equal((await refreshPaymentStatus(payment.orderNumber)).status, status === 2 ? "pending" : "failed");
  }
});

test("an unknown transaction is checked again and can become paid", async () => {
  const replies = [
    { code: "0", orderNumber: "test-recover-unknown" },
    { code: "1", message: "Aucune transaction trouvee", transaction: null },
    { code: "0", transaction: { orderNumber: "test-recover-unknown", status: "0", amount: "3", currency: "USD" } },
  ];
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    if (calls === 0) replies[2].transaction.reference = JSON.parse(options.body).reference;
    assert.ok(calls < replies.length, "Unexpected network call");
    return new Response(JSON.stringify(replies[calls++]), { status: 200 });
  };
  const payment = await initiateMobileMoneyPayment(input);
  assert.equal(payment.status, "pending");
  assert.equal((await getPaymentStatus(payment.orderNumber)).status, "unknown");
  assert.equal((await getPaymentStatus(payment.orderNumber)).status, "paid");
  assert.equal(calls, 3);
  assert.equal((await getPaymentStatus(payment.orderNumber)).status, "paid");
  assert.equal(calls, 3, "Confirmed payments should not be polled again");
});
