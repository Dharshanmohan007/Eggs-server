import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const buildTestMongoUri = (uri, dbName) => {
  const qIdx = uri.indexOf("?");
  const base = qIdx >= 0 ? uri.slice(0, qIdx) : uri;
  const query = qIdx >= 0 ? uri.slice(qIdx) : "";
  const schemeEnd = base.indexOf("://");
  const slashAfterHost = base.indexOf("/", schemeEnd + 3);
  const hostPart = slashAfterHost >= 0 ? base.slice(0, slashAfterHost) : base;
  return `${hostPart}/${dbName}${query}`;
};

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = buildTestMongoUri(
  process.env.MONGODB_URI,
  "green_valley_eggs_test_shops"
);
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";

const mongoose = (await import("mongoose")).default;
const { default: connectDatabase, disconnectDatabase } = await import(
  "../src/config/db.js"
);
const { createApp } = await import("../src/app.js");
const User = (await import("../src/models/User.js")).default;
const Shop = (await import("../src/models/Shop.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const { ACCOUNT_STATUSES, APPROVAL_STATUSES, ROLES } = await import(
  "../src/constants/auth.js"
);

let server;
let baseUrl;
let adminJar = {};
let driverJar = {};
let createdShopId = "";

const parseSetCookies = (response, existingJar = {}) => {
  const jar = { ...existingJar };
  const rawList =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const cookieStr of rawList) {
    const [pair] = cookieStr.split(";");
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) jar[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
  }
  return jar;
};

const requestJson = async (path, { method = "GET", body, jar = {} } = {}) => {
  const headers = { Origin: "http://localhost:5173" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const cookieHeader = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookieHeader) headers.Cookie = cookieHeader;
  if (method !== "GET" && jar.gve_csrf) headers["X-CSRF-Token"] = jar.gve_csrf;

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  return { response, data, jar: parseSetCookies(response, jar) };
};

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    Shop.init(),
    RefreshToken.init(),
    AuditLog.init(),
  ]);

  await User.create([
    {
      fullName: "Shop Admin",
      email: "shop.admin@example.com",
      phone: "+919720000001",
      password: "Admin!Password2026",
      role: ROLES.ADMIN,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
    {
      fullName: "Shop Driver",
      email: "shop.driver@example.com",
      phone: "+919720000002",
      password: "Driver!Password2026",
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
  ]);

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: { email: "shop.admin@example.com", password: "Admin!Password2026" },
    })
  ).jar;

  driverJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: {
        email: "shop.driver@example.com",
        password: "Driver!Password2026",
      },
    })
  ).jar;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
});

test("Shop creation works without GPS coordinates and validates coordinate ranges", async () => {
  const halfCoord = await requestJson("/api/shops", {
    method: "POST",
    jar: adminJar,
    body: {
      shopName: "Half Coord Shop",
      ownerName: "Owner A",
      phone: "+919800000001",
      address: "10 Main Road",
      city: "Bengaluru",
      latitude: 12.97,
    },
  });
  assert.equal(halfCoord.response.status, 400);

  const outOfRange = await requestJson("/api/shops", {
    method: "POST",
    jar: adminJar,
    body: {
      shopName: "Invalid Coord Shop",
      ownerName: "Owner B",
      phone: "+919800000002",
      address: "10 Main Road",
      city: "Bengaluru",
      latitude: 95,
      longitude: 77.5,
    },
  });
  assert.equal(outOfRange.response.status, 400);

  const validCreate = await requestJson("/api/shops", {
    method: "POST",
    jar: adminJar,
    body: {
      shopName: "Sunrise Mart",
      ownerName: "Kiran Kumar",
      phone: "+91 98000-00003",
      address: "24 Market Street",
      area: "Indiranagar",
      city: "Bengaluru",
      pincode: "560038",
    },
  });
  assert.equal(validCreate.response.status, 201);
  assert.equal(validCreate.data.data.shop.phone, "+919800000003");
  assert.equal(validCreate.data.data.shop.status, "ACTIVE");
  createdShopId = validCreate.data.data.shop.id;
});

test("Shop update, deactivate, duplicate phone prevention (including inactive shops), and audit logs", async () => {
  // Edit with GPS coordinates
  const editRes = await requestJson(`/api/shops/${createdShopId}`, {
    method: "PATCH",
    jar: adminJar,
    body: {
      latitude: 12.9784,
      longitude: 77.6408,
      notes: "Morning delivery slot preferred",
    },
  });
  assert.equal(editRes.response.status, 200);
  assert.equal(editRes.data.data.shop.latitude, 12.9784);

  // Deactivate shop
  const deactivateRes = await requestJson(`/api/shops/${createdShopId}/status`, {
    method: "PATCH",
    jar: adminJar,
    body: { status: "INACTIVE", reason: "Renovation" },
  });
  assert.equal(deactivateRes.response.status, 200);
  assert.equal(deactivateRes.data.data.shop.status, "INACTIVE");

  // Normalized duplicate phone is rejected even when existing shop is INACTIVE
  const dupRes = await requestJson("/api/shops", {
    method: "POST",
    jar: adminJar,
    body: {
      shopName: "Another Shop",
      ownerName: "Someone Else",
      phone: "+919800000003",
      address: "99 High Street",
      city: "Bengaluru",
    },
  });
  assert.equal(dupRes.response.status, 409);
  assert.equal(dupRes.data.error.code, "DUPLICATE_SHOP_PHONE");

  // Activate back
  const activateRes = await requestJson(`/api/shops/${createdShopId}/status`, {
    method: "PATCH",
    jar: adminJar,
    body: { status: "ACTIVE" },
  });
  assert.equal(activateRes.response.status, 200);
  assert.equal(activateRes.data.data.shop.status, "ACTIVE");

  // Detail & dashboard verify shop & audit log
  const detailRes = await requestJson(`/api/shops/${createdShopId}`, {
    jar: adminJar,
  });
  assert.equal(detailRes.response.status, 200);
  assert.ok(
    detailRes.data.data.auditLogs.some((l) => l.action === "SHOP_DEACTIVATED")
  );
  assert.ok(
    detailRes.data.data.auditLogs.some((l) => l.action === "SHOP_ACTIVATED")
  );

  const dashRes = await requestJson("/api/admin/dashboard", { jar: adminJar });
  assert.equal(dashRes.data.data.shops.total, 1);
  assert.equal(dashRes.data.data.shops.active, 1);
});

test("DELIVERY_PERSONNEL cannot access shop management endpoints", async () => {
  const listBlocked = await requestJson("/api/shops", { jar: driverJar });
  assert.equal(listBlocked.response.status, 403);

  const createBlocked = await requestJson("/api/shops", {
    method: "POST",
    jar: driverJar,
    body: {
      shopName: "Unauth Shop",
      ownerName: "Owner",
      phone: "+919800000099",
      address: "1 Road",
      city: "City",
    },
  });
  assert.equal(createBlocked.response.status, 403);
});
