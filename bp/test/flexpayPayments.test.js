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
const { initiateMobileMoneyPayment, getPaymentStatus, paymentErrorResponse } =
  await import("../core/flexpayPayments.js");
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  await fs.rm(dataDir, { recursive: true, force: true });
});

const input = { documentType: "businessplan", phone: "0997123456" };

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

test("an unknown transaction is checked again and can become paid", async () => {
  const replies = [
    { code: "0", orderNumber: "test-recover-unknown" },
    { code: "1", message: "Aucune transaction trouvee", transaction: null },
    { code: "0", transaction: { status: "0", amount: "3", currency: "USD" } },
  ];
  let calls = 0;
  globalThis.fetch = async () => {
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
