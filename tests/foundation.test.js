import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { z } from "zod";

process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "http://localhost:5173";

const { validateEnv, getAllowedOrigins } = await import("../src/config/env.js");
const { resolveSameSitePolicy, isCookieSecure } = await import(
  "../src/utils/tokens.js"
);
const { createApp } = await import("../src/app.js");
const AppError = (await import("../src/utils/AppError.js")).default;
const { errorHandler, notFoundHandler } = await import(
  "../src/middleware/errorHandler.js"
);

const startTestServer = async (appInstance) => {
  const server = http.createServer(appInstance);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
};

test("validateEnv throws when required non-test secrets or URI are missing", () => {
  assert.throws(
    () =>
      validateEnv({
        NODE_ENV: "production",
        PORT: "5000",
        FRONTEND_URL: "http://localhost:5173",
      }),
    /MONGODB_URI/
  );
});

test("validateEnv accepts valid configuration and coerces PORT", () => {
  const result = validateEnv({
    NODE_ENV: "development",
    PORT: "5050",
    MONGODB_URI: "mongodb://localhost:27017/green_valley_eggs",
    FRONTEND_URL: "http://localhost:5173",
    JWT_ACCESS_SECRET: "a".repeat(32),
    JWT_REFRESH_SECRET: "b".repeat(32),
  });

  assert.equal(result.PORT, 5050);
  assert.equal(result.NODE_ENV, "development");
});

test("validateEnv accepts deployed FRONTEND_URL, rejects empty FRONTEND_URL, and normalizes origins", () => {
  const result = validateEnv({
    NODE_ENV: "development",
    PORT: "5000",
    MONGODB_URI: "mongodb://localhost:27017/green_valley_eggs",
    FRONTEND_URL: "https://eggs-client.vercel.app",
    JWT_ACCESS_SECRET: "a".repeat(32),
    JWT_REFRESH_SECRET: "b".repeat(32),
  });

  assert.equal(result.FRONTEND_URL, "https://eggs-client.vercel.app");
  assert.deepEqual(getAllowedOrigins("https://eggs-client.vercel.app/"), [
    "https://eggs-client.vercel.app",
  ]);
  assert.throws(
    () =>
      validateEnv({
        NODE_ENV: "development",
        MONGODB_URI: "mongodb://localhost:27017/green_valley_eggs",
        FRONTEND_URL: "",
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
      }),
    /FRONTEND_URL must contain valid URL\(s\)/
  );
});

test("resolveSameSitePolicy and isCookieSecure enable cross-site HTTPS cookies when FRONTEND_URL is HTTPS", () => {
  const deployedEnv = {
    NODE_ENV: "development",
    FRONTEND_URL: "https://eggs-client.vercel.app",
  };
  assert.equal(resolveSameSitePolicy(deployedEnv), "none");
  assert.equal(isCookieSecure(deployedEnv), true);

  const testEnv = {
    NODE_ENV: "test",
    FRONTEND_URL: "http://localhost:5173",
  };
  assert.equal(resolveSameSitePolicy(testEnv), "lax");
  assert.equal(isCookieSecure(testEnv), false);
});

test("createApp serverless ensureDatabase hook invokes cleanly and formats unavailable errors", async () => {
  const { EventEmitter } = await import("node:events");
  let hookCalls = 0;
  const appWithFailingDb = createApp({
    ensureDatabase: async () => {
      hookCalls += 1;
      throw AppError.serviceUnavailable(
        "Unable to connect to the database",
        "DATABASE_UNAVAILABLE"
      );
    },
  });

  const req = new EventEmitter();
  req.method = "GET";
  req.url = "/api/auth/me";
  req.originalUrl = "/api/auth/me";
  req.path = "/api/auth/me";
  req.headers = { host: "eggs-server.vercel.app" };
  req.socket = {};

  let statusCode = 200;
  const headers = {};
  let body = "";

  const res = new EventEmitter();
  res.statusCode = 200;
  res.setHeader = (k, v) => {
    headers[k.toLowerCase()] = v;
  };
  res.getHeader = (k) => headers[k.toLowerCase()];
  res.removeHeader = (k) => {
    delete headers[k.toLowerCase()];
  };
  res.status = (code) => {
    statusCode = code;
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    body = JSON.stringify(payload);
    res.emit("finish");
    return res;
  };
  res.end = (chunk = "") => {
    if (chunk) body += chunk;
    res.emit("finish");
    return res;
  };

  await new Promise((resolve) => {
    res.on("finish", resolve);
    appWithFailingDb(req, res);
  });

  assert.equal(hookCalls, 1);
  assert.equal(statusCode, 503);
  const parsed = JSON.parse(body);
  assert.equal(parsed.success, false);
  assert.equal(parsed.error.code, "DATABASE_UNAVAILABLE");
});

test("GET /api/health returns standardized success payload and X-Request-Id header", async () => {
  const app = createApp();
  const { server, baseUrl } = await startTestServer(app);

  try {
    const response = await fetch(`${baseUrl}/api/health`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.ok(response.headers.get("x-request-id"));
    assert.equal(body.success, true);
    assert.equal(body.message, "Green Valley Eggs API is running");
    assert.equal(body.data.service, "eggs-server");
    assert.ok(body.data.database);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Unknown routes return standardized 404 JSON error payload", async () => {
  const app = createApp();
  const { server, baseUrl } = await startTestServer(app);

  try {
    const response = await fetch(`${baseUrl}/api/does-not-exist`);
    const body = await response.json();

    assert.equal(response.status, 404);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "ROUTE_NOT_FOUND");
    assert.ok(body.requestId);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Centralized errorHandler formats AppError, ZodError, and unexpected errors", async () => {
  const testApp = express();
  testApp.get("/operational", () => {
    throw AppError.badRequest("Invalid quantity", "INVALID_QUANTITY", [
      { field: "quantity", message: "Must be positive" },
    ]);
  });
  testApp.get("/zod", () => {
    z.object({ count: z.number().positive() }).parse({ count: -1 });
  });
  testApp.get("/unexpected", () => {
    throw new Error("Sensitive internal failure detail");
  });
  testApp.use(notFoundHandler);
  testApp.use(errorHandler);

  const { server, baseUrl } = await startTestServer(testApp);

  try {
    const opRes = await fetch(`${baseUrl}/operational`);
    const opBody = await opRes.json();
    assert.equal(opRes.status, 400);
    assert.equal(opBody.success, false);
    assert.equal(opBody.message, "Invalid quantity");
    assert.equal(opBody.error.code, "INVALID_QUANTITY");
    assert.deepEqual(opBody.error.details, [
      { field: "quantity", message: "Must be positive" },
    ]);

    const zodRes = await fetch(`${baseUrl}/zod`);
    const zodBody = await zodRes.json();
    assert.equal(zodRes.status, 400);
    assert.equal(zodBody.error.code, "VALIDATION_ERROR");
    assert.equal(zodBody.error.details[0].field, "count");

    const errRes = await fetch(`${baseUrl}/unexpected`);
    const errBody = await errRes.json();
    assert.equal(errRes.status, 500);
    assert.equal(errBody.success, false);
    assert.equal(errBody.error.code, "INTERNAL_ERROR");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
