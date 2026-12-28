// bp/routes/payments.js
import express from "express";
import {
  getPaymentConfig,
  normalizeDocumentType,
  getOwnedPaymentStatus,
  handleFlexPayCallback,
  initiateMobileMoneyPayment,
  initiateCardPayment,
  paymentErrorResponse,
  recoverPaymentByPhone,
} from "../core/flexpayPayments.js";

import { paymentIdentity, requirePaymentIdentity } from "../core/paymentIdentity.js";
import { readPaymentClaim } from "../core/paymentClaims.js";

const router = express.Router();
router.use(["/mobile-money", "/card", "/recover", "/status"], requirePaymentIdentity);

router.get("/health", async (_req, res) => {
  const config = getPaymentConfig();
  let storageReady = false;
  if (config.configured) {
    try { await readPaymentClaim("__readiness__"); storageReady = true; } catch { /* no secret details */ }
  }
  return res.json({
    ok: true,
    module: "payments",
    provider: "flexpay",
    configured: config.configured,
    storageReady,
    requiresPayment: config.requiresPayment,
  });
});

router.get("/config", (_req, res) => {
  res.set("Cache-Control", "no-store");
  const config = getPaymentConfig();
  // Never expose provider credentials to the browser.
  return res.json({
    ok: true,
    provider: config.provider,
    enabled: config.enabled,
    configured: config.configured,
    requiresPayment: config.requiresPayment,
    currency: config.currency,
    methods: config.methods,
    documents: config.documents,
    missing: config.configured ? undefined : config.missing,
  });
});

// A stale browser must refresh its quote before starting a higher debit.
router.post(["/mobile-money", "/card"], (req, res, next) => {
  const type = normalizeDocumentType(req.body?.documentType);
  const products = getPaymentConfig().documents;
  if (!Object.hasOwn(products, type)) return res.status(400).json({ error: "INVALID_DOCUMENT_TYPE" });
  const price = products[type];
  if (type !== "businessplan_pack" &&
      (req.body.expectedAmount !== price.amount || req.body.expectedCurrency !== price.currency)) {
    return res.status(409).json({ ok: false, error: "PRICE_CHANGED",
      details: "Tarif mis à jour. Actualisez la page pour voir le prix avant de payer. Aucun paiement lancé." });
  }
  next();
});

router.post("/mobile-money", async (req, res) => {
  try {
    const payment = await initiateMobileMoneyPayment({
      documentType: req.body?.documentType,
      phone: req.body?.phone,
      customerName: req.body?.customerName,
      customerEmail: req.body?.customerEmail,
      ...paymentIdentity(req),
    });

    return res.status(202).json({
      ok: true,
      payment,
      message: "Transaction Mobile Money envoyee. Valide le push sur le telephone.",
    });
  } catch (error) {
    console.error("[PAYMENTS] mobile money init failed", String(error?.message || error));
    const out = paymentErrorResponse(error);
    return res.status(out.statusCode).json(out.body);
  }
});

router.post("/recover", async (req, res) => {
  try {
    const payment = await recoverPaymentByPhone({
      documentType: req.body?.documentType,
      phone: req.body?.phone,
      ...paymentIdentity(req),
    });
    if (!payment) {
      return res.status(404).json({
        ok: false,
        error: "PAYMENT_RECOVERY_NOT_FOUND",
        details: "Aucun paiement confirme et non utilise n'a ete trouve pour votre compte. Pour un document deja lance mais indisponible, contactez le support sans repayer.",
      });
    }
    return res.json({ ok: true, payment });
  } catch (error) {
    console.error("[PAYMENTS] recovery failed", String(error?.message || error));
    const out = paymentErrorResponse(error);
    return res.status(out.statusCode).json(out.body);
  }
});

router.post("/card", async (req, res) => {
  try {
    const payment = await initiateCardPayment({ documentType: req.body?.documentType, ...paymentIdentity(req) });
    return res.status(202).json({ ok: true, payment });
  } catch (error) {
    console.error("[PAYMENTS] card init failed", String(error?.message || error));
    const out = paymentErrorResponse(error);
    return res.status(out.statusCode).json(out.body);
  }
});

router.get("/status/:orderNumber", async (req, res) => {
  try {
    const payment = await getOwnedPaymentStatus(req, req.params.orderNumber);
    if (!payment) return res.status(404).json({ ok: false, error: "PAYMENT_NOT_FOUND" });
    return res.json({ ok: true, payment });
  } catch (error) {
    console.error("[PAYMENTS] status check failed", String(error?.message || error));
    const out = paymentErrorResponse(error);
    return res.status(out.statusCode).json(out.body);
  }
});

router.post("/flexpay/callback", async (req, res) => {
  try {
    await handleFlexPayCallback(req.body || {});
    return res.json({ ok: true });
  } catch (error) {
    console.error("[PAYMENTS] callback failed", String(error?.message || error));
    const out = paymentErrorResponse(error);
    return res.status(out.statusCode).json(out.body);
  }
});

export default router;
