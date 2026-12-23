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
  "green_valley_eggs_test_dashboard"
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
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { ACCOUNT_STATUSES, APPROVAL_STATUSES, DELIVERY_AVAILABILITY, ROLES } =
  await import("../src/constants/auth.js");

let server;
let baseUrl;
let adminJar = {};
let driverJar = {};

const parseSetCookies = (response, existingJar = {}) => {
  const jar = { ...existingJar };
  const rawList =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const cookieStr of rawList) {
    const [pair] = cookieStr.split(";");
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) {
      const name = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      jar[name] = val;
    }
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
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  await User.create([
    {
      fullName: "Dash Super Admin",
      email: "dash.admin@example.com",
      phone: "+919700000001",
      password: "Admin!Password2026",
      role: ROLES.SUPER_ADMIN,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
    {
      fullName: "Active Driver",
      email: "dash.driver@example.com",
      phone: "+919700000002",
      password: "Driver!Password2026",
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
      mustChangePassword: false,
    },
    {
      fullName: "Pending Driver",
      email: "dash.pending@example.com",
      phone: "+919700000003",
      password: "Driver!Password2026",
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
      approvalStatus: APPROVAL_STATUSES.PENDING,
      availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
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
      body: { email: "dash.admin@example.com", password: "Admin!Password2026" },
    })
  ).jar;

  driverJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: { email: "dash.driver@example.com", password: "Driver!Password2026" },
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

test("GET /api/admin/dashboard rejects unauthenticated and DELIVERY_PERSONNEL requests", async () => {
  const unauth = await requestJson("/api/admin/dashboard");
  assert.equal(unauth.response.status, 401);

  const forbidden = await requestJson("/api/admin/dashboard", { jar: driverJar });
  assert.equal(forbidden.response.status, 403);
});

test("GET /api/admin/dashboard returns real aggregated metrics for ADMIN", async () => {
  const res = await requestJson("/api/admin/dashboard", { jar: adminJar });
  assert.equal(res.response.status, 200);
  const { data } = res.data;

  assert.equal(data.deliveryPersonnel.total, 2);
  assert.equal(data.deliveryPersonnel.active, 1);
  assert.equal(data.deliveryPersonnel.pendingApproval, 1);
  assert.equal(data.deliveryPersonnel.available, 1);
  assert.equal(data.pendingApprovals.length, 1);
  assert.equal(data.pendingApprovals[0].email, "dash.pending@example.com");
  assert.ok(Array.isArray(data.recentAuditActivity));
  assert.ok(data.recentAuditActivity.length >= 2);
});
