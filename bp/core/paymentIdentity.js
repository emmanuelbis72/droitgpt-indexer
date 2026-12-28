import crypto from "node:crypto";

export function paymentIdentity(req) {
  const token = /^Bearer\s+(.+)$/i.exec(String(req?.headers?.authorization || ""))?.[1];
  if (!token) throw Object.assign(new Error("AUTH_REQUIRED"), { statusCode: 401, details: "Connectez-vous pour effectuer cette operation." });
  const secret = process.env.JWT_ACCESS_SECRET || process.env.AUTH_JWT_SECRET;
  if (!secret) throw Object.assign(new Error("AUTH_NOT_CONFIGURED"), { statusCode: 503 });
  try {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error();
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    const signature = crypto.createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
    const received = Buffer.from(parts[2], "base64url");
    const now = Date.now() / 1000;
    if (header.alg !== "HS256" || received.length !== signature.length || !crypto.timingSafeEqual(signature, received) ||
        typeof payload.sub !== "string" || !payload.sub.trim() || !Number.isFinite(payload.exp) || payload.exp <= now ||
        (payload.nbf != null && (!Number.isFinite(payload.nbf) || payload.nbf > now))) throw new Error();
    return { userKey: `user:${payload.sub}`, userId: payload.sub, userEmail: String(payload.email || "").toLowerCase(), role:payload.role==="admin"?"admin":"user" };
  } catch {
    throw Object.assign(new Error("INVALID_TOKEN"), { statusCode: 401, details: "Session invalide ou expiree." });
  }
}

export function requirePaymentIdentity(req, res, next) {
  try {
    const identity = paymentIdentity(req);
    // Other ownership/queue helpers must also use the verified identity.
    req.headers["x-generation-user"] = identity.userKey;
    req.headers["x-droitgpt-user"] = identity.userKey;
    req.headers["x-user-id"] = identity.userId;
    req.headers["x-user-email"] = identity.userEmail;
    next();
  } catch (error) {
    res.status(error.statusCode || 401).json({ ok: false, error: error.message, details: error.details });
  }
}
