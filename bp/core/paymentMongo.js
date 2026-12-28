// Reuse the application's durable database. No TTL on payments or usage claims.
let connection;

export function paymentMongoConfigured() {
  return Boolean(process.env.PAYMENT_MONGODB_URI || process.env.MONGODB_URI);
}

export async function paymentCollections() {
  if (!paymentMongoConfigured()) return null;
  if (!connection) {
    connection = (async () => {
      const { MongoClient } = await import("mongodb");
      const client = new MongoClient(process.env.PAYMENT_MONGODB_URI || process.env.MONGODB_URI, {
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 8000,
        maxPoolSize: 5,
        writeConcern: { w: "majority", wtimeoutMS: 8000 },
        readConcern: { level: "majority" },
      });
      try {
        await client.connect();
        const db = client.db(process.env.PAYMENT_MONGODB_DATABASE || undefined);
        return { client, payments: db.collection("droitgpt_payment_records"), claims: db.collection("droitgpt_payment_claims"), usage: db.collection("droitgpt_ai_usage") };
      } catch (error) {
        await client.close().catch(() => {});
        throw error;
      }
    })().catch(() => {
      connection = undefined;
      throw Object.assign(new Error("PAYMENT_STORE_UNAVAILABLE"), { statusCode: 503 });
    });
  }
  return connection;
}

export async function closePaymentMongo() {
  if (connection) await (await connection).client.close();
  connection = undefined;
}
