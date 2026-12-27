import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

if (!process.env.MONGODB_URI) {
  throw new Error(
    "MONGODB_URI must be configured in environment before running integration tests"
  );
}

const buildTestMongoUri = (uri, dbName) => {
  const qIdx = uri.indexOf("?");
  const base = qIdx >= 0 ? uri.slice(0, qIdx) : uri;
  const query = qIdx >= 0 ? uri.slice(qIdx) : "";
  const schemeEnd = base.indexOf("://");
  const slashAfterHost = base.indexOf("/", schemeEnd + 3);
  const hostPart = slashAfterHost >= 0 ? base.slice(0, slashAfterHost) : base;
  return `${hostPart}/${dbName}${query}`;
};

const TEST_DB_NAME = "green_valley_eggs_test_ratelimit";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = buildTestMongoUri(process.env.MONGODB_URI, TEST_DB_NAME);
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";

const mongoose = (await import("mongoose")).default;
const express = (await import("express")).default;
const { default: connectDatabase, disconnectDatabase } = await import(
  "../src/config/db.js"
);
const RateLimitEntry = (await import("../src/models/RateLimitEntry.js")).default;
const { MongoRateLimitStore, createRateLimiter } = await import(
  "../src/middleware/rateLimiter.js"
);
const { errorHandler } = await import("../src/middleware/errorHandler.js");

before(async () => {
  await connectDatabase();
  assert.equal(mongoose.connection.name, TEST_DB_NAME);
  await mongoose.connection.dropDatabase();
  await RateLimitEntry.init();
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    assert.equal(mongoose.connection.name, TEST_DB_NAME);
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
});

test("RateLimitEntry creates primary unique _id index and resetTime TTL index", async () => {
  const indexes = await RateLimitEntry.collection.indexes();
  const idIndex = indexes.find((idx) => idx.name === "_id_");
  const ttlIndex = indexes.find((idx) => idx.key?.resetTime === 1);

  assert.ok(idIndex);
  assert.deepEqual(idIndex.key, { _id: 1 });
  assert.ok(ttlIndex);
  assert.equal(ttlIndex.expireAfterSeconds, 0);

  // Confirm primary key uniqueness on _id rejects direct duplicate key insertion
  const docId = "rl:unique:test";
  await RateLimitEntry.collection.insertOne({
    _id: docId,
    hits: 1,
    resetTime: new Date(Date.now() + 60000),
  });
  await assert.rejects(
    () =>
      RateLimitEntry.collection.insertOne({
        _id: docId,
        hits: 2,
        resetTime: new Date(Date.now() + 60000),
      }),
    (err) => err?.code === 11000
  );
  await RateLimitEntry.deleteOne({ _id: docId });
});

test("MongoRateLimitStore handles concurrent atomic increments and multi-instance persistence", async () => {
  const prevFlag = process.env.ENABLE_TEST_RATE_LIMIT;
  process.env.ENABLE_TEST_RATE_LIMIT = "true";

  const sharedPrefix = "rl:multi:inst";
  const storeA = new MongoRateLimitStore({ prefix: sharedPrefix });
  const storeB = new MongoRateLimitStore({ prefix: sharedPrefix });

  try {
    // 1. Concurrent atomic increments against single key (verifying real MongoDB document)
    const concurrentStore = new MongoRateLimitStore({ prefix: "rl:concurrent" });
    concurrentStore.init({ windowMs: 60000 });
    const concurrentResults = await Promise.all(
      Array.from({ length: 15 }, () => concurrentStore.increment("127.0.0.99"))
    );
    const seenHits = new Set(concurrentResults.map((r) => r.totalHits));
    assert.equal(seenHits.size, 15);
    assert.equal(Math.max(...seenHits), 15);
    const persistedConcurrent = await RateLimitEntry.findById(
      "rl:concurrent:127.0.0.99"
    ).lean();
    assert.ok(persistedConcurrent);
    assert.equal(persistedConcurrent.hits, 15);
    concurrentStore.shutdown();

    // 2. Expired window resets cleanly to 1 even before MongoDB TTL sweep runs
    const expiredKey = `${sharedPrefix}:expired-client`;
    await RateLimitEntry.collection.insertOne({
      _id: expiredKey,
      hits: 99,
      resetTime: new Date(Date.now() - 5000),
    });
    storeA.init({ windowMs: 60000 });
    const afterExpiry = await storeA.increment("expired-client");
    assert.equal(afterExpiry.totalHits, 1);
    const refreshedExpiredDoc = await RateLimitEntry.findById(expiredKey).lean();
    assert.equal(refreshedExpiredDoc?.hits, 1);

    // 3. Separate Express app instances share quota via MongoDB
    const appA = express();
    appA.post(
      "/auth-probe",
      createRateLimiter({ windowMs: 60000, max: 3, store: storeA }),
      (_req, res) => res.json({ from: "instance-a" })
    );
    appA.use(errorHandler);

    const appB = express();
    appB.post(
      "/auth-probe",
      createRateLimiter({ windowMs: 60000, max: 3, store: storeB }),
      (_req, res) => res.json({ from: "instance-b" })
    );
    appB.use(errorHandler);

    const srvA = http.createServer(appA);
    const srvB = http.createServer(appB);
    await Promise.all([
      new Promise((r) => srvA.listen(0, "127.0.0.1", r)),
      new Promise((r) => srvB.listen(0, "127.0.0.1", r)),
    ]);

    try {
      const urlA = `http://127.0.0.1:${srvA.address().port}/auth-probe`;
      const urlB = `http://127.0.0.1:${srvB.address().port}/auth-probe`;

      assert.equal((await fetch(urlA, { method: "POST" })).status, 200);
      assert.equal((await fetch(urlB, { method: "POST" })).status, 200);
      assert.equal((await fetch(urlA, { method: "POST" })).status, 200);

      const blockedOnB = await fetch(urlB, { method: "POST" });
      const blockedBody = await blockedOnB.json();
      assert.equal(blockedOnB.status, 429);
      assert.equal(blockedBody.error.code, "RATE_LIMIT_EXCEEDED");
    } finally {
      await Promise.all([
        new Promise((r) => srvA.close(r)),
        new Promise((r) => srvB.close(r)),
      ]);
      storeA.shutdown();
      storeB.shutdown();
    }
  } finally {
    if (prevFlag === undefined) {
      delete process.env.ENABLE_TEST_RATE_LIMIT;
    } else {
      process.env.ENABLE_TEST_RATE_LIMIT = prevFlag;
    }
  }
});

test("MongoRateLimitStore fails closed with 503 when MongoDB disconnects in production mode", async () => {
  const prevFlag = process.env.ENABLE_TEST_RATE_LIMIT;
  process.env.ENABLE_TEST_RATE_LIMIT = "true";

  const prodStore = new MongoRateLimitStore({
    prefix: "rl:prod:outage",
    failClosed: () => true,
  });

  const app = express();
  app.post(
    "/protected",
    createRateLimiter({ windowMs: 60000, max: 5, store: prodStore }),
    (_req, res) => res.json({ ok: true })
  );
  app.use(errorHandler);

  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  try {
    const url = `http://127.0.0.1:${srv.address().port}/protected`;
    const healthyRes = await fetch(url, { method: "POST" });
    assert.equal(healthyRes.status, 200);

    // Simulate real Mongoose disconnect and verify fail-closed 503 (never falls back to MemoryStore)
    await disconnectDatabase();
    assert.equal(mongoose.connection.readyState, 0);

    const outageRes = await fetch(url, { method: "POST" });
    const outageBody = await outageRes.json();
    assert.equal(outageRes.status, 503);
    assert.equal(outageBody.error.code, "RATE_LIMIT_STORE_UNAVAILABLE");

    // Reconnect so after() hook cleans up the isolated DB properly
    await connectDatabase();
  } finally {
    prodStore.shutdown();
    await new Promise((r) => srv.close(r));
    if (prevFlag === undefined) {
      delete process.env.ENABLE_TEST_RATE_LIMIT;
    } else {
      process.env.ENABLE_TEST_RATE_LIMIT = prevFlag;
    }
  }
});
