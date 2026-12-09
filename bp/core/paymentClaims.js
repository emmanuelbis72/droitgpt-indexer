import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { paymentCollections } from "./paymentMongo.js";

let redisPromise;
async function redisClient() {
  if (!process.env.REDIS_URL) return null;
  if (!redisPromise) redisPromise = (async () => {
    const { default: Redis } = await import("ioredis");
    const client = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
    client.on("error", () => {});
    await client.connect();
    return client;
  })().catch((error) => { redisPromise = undefined; throw error; });
  return redisPromise;
}
function key(order) { return `droitgpt:payment-claim:${crypto.createHash("sha256").update(order).digest("hex")}`; }
function file(order) { return path.join(process.env.PAYMENT_CLAIMS_DIR || path.join(process.cwd(), "data", "payment-claims"), `${key(order).split(":").at(-1)}.json`); }
function allowLocal() {
  if (process.env.NODE_ENV === "production" || process.env.RENDER) throw new Error("Un stockage durable est requis pour reserver les paiements en production.");
}
export async function readPaymentClaim(order) {
  try {
    const redis = await redisClient();
    if (redis) { const raw = await redis.get(key(order)); return raw ? JSON.parse(raw) : null; }
    const mongo = await paymentCollections();
    if (mongo) return (await mongo.claims.findOne({ _id: key(order) }))?.claim || null;
    allowLocal();
    try { return JSON.parse(await fs.readFile(file(order), "utf8")); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  } catch { throw Object.assign(new Error("PAYMENT_CLAIMS_UNAVAILABLE"), { statusCode: 503 }); }
}
export async function reservePaymentClaim(order, claim) {
  try {
    const redis = await redisClient();
    // No TTL: a paid order must never become reusable after expiry or a restart.
    if (redis) return (await redis.set(key(order), JSON.stringify(claim), "NX")) === "OK";
    const mongo = await paymentCollections();
    if (mongo) {
      try { await mongo.claims.insertOne({ _id: key(order), claim }); return true; }
      catch (error) { if (error.code === 11000) return false; throw error; }
    }
    allowLocal();
    const target = file(order);
    await fs.mkdir(path.dirname(target), { recursive: true });
    try { await fs.writeFile(target, JSON.stringify(claim), { flag: "wx" }); return true; }
    catch (error) { if (error.code === "EEXIST") return false; throw error; }
  } catch { throw Object.assign(new Error("PAYMENT_CLAIMS_UNAVAILABLE"), { statusCode: 503 }); }
}
export async function releasePaymentClaim(order, jobId) {
  const redis = await redisClient();
  if (redis) {
    await redis.eval("local v=redis.call('GET',KEYS[1]); if v and cjson.decode(v).jobId==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", 1, key(order), jobId);
    return;
  }
  const mongo = await paymentCollections();
  if (mongo) {
    await mongo.claims.deleteOne({ _id: key(order), "claim.jobId": jobId });
    return;
  }
  allowLocal();
  const claim = await readPaymentClaim(order);
  if (claim?.jobId === jobId) await fs.unlink(file(order));
}
