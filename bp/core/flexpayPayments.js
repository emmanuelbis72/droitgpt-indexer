// bp/core/flexpayPayments.js
import crypto from "node:crypto";
import { paymentIdentity } from "./paymentIdentity.js";
import { readPaymentClaim, reservePaymentClaim, releasePaymentClaim } from "./paymentClaims.js";
import { getJob, putJob } from "./jobStore.js";
import { normalizeQdrantBaseUrl, qdrantUrlErrorHint } from "./qdrantUrl.js";
import { paymentCollections, paymentMongoConfigured } from "./paymentMongo.js";

const PAYMENT_NAMESPACE = "payments";
const DEFAULT_PAYMENT_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days
const QDRANT_PAYMENT_COLLECTION = process.env.QDRANT_PAYMENTS_COLLECTION || "droitgpt_payments";
const QDRANT_VECTOR_SIZE = 4;

const DOCUMENTS = {
  legal_document: { label: "Document juridique", envBase: "PAYMENT_PRICE_LEGAL_DOCUMENT", prefix: "LEGAL" },
  funding_application: { label: "Brouillon de candidature", envBase: "PAYMENT_PRICE_FUNDING_APPLICATION", prefix: "CAND" },
  businessplan: {
    label: "Plan d'affaires Premium",
    envBase: "PAYMENT_PRICE_BUSINESSPLAN",
    prefix: "BP",
  },
  memoire: {
    label: "Memoire de licence",
    envBase: "PAYMENT_PRICE_MEMOIRE",
    prefix: "MEM",
  },
  ngo_project: {
    label: "Projet ONG Premium",
    envBase: "PAYMENT_PRICE_NGO_PROJECT",
    prefix: "ONG",
  },
  grants_management: {
    label: "Gestion de subventions IA",
    envBase: "PAYMENT_PRICE_GRANTS_MANAGEMENT",
    prefix: "GRANTS",
  },
  excel_app: {
    label: "Progiciel Excel IA",
    envBase: "PAYMENT_PRICE_EXCEL_APP",
    prefix: "EXCEL",
  },
  businessplan_pack: {
    label: "Lot de plans d'affaires prêts à adapter",
    envBase: "PAYMENT_PRICE_BUSINESSPLAN_PACK",
    prefix: "BPPACK",
  },
};

let qdrantInitPromise = null;
let qdrantDisabled = false;
const PAYMENT_MEM = new Map();

function envBool(name, fallback = false) {
  const value = process.env[name];
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function clean(value, max = 500) {
  return String(value || "").replace(/\u0000/g, "").trim().slice(0, max);
}

function getPaymentTtlMs() {
  return Math.max(1000 * 60 * 15, Number(process.env.FLEXPAY_PAYMENT_TTL_MS || DEFAULT_PAYMENT_TTL_MS));
}

function nowIso() {
  return new Date().toISOString();
}

export function normalizeDocumentType(value) {
  const raw = String(value || "").trim().toLowerCase();
  const aliases = {
    bp: "businessplan",
    business_plan: "businessplan",
    businessplan_rewrite: "businessplan",
    licence_memoire: "memoire",
    licence: "memoire",
    academic: "memoire",
    ngo: "ngo_project",
    ong: "ngo_project",
    project_ong: "ngo_project",
    grants: "grants_management",
    excel: "excel_app",
    excel_app: "excel_app",
    spreadsheet: "excel_app",
    pack_bp: "businessplan_pack",
    bp_pack: "businessplan_pack",
    business_plan_pack: "businessplan_pack",
    businessplan_pack: "businessplan_pack",
    businessplans_pack: "businessplan_pack",
  };
  const normalized = aliases[raw] || raw;
  return DOCUMENTS[normalized] ? normalized : "";
}

function getCurrency() {
  const currency = clean(process.env.FLEXPAY_CURRENCY || "USD", 8).toUpperCase();
  return ["CDF", "USD"].includes(currency) ? currency : "CDF";
}

function readPrice(documentType) {
  const doc = DOCUMENTS[documentType];
  if (!doc) return null;
  const currency = getCurrency();
  const candidates = [
    `${doc.envBase}_${currency}`,
    doc.envBase,
    `PAYMENT_PRICE_${documentType.toUpperCase()}_${currency}`,
    `PAYMENT_PRICE_${documentType.toUpperCase()}`,
  ];

  for (const key of candidates) {
    const raw = process.env[key];
    if (raw == null || raw === "") continue;
    const amount = Number(String(raw).replace(/,/g, "."));
    if (Number.isFinite(amount) && amount > 0) return { amount, currency, envKey: key };
  }

  if (currency === "USD" && documentType === "businessplan_pack") {
    return { amount: 20, currency, envKey: "PAYMENT_PRICE_BUSINESSPLAN_PACK_USD" };
  }
  const defaultRaw =
    process.env[`PAYMENT_DEFAULT_PRICE_${currency}`] ||
    process.env.PAYMENT_DEFAULT_PRICE ||
    (currency === "USD" ? "5" : "");
  const defaultAmount = Number(String(defaultRaw).replace(/,/g, "."));
  if (Number.isFinite(defaultAmount) && defaultAmount > 0) {
    return { amount: defaultAmount, currency, envKey: "PAYMENT_DEFAULT_PRICE" };
  }

  return null;
}

function getPublicApiBase() {
  const raw =
    process.env.FLEXPAY_PUBLIC_API_BASE ||
    process.env.PUBLIC_API_BASE ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.API_BASE_URL ||
    "";
  const base = String(raw || "").trim().replace(/\/$/, "");
  return /^https?:\/\//i.test(base) ? base : "";
}

function getCallbackUrl() {
  const explicit = clean(process.env.FLEXPAY_CALLBACK_URL || "", 1000);
  if (explicit) return explicit;
  const base = getPublicApiBase();
  return base ? `${base}/payments/flexpay/callback` : "";
}

function normalizeBearer(token) {
  const value = String(token || "").trim().replace(/^bearer\s*/i, "").replace(/\s+/g, "");
  if (!value) return "";
  return `Bearer ${value}`;
}

function getToken() {
  return normalizeBearer(process.env.FLEXPAY_TOKEN || process.env.FLEXPAIE_TOKEN || "");
}

function getMobileUrl() {
  return clean(process.env.FLEXPAY_MOBILE_URL || "https://corporateapi.flexpay.cd/api/rest/v1/paymentService", 1000);
}

function getCheckBaseUrl() {
  return clean(process.env.FLEXPAY_CHECK_URL || "https://apicheck.flexpaie.com/api/rest/v1/check", 1000);
}

function getCardUrl() {
  return clean(process.env.FLEXPAY_CARD_URL || getMobileUrl(), 1000);
}

function getCardReturnBase() {
  const raw = process.env.FLEXPAY_CARD_RETURN_URL || "https://www.droitgpt.com/payments/return";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return "";
    return url.href;
  } catch { return ""; }
}

function cardReturnUrl(documentType, reference, outcome) {
  const url = new URL(getCardReturnBase());
  url.searchParams.set("documentType", documentType);
  url.searchParams.set("reference", reference);
  url.searchParams.set("outcome", outcome);
  return url.href;
}

function validateCheckoutUrl(raw) {
  try {
    const url = new URL(raw);
    // FlexPaie can redirect to its bank's hosted checkout (3-D Secure).
    // Never accept scripts, cleartext URLs, credentials, or URLs from the buyer.
    if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* fail closed */ }
  throw Object.assign(new Error("FLEXPAY_INVALID_CHECKOUT_URL"), { statusCode: 502 });
}

function buildCheckUrl(orderNumber) {
  const base = getCheckBaseUrl();
  const encoded = encodeURIComponent(orderNumber);
  if (base.includes("ORDER_NUMBER_A_REMPLACER")) return base.replace("ORDER_NUMBER_A_REMPLACER", encoded);
  if (/\/check\/[^/]+$/i.test(base)) return base.replace(/\/check\/[^/]+$/i, `/check/${encoded}`);
  return `${base.replace(/\/$/, "")}/${encoded}`;
}

function getMerchant() {
  return clean(process.env.FLEXPAY_MERCHANT || process.env.FLEXPAIE_MERCHANT || "", 80);
}

function isFlexPayEnabled() {
  return envBool("FLEXPAY_ENABLED", true);
}

export function isPaymentRequired() {
  return process.env.NODE_ENV === "production" || Boolean(process.env.RENDER) || envBool("FLEXPAY_PAYMENT_REQUIRED", true);
}

export function getPaymentConfig() {
  const token = getToken();
  const merchant = getMerchant();
  const callbackUrl = getCallbackUrl();
  const enabled = isFlexPayEnabled();
  const authConfigured = Boolean(process.env.JWT_ACCESS_SECRET || process.env.AUTH_JWT_SECRET);
  const claimsConfigured = !(process.env.NODE_ENV === "production" || process.env.RENDER) || Boolean(process.env.REDIS_URL) || paymentMongoConfigured();
  const configured = Boolean(enabled && token && merchant && getMobileUrl() && getCheckBaseUrl() && callbackUrl && authConfigured && claimsConfigured);
  const currency = getCurrency();

  const documents = Object.entries(DOCUMENTS).reduce((acc, [key, doc]) => {
    const price = readPrice(key);
    acc[key] = {
      label: doc.label,
      amount: price?.amount || null,
      currency,
      configured: Boolean(price?.amount),
    };
    return acc;
  }, {});

  return {
    ok: true,
    provider: "flexpay",
    enabled,
    configured,
    requiresPayment: isPaymentRequired(),
    currency,
    methods: { mobileMoney: configured, card: configured && envBool("FLEXPAY_CARD_ENABLED", false) && Boolean(getCardUrl() && getCardReturnBase()) },
    documents,
    missing: {
      token: !token,
      merchant: !merchant,
      callbackUrl: !callbackUrl,
      mobileUrl: !getMobileUrl(),
      checkUrl: !getCheckBaseUrl(),
      auth: !authConfigured,
      paymentClaims: !claimsConfigured,
    },
  };
}

function assertFlexPayReady() {
  const config = getPaymentConfig();
  if (!config.enabled) throw Object.assign(new Error("FLEXPAY_DISABLED"), { statusCode: 503 });
  if (!config.configured) throw Object.assign(new Error("FLEXPAY_NOT_CONFIGURED"), { statusCode: 503, config });
}

function normalizePhone(phone) {
  let value = String(phone || "").trim().replace(/[\s().-]/g, "");
  if (value.startsWith("+")) value = value.slice(1);
  value = value.replace(/\D/g, "");
  if (value.startsWith("0") && value.length === 10) value = `243${value.slice(1)}`;
  if (!value.startsWith("243") && value.length === 9) value = `243${value}`;
  if (!/^243\d{9}$/.test(value)) {
    throw Object.assign(new Error("INVALID_PHONE"), {
      statusCode: 400,
      details: "Numero requis au format RDC: 243XXXXXXXXX ou 0XXXXXXXXX.",
    });
  }
  return value;
}

function makeReference(documentType) {
  const doc = DOCUMENTS[documentType] || DOCUMENTS.businessplan;
  const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `DGPT-${doc.prefix}-${Date.now()}-${suffix}`;
}

function inferDocumentTypeFromReference(reference) {
  const ref = String(reference || "").toUpperCase();
  if (ref.includes("-BP-")) return "businessplan";
  if (ref.includes("-MEM-")) return "memoire";
  if (ref.includes("-ONG-")) return "ngo_project";
  if (ref.includes("-GRANTS-")) return "grants_management";
  if (ref.includes("-EXCEL-")) return "excel_app";
  if (ref.includes("-BPPACK-")) return "businessplan_pack";
  return "";
}

function publicPayment(record) {
  if (!record) return null;
  return {
    orderNumber: record.orderNumber || null,
    reference: record.reference || null,
    documentType: record.documentType || null,
    status: record.status || "unknown",
    verificationRequired: Boolean(record.amountMismatch),
    amount: record.amount || null,
    currency: record.currency || null,
    provider: "flexpay",
    method: record.method || "mobile_money",
    checkoutUrl: ["pending", "unknown"].includes(record.status) && record.method === "card" && !record.consumedAt ? record.checkoutUrl || null : null,
    message: record.message || null,
    paidAt: record.paidAt || null,
    consumedAt: record.consumedAt || null,
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null,
  };
}

function paymentRecoverySort(a, b) {
  return String(b?.updatedAt || b?.paidAt || b?.createdAt || "").localeCompare(
    String(a?.updatedAt || a?.paidAt || a?.createdAt || "")
  );
}

function paymentOwnerMatches(record = {}, input = {}) {
  // Legacy unbound orders require manual support, never ownership by phone alone.
  if (record.userKey?.startsWith("user:")) return record.userKey === input.userKey;
  if (record.userId) return record.userId === input.userId;
  return false;
}

export async function getOwnedPaymentStatus(req, orderNumber) {
  const identity = paymentIdentity(req);
  const record = await getStoredPayment(orderNumber);
  if (!record || !paymentOwnerMatches(record, identity)) {
    throw Object.assign(new Error("PAYMENT_NOT_FOUND"), { statusCode: 404 });
  }
  const payment = await getPaymentStatus(orderNumber, { refreshFailed: true });
  const claim = await readPaymentClaim(orderNumber);
  return claim && payment ? { ...payment, consumedAt: payment.consumedAt || claim.createdAt } : payment;
}

async function flexFetchJson(operation, url, options = {}) {
  const endpoint = URL.parse(url);
  if (endpoint?.protocol !== "https:" || endpoint.username || endpoint.password) {
    throw Object.assign(new Error("FLEXPAY_INVALID_ENDPOINT"), {
      statusCode: 503,
      details: "Service de paiement indisponible. Contactez le support DroitGPT.",
    });
  }
  const timeoutMs = Math.max(5000, Number(process.env.FLEXPAY_TIMEOUT_MS || 20000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, redirect: "error", signal: controller.signal });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const err = new Error(`FLEXPAY_HTTP_${response.status}`);
      err.statusCode = 502;
      err.providerStatus = response.status;
      err.providerBody = json || text;
      // Keep raw provider responses server-side: they may contain sensitive data.
      err.details = [401, 403].includes(response.status)
        ? "FlexPay refuse l'authentification du serveur. L'administrateur doit verifier les identifiants et les autorisations du compte marchand."
        : "Le service de paiement FlexPay est indisponible ou a refuse la requete. Veuillez reessayer plus tard.";
      throw err;
    }
    return json || { raw: text };
  } catch (error) {
    const cause = error?.cause?.code;
    if (error?.name === "AbortError" || cause === "UND_ERR_CONNECT_TIMEOUT" || cause === "ETIMEDOUT") {
      const err = new Error("FLEXPAY_TIMEOUT");
      err.statusCode = 504;
      err.details = "FlexPay n'a pas repondu a temps. Verifiez toute transaction deja en cours avant de lancer un nouveau paiement.";
      throw err;
    }
    if (error instanceof TypeError && (error.message === "fetch failed" || error.message === "terminated")) {
      // Never log the URL path (order number), request body or raw provider error.
      const dns = cause === "ENOTFOUND" || cause === "EAI_AGAIN";
      const reason = dns || ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID"].includes(cause) ? cause : "NETWORK";
      console.warn("[PAYMENTS] FlexPaie network failure", { operation, host: endpoint.hostname, reason });
      if (dns) {
        throw Object.assign(new Error("FLEXPAY_DNS_UNAVAILABLE"), {
          statusCode: 503,
          details: operation === "check"
            ? "Vérification du paiement indisponible. Conservez votre référence et ne payez pas une deuxième fois."
            : "Service FlexPaie momentanément indisponible. Cette demande n’a pas pu être envoyée. Réessayez plus tard.",
        });
      }
      throw Object.assign(new Error("FLEXPAY_UNREACHABLE"), {
        statusCode: 502,
        details: "Connexion à FlexPaie interrompue. Vérifiez si vous avez été débité avant de relancer un paiement.",
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function statusFromProviderPayload(payload = {}) {
  const tx = payload?.transaction || {};
  const txStatus = String(tx.status ?? "").trim();
  const code = String(payload.code ?? "").trim();

  if (code === "0" && txStatus === "0") return "paid";
  if (["1", "3", "4", "5"].includes(txStatus)) return "failed";
  if (["failed", "fail", "cancelled", "canceled", "declined"].includes(String(payload.status || "").toLowerCase())) {
    return "failed";
  }
  if (code && code !== "0" && !txStatus) return "unknown";
  return "pending";
}

function statusFromCallback(payload = {}) {
  const code = String(payload.code ?? "").trim();
  if (code === "0") return "paid";
  if (code) return "failed";
  return "unknown";
}

function deterministicUuid(value) {
  const hash = crypto.createHash("sha1").update(String(value || "")).digest("hex");
  const chars = hash.slice(0, 32).split("");
  chars[12] = "5";
  chars[16] = ((parseInt(chars[16], 16) & 0x3) | 0x8).toString(16);
  return `${chars.slice(0, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}-${chars.slice(16, 20).join("")}-${chars.slice(20, 32).join("")}`;
}

function paymentPointId(orderNumber) {
  return deterministicUuid(`flexpay:${orderNumber}`);
}

function paymentVector(record = {}) {
  const statusScore = record.status === "paid" ? 1 : record.status === "failed" ? -1 : 0;
  const docScore = Object.keys(DOCUMENTS).indexOf(record.documentType) + 1;
  const amountScore = Math.min(1, Number(record.amount || 0) / 1000000);
  return [1, amountScore || 0, statusScore, Math.max(0, docScore) / 10];
}

function isQdrantConfigured() {
  return Boolean(process.env.QDRANT_URL) && !envBool("FLEXPAY_DISABLE_QDRANT_STORE", false) && !qdrantDisabled;
}

async function qdrantFetch(pathname, options = {}) {
  const base = normalizeQdrantBaseUrl();
  const timeoutMs = Math.max(5000, Number(process.env.QDRANT_TIMEOUT_MS || 15000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${base}${pathname}`, {
      ...options,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(process.env.QDRANT_API_KEY ? { "api-key": process.env.QDRANT_API_KEY } : {}),
        ...(options.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function throwQdrantError(response, message) {
  const text = await response.text().catch(() => "");
  const hint = qdrantUrlErrorHint(text);
  throw new Error(`${message}: ${response.status} ${text.slice(0, 300)}${hint}`);
}

async function ensureQdrantPaymentsCollection() {
  if (!isQdrantConfigured()) return false;
  if (!qdrantInitPromise) {
    qdrantInitPromise = (async () => {
      const name = encodeURIComponent(QDRANT_PAYMENT_COLLECTION);
      const existing = await qdrantFetch(`/collections/${name}`, { method: "GET" });
      if (existing.ok) return true;
      if (existing.status !== 404) await throwQdrantError(existing, "Qdrant payment collection check failed");
      const created = await qdrantFetch(`/collections/${name}`, {
        method: "PUT",
        body: JSON.stringify({ vectors: { size: QDRANT_VECTOR_SIZE, distance: "Cosine" } }),
      });
      if (!created.ok) await throwQdrantError(created, "Qdrant payment collection create failed");
      return true;
    })().catch((error) => {
      qdrantDisabled = true;
      console.warn("[PAYMENTS] Qdrant store disabled, falling back to jobStore:", String(error?.message || error));
      return false;
    });
  }
  return qdrantInitPromise;
}

async function qdrantGetPayment(orderNumber) {
  if (!orderNumber || !(await ensureQdrantPaymentsCollection())) return null;
  const response = await qdrantFetch(`/collections/${encodeURIComponent(QDRANT_PAYMENT_COLLECTION)}/points`, {
    method: "POST",
    body: JSON.stringify({ ids: [paymentPointId(orderNumber)], with_payload: true, with_vector: false }),
  });
  if (!response.ok) await throwQdrantError(response, "Qdrant payment retrieve failed");
  const json = await response.json();
  return json?.result?.[0]?.payload?.record || null;
}

async function qdrantScrollPayments(limit = 1000) {
  if (!(await ensureQdrantPaymentsCollection())) return [];
  const out = [];
  let offset = null;
  while (out.length < limit) {
    const response = await qdrantFetch(`/collections/${encodeURIComponent(QDRANT_PAYMENT_COLLECTION)}/points/scroll`, {
      method: "POST",
      body: JSON.stringify({
        limit: Math.min(256, limit - out.length),
        with_payload: true,
        with_vector: false,
        ...(offset ? { offset } : {}),
      }),
    });
    if (!response.ok) await throwQdrantError(response, "Qdrant payment scroll failed");
    const json = await response.json();
    const points = Array.isArray(json?.result?.points) ? json.result.points : [];
    out.push(...points);
    offset = json?.result?.next_page_offset || null;
    if (!offset || !points.length) break;
  }
  return out.map((point) => point?.payload?.record).filter(Boolean);
}

async function qdrantSavePayment(record) {
  if (!record?.orderNumber || !(await ensureQdrantPaymentsCollection())) return false;
  const response = await qdrantFetch(`/collections/${encodeURIComponent(QDRANT_PAYMENT_COLLECTION)}/points?wait=true`, {
    method: "PUT",
    body: JSON.stringify({
      points: [
        {
          id: paymentPointId(record.orderNumber),
          vector: paymentVector(record),
          payload: { recordKind: "payment", orderNumber: record.orderNumber, reference: record.reference, record },
        },
      ],
    }),
  });
  if (!response.ok) await throwQdrantError(response, "Qdrant payment upsert failed");
  return true;
}

async function getStoredPayment(orderNumber) {
  const id = clean(orderNumber, 120);
  if (!id) return null;

  const mongo = await paymentCollections();
  if (mongo) {
    const row = await mongo.payments.findOne({ _id: id });
    if (row) return row.record;
  }

  if (isQdrantConfigured()) {
    try {
      const q = await qdrantGetPayment(id);
      if (q) return q;
    } catch (error) {
      qdrantDisabled = true;
      console.warn("[PAYMENTS] Qdrant read failed, falling back to jobStore:", String(error?.message || error));
    }
  }

  return getJob(id, { namespace: PAYMENT_NAMESPACE });
}

async function savePayment(record) {
  const next = { ...record, updatedAt: nowIso() };
  const mongo = await paymentCollections();
  if (mongo) {
    await mongo.payments.updateOne({ _id: next.orderNumber }, { $set: { record: next } }, { upsert: true });
    PAYMENT_MEM.set(next.orderNumber, next);
    return next;
  }
  if (next.orderNumber) PAYMENT_MEM.set(next.orderNumber, next);
  if (isQdrantConfigured()) {
    try {
      const saved = await qdrantSavePayment(next);
      if (saved) return next;
    } catch (error) {
      qdrantDisabled = true;
      console.warn("[PAYMENTS] Qdrant write failed, falling back to jobStore:", String(error?.message || error));
    }
  }

  await putJob({ id: next.orderNumber, ...next }, { ttlMs: getPaymentTtlMs(), namespace: PAYMENT_NAMESPACE });
  return next;
}

async function patchStoredPayment(orderNumber, patch = {}) {
  const current = (await getStoredPayment(orderNumber)) || { orderNumber, createdAt: nowIso() };
  const next = { ...current, ...patch, orderNumber, updatedAt: nowIso() };
  return savePayment(next);
}

// FlexPaie Payment Service 2.1: both channels use Bearer auth and the same JSON contract.
function sendPaymentRequest(method, { reference, price, phone, documentType }) {
  const card = method === "card";
  const channel = card ? {
    type: "2",
    approve_url: cardReturnUrl(documentType, reference, "approved"),
    cancel_url: cardReturnUrl(documentType, reference, "cancelled"),
    decline_url: cardReturnUrl(documentType, reference, "declined"),
  } : { type: "1", phone };
  return flexFetchJson(method, card ? getCardUrl() : getMobileUrl(), {
    method: "POST",
    headers: { Authorization: getToken(), "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      merchant: getMerchant(), reference, amount: String(price.amount), currency: price.currency,
      callback_url: getCallbackUrl(), ...channel,
    }),
  });
}

export async function initiateMobileMoneyPayment(input = {}) {
  assertFlexPayReady();
  // Do not request money if the service cannot safely reserve its eventual use.
  await readPaymentClaim("__readiness__");

  const documentType = normalizeDocumentType(input.documentType);
  if (!documentType) {
    throw Object.assign(new Error("INVALID_DOCUMENT_TYPE"), { statusCode: 400 });
  }

  const price = readPrice(documentType);
  if (!price) {
    throw Object.assign(new Error("PRICE_NOT_CONFIGURED"), {
      statusCode: 503,
      details: `Configure ${DOCUMENTS[documentType].envBase}_${getCurrency()} sur Render.`,
    });
  }

  const phone = normalizePhone(input.phone);
  const reference = makeReference(documentType);
  const provider = await sendPaymentRequest("mobile-money", { reference, price, phone, documentType });

  if (String(provider?.code ?? "") !== "0") {
    throw Object.assign(new Error("FLEXPAY_INIT_FAILED"), {
      statusCode: 502, details: "Demande Mobile Money non acceptée par FlexPaie. Vérifiez le numéro ou contactez le support.",
    });
  }

  const orderNumber = clean(provider?.orderNumber || provider?.order_number || "", 120);
  if (!orderNumber) {
    throw Object.assign(new Error("FLEXPAY_ORDER_NUMBER_MISSING"), { statusCode: 502, provider });
  }

  const now = nowIso();
  const record = await savePayment({
    orderNumber,
    reference,
    documentType,
    phone,
    customerName: clean(input.customerName, 160),
    customerEmail: clean(input.customerEmail, 260).toLowerCase(),
    userEmail: clean(input.userEmail, 260).toLowerCase(),
    userId: clean(input.userId, 160),
    userKey: clean(input.userKey, 260),
    priceVersion: 2,
    amount: price.amount,
    currency: price.currency,
    provider: "flexpay",
    method: "mobile_money",
    status: "pending",
    message: clean(provider?.message || "Transaction envoyee.", 500),
    createdAt: now,
    updatedAt: now,
    rawInit: provider,
  });

  return publicPayment(record);
}

export async function initiateCardPayment(input = {}) {
  assertFlexPayReady();
  if (!getPaymentConfig().methods.card) throw Object.assign(new Error("FLEXPAY_CARD_NOT_CONFIGURED"), { statusCode: 503 });
  await readPaymentClaim("__readiness__");
  const documentType = normalizeDocumentType(input.documentType);
  if (!documentType) throw Object.assign(new Error("INVALID_DOCUMENT_TYPE"), { statusCode: 400 });
  const price = readPrice(documentType);
  if (!price) throw Object.assign(new Error("PRICE_NOT_CONFIGURED"), { statusCode: 503 });
  const reference = makeReference(documentType);
  const provider = await sendPaymentRequest("card", { reference, price, documentType });
  if (String(provider?.code ?? "") !== "0") {
    throw Object.assign(new Error("FLEXPAY_CARD_INIT_FAILED"), {
      statusCode: 502, details: "FlexPaie a refuse de creer la page de paiement par carte. Veuillez reessayer ou contacter le support.",
    });
  }
  const orderNumber = clean(provider.orderNumber, 120);
  if (!orderNumber) throw Object.assign(new Error("FLEXPAY_ORDER_NUMBER_MISSING"), { statusCode: 502 });
  const checkoutUrl = validateCheckoutUrl(provider.url);
  const record = await savePayment({
    orderNumber, reference, documentType, priceVersion: 2, amount: price.amount, currency: price.currency,
    userId: clean(input.userId, 160), userKey: clean(input.userKey, 260), userEmail: clean(input.userEmail, 260).toLowerCase(),
    provider: "flexpay", method: "card", status: "pending", checkoutUrl,
    message: "Finalisez le paiement sur la page securisee FlexPaie.", createdAt: nowIso(),
  });
  return publicPayment(record);
}

async function findStoredPaymentRecords({ phone, documentType, limit = 1500 } = {}) {
  const normalizedType = normalizeDocumentType(documentType);
  const rows = [...PAYMENT_MEM.values()];
  const mongo = await paymentCollections();
  if (mongo) {
    const filter = {};
    if (phone) filter["record.phone"] = phone;
    if (normalizedType) filter["record.documentType"] = normalizedType;
    rows.push(...(await mongo.payments.find(filter).sort({ "record.updatedAt": -1 }).limit(limit).toArray()).map((row) => row.record));
  }
  if (isQdrantConfigured()) {
    try {
      rows.push(...(await qdrantScrollPayments(Math.max(100, Math.min(5000, Number(limit) || 1500)))));
    } catch (error) {
      console.warn("[PAYMENTS] payment recovery qdrant scan failed:", String(error?.message || error));
    }
  }

  const seen = new Set();
  return rows
    .filter((record) => {
      if (!record?.orderNumber || seen.has(record.orderNumber)) return false;
      seen.add(record.orderNumber);
      if (phone && record.phone !== phone) return false;
      if (normalizedType && normalizeDocumentType(record.documentType) !== normalizedType) return false;
      return true;
    })
    .sort(paymentRecoverySort);
}

export async function recoverPaymentByPhone(input = {}) {
  assertFlexPayReady();

  const phone = normalizePhone(input.phone);
  const documentType = normalizeDocumentType(input.documentType);
  if (!documentType) {
    throw Object.assign(new Error("INVALID_DOCUMENT_TYPE"), { statusCode: 400 });
  }

  const candidates = await findStoredPaymentRecords({
    phone,
    documentType,
    limit: input.limit || process.env.FLEXPAY_RECOVERY_SCAN_LIMIT || 1500,
  });

  for (const candidate of candidates.slice(0, 25)) {
    if (!paymentOwnerMatches(candidate, input)) continue;
    await getPaymentStatus(candidate.orderNumber).catch(() => null);
    const fullPayment = (await getStoredPayment(candidate.orderNumber)) || candidate;
    const paymentType = normalizeDocumentType(fullPayment.documentType);
    if (!paymentOwnerMatches(fullPayment, input)) continue;
    if (paymentType !== documentType || fullPayment.phone !== phone || fullPayment.status !== "paid") continue;
    const claim = await readPaymentClaim(fullPayment.orderNumber);
    if (!fullPayment.consumedAt && !claim) {
      return publicPayment(fullPayment);
    }
  }

  return null;
}

function checkTransactionIdentity(provider, current, id, paid) {
  const tx = provider.transaction || {};
  const reject = (field) => {
    throw Object.assign(new Error("FLEXPAY_TRANSACTION_MISMATCH"), { statusCode: 502, field });
  };
  if (!current || current.orderNumber !== id) reject("local_order");
  if (provider.orderNumber != null && provider.orderNumber !== id) reject("provider_order");
  if (provider.reference != null && provider.reference !== current.reference) reject("provider_reference");
  if (tx.merchant != null && tx.merchant !== getMerchant()) reject("merchant");

  // Mobile Money check can echo the FlexPaie order in reference instead of
  // returning both identifiers. Bind it to our authenticated initiation, never
  // to a callback or a client-supplied reference.
  if (!Object.hasOwn(tx, "orderNumber") && tx.reference === id) {
    const init = current.rawInit;
    if (current.method !== "mobile_money" || current.provider !== "flexpay" ||
        String(init?.code) !== "0" || (init.orderNumber ?? init.order_number) !== id ||
        !current.reference || current.reference === id) reject("init_order");
    return;
  }
  if ((paid || tx.orderNumber != null) && tx.orderNumber !== id) reject("order");
  if (current.reference && (paid || tx.reference != null) && tx.reference !== current.reference) reject("reference");
}

export async function refreshPaymentStatus(orderNumber) {
  assertFlexPayReady();
  const id = clean(orderNumber, 120);
  if (!id) throw Object.assign(new Error("ORDER_NUMBER_REQUIRED"), { statusCode: 400 });

  const current = await getStoredPayment(id);
  const provider = await flexFetchJson("check", buildCheckUrl(id), {
    method: "GET",
    headers: {
      Authorization: getToken(),
      Accept: "application/json",
    },
  });

  const tx = provider?.transaction || {};
  const providerStatus = statusFromProviderPayload(provider);
  checkTransactionIdentity(provider, current, id, providerStatus === "paid");
  const reference = current.reference || clean(tx.reference, 160);
  const documentType = current.documentType || inferDocumentTypeFromReference(reference);
  // Check.amount is the merchant's amount. amountCustomer may include operator fees.
  const amountMismatch = providerStatus === "paid" && (
    !["number", "string"].includes(typeof tx.amount) || !Number.isFinite(Number(tx.amount)) ||
    Number(tx.amount) <= 0 || Number(tx.amount) !== Number(current?.amount) ||
    clean(tx.currency, 8).toUpperCase() !== current?.currency
  );
  const nextStatus = amountMismatch ? "failed" : providerStatus;
  const paidAt = nextStatus === "paid" ? current?.paidAt || nowIso() : current?.paidAt || null;
  const failedAt = nextStatus === "failed" ? current?.failedAt || nowIso() : current?.failedAt || null;

  const record = await patchStoredPayment(id, {
    reference,
    documentType: documentType || current?.documentType || "unknown",
    status: nextStatus,
    amountMismatch,
    provider: "flexpay",
    message: clean(provider?.message || current?.message || "", 500),
    rawCheck: provider,
    lastCheckedAt: nowIso(),
    paidAt,
    failedAt,
  });

  return publicPayment(record);
}

export async function getPaymentStatus(orderNumber, { refreshFailed = false } = {}) {
  const id = clean(orderNumber, 120);
  if (!id) throw Object.assign(new Error("ORDER_NUMBER_REQUIRED"), { statusCode: 400 });

  let record = await getStoredPayment(id);
  if (!record) return null;

  if ((["pending", "unknown"].includes(record?.status) || (refreshFailed && record?.status === "failed")) && getPaymentConfig().configured) {
    try {
      return await refreshPaymentStatus(id);
    } catch (error) {
      if (error.message === "FLEXPAY_TRANSACTION_MISMATCH") {
        console.warn("[PAYMENTS] verification required:", error.field);
        return { ...publicPayment(record), verificationRequired: true, checkoutUrl: null };
      }
      console.warn("[PAYMENTS] status refresh failed:", String(error?.message || error));
    }
    record = await getStoredPayment(id);
  }

  return publicPayment(record);
}

export async function handleFlexPayCallback(payload = {}) {
  const orderNumber = clean(payload.orderNumber || payload.order_number || payload.order || "", 120);
  if (!orderNumber) throw Object.assign(new Error("ORDER_NUMBER_REQUIRED"), { statusCode: 400 });
  if (!(await getStoredPayment(orderNumber))) throw Object.assign(new Error("PAYMENT_NOT_FOUND"), { statusCode: 404 });

  console.log("[PAYMENTS] callback received");

  await patchStoredPayment(orderNumber, {
    rawCallback: payload,
    callbackAt: nowIso(),
    callbackStatus: statusFromCallback(payload),
  });

  try {
    return await refreshPaymentStatus(orderNumber);
  } catch (error) {
    console.warn("[PAYMENTS] callback verification failed:", String(error?.message || error));
    const current = await getStoredPayment(orderNumber);
    return publicPayment(current);
  }
}

function orderNumberFromRequest(req) {
  return clean(
    req?.headers?.["x-payment-order"] ||
      req?.headers?.["x-flexpay-order"] ||
      req?.body?.paymentOrderNumber ||
      req?.body?.payment?.orderNumber ||
      "",
    120
  );
}

export async function verifyPaidPaymentForRequest(req, documentType) {
  const normalizedType = normalizeDocumentType(documentType);
  let identity;
  try { identity = paymentIdentity(req); }
  catch (error) { return { ok: false, ...paymentErrorResponse(error) }; }
  if (!normalizedType) return { ok: false, statusCode: 400, body: { error: "INVALID_DOCUMENT_TYPE" } };
  if (!isPaymentRequired()) return { ok: true, required: false, orderNumber: null, payment: null };

  const config = getPaymentConfig();
  if (!config.configured) {
    return {
      ok: false,
      statusCode: 503,
      body: {
        ok: false,
        error: "PAYMENT_SYSTEM_NOT_CONFIGURED",
        details: "Le paiement est requis mais FlexPay n'est pas completement configure cote serveur.",
        missing: config.missing,
      },
    };
  }

  const orderNumber = orderNumberFromRequest(req);
  if (!orderNumber) {
    return {
      ok: false,
      statusCode: 402,
      body: {
        ok: false,
        error: "PAYMENT_REQUIRED",
        details: "Paiement requis avant la generation.",
        documentType: normalizedType,
      },
    };
  }

  const stored = await getStoredPayment(orderNumber);
  if (!stored || !paymentOwnerMatches(stored, identity)) {
    return { ok: false, statusCode: 403, body: { ok: false, error: "PAYMENT_FORBIDDEN", details: "Ce paiement n'appartient pas a votre compte." } };
  }
  const payment = await getPaymentStatus(orderNumber);
  const fullPayment = (await getStoredPayment(orderNumber)) || payment;
  if (!payment || !fullPayment) {
    return {
      ok: false,
      statusCode: 402,
      body: { ok: false, error: "PAYMENT_NOT_FOUND", details: "Transaction introuvable ou non verifiable.", orderNumber },
    };
  }

  const paymentType = normalizeDocumentType(fullPayment.documentType || payment.documentType);
  if (!paymentType) {
    return {
      ok: false,
      statusCode: 402,
      body: {
        ok: false,
        error: "PAYMENT_DOCUMENT_UNKNOWN",
        details: "La transaction est verifiee mais le type de document paye est introuvable.",
        orderNumber,
      },
    };
  }

  if (paymentType && normalizedType && paymentType !== normalizedType) {
    return {
      ok: false,
      statusCode: 402,
      body: {
        ok: false,
        error: "PAYMENT_DOCUMENT_MISMATCH",
        details: "Cette transaction ne correspond pas au document demande.",
        orderNumber,
        expected: normalizedType,
        actual: paymentType,
      },
    };
  }

  if (fullPayment.consumedAt) {
    return {
      ok: false,
      statusCode: 402,
      body: { ok: false, error: "PAYMENT_ALREADY_USED", details: "Cette transaction a deja ete utilisee.", orderNumber },
    };
  }

  if (fullPayment.amountMismatch) {
    return { ok: false, statusCode: 402, body: { ok: false, error: "PAYMENT_AMOUNT_MISMATCH", details: "Montant ou devise non conforme. Contactez le support avant de repayer." } };
  }
  if (fullPayment.status !== "paid") {
    return {
      ok: false,
      statusCode: 402,
      body: {
        ok: false,
        error: "PAYMENT_NOT_CONFIRMED",
        details: "Paiement non encore confirme par FlexPay.",
        orderNumber,
        status: fullPayment.status,
      },
    };
  }

  const price = readPrice(normalizedType);
  // Only honor the old rate for a matching server-side FlexPaie confirmation.
  const tx = fullPayment.rawCheck?.transaction;
  const legacy = price?.currency === "USD" && price.amount === 5 && normalizedType !== "businessplan_pack" &&
    Number(fullPayment.amount) === 3 && !fullPayment.priceVersion && fullPayment.provider === "flexpay" &&
    fullPayment.reference?.startsWith(`DGPT-${DOCUMENTS[normalizedType].prefix}-`) &&
    tx?.reference === fullPayment.reference && String(tx.orderNumber) === orderNumber &&
    Number(tx.amount) === 3 && tx.currency === "USD" && statusFromProviderPayload(fullPayment.rawCheck) === "paid";
  if (!price || (!legacy && Number(fullPayment.amount) !== price.amount) || fullPayment.currency !== price.currency) {
    return { ok: false, statusCode: 402, body: { ok: false, error: "PAYMENT_AMOUNT_MISMATCH", details: "Le montant ou la devise ne correspond pas au prix du document." } };
  }
  try {
    if (await readPaymentClaim(orderNumber)) return { ok: false, statusCode: 402, body: { ok: false, error: "PAYMENT_ALREADY_USED" } };
  } catch (error) { return { ok: false, ...paymentErrorResponse(error) }; }
  return { ok: true, required: true, orderNumber, payment: publicPayment(fullPayment) };
}

export async function claimPaymentForGeneration(req, documentType, jobId) {
  const check = await verifyPaidPaymentForRequest(req, documentType);
  if (!check.ok || !check.required) return check;
  const identity = paymentIdentity(req);
  const claim = { jobId, userKey: identity.userKey, documentType: normalizeDocumentType(documentType), createdAt: nowIso() };
  try {
    if (!(await reservePaymentClaim(check.orderNumber, claim))) {
      return { ok: false, statusCode: 402, body: { ok: false, error: "PAYMENT_ALREADY_USED" } };
    }
    return { ...check, claim };
  } catch (error) { return { ok: false, ...paymentErrorResponse(error) }; }
}

export async function cancelPaymentReservation(orderNumber, jobId) {
  if (orderNumber) await releasePaymentClaim(orderNumber, jobId);
}

export async function consumePaymentForGeneration(orderNumber, { documentType, jobId } = {}) {
  if (!orderNumber || !isPaymentRequired()) return null;
  const claim = await readPaymentClaim(orderNumber);
  if (!claim || claim.jobId !== jobId || claim.documentType !== normalizeDocumentType(documentType)) {
    throw Object.assign(new Error("PAYMENT_CLAIM_MISMATCH"), { statusCode: 402 });
  }
  return patchStoredPayment(orderNumber, {
    consumedAt: claim.createdAt,
    consumedByJobId: jobId,
    consumedForDocumentType: normalizeDocumentType(documentType),
  });
}

export function paymentErrorResponse(error) {
  return {
    statusCode: Number(error?.statusCode || 500),
    body: {
      ok: false,
      error: String(error?.message || error || "PAYMENT_ERROR"),
      details: error?.details || undefined,
    },
  };
}
