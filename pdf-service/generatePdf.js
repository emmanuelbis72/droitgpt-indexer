import express from "express";

const router = express.Router();
// Compatibility endpoint. Generation and payment enforcement live in the BP service.
router.post("/", async (req, res) => {
  if (!/^Bearer\s+\S+$/i.test(req.headers.authorization || "")) {
    return res.status(401).json({ error: "AUTH_REQUIRED" });
  }
  try {
    const base = String(process.env.BP_PAYMENT_API_BASE || "https://businessplan-v9yy.onrender.com").replace(/\/$/, "");
    const upstream = await fetch(`${base}/generate-legal-document`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: req.headers.authorization,
        "X-Payment-Order": String(req.headers["x-payment-order"] || ""),
      },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    res.status(upstream.status);
    for (const name of ["content-type", "content-disposition"]) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    return res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    return res.status(503).json({ error: "PAYMENT_SERVICE_UNAVAILABLE", details: "La generation est temporairement indisponible." });
  }
});
export default router;
