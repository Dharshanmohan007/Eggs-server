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
  "green_valley_eggs_test_personnel"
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
let staffAdminJar = {};
let superAdminId = "";
let otherAdminId = "";
let targetDriverId = "";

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
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const [superAdmin, staffAdmin, otherAdmin, driver] = await User.create([
    {
      fullName: "Personnel Super Admin",
      email: "personnel.admin@example.com",
      phone: "+919710000001",
      password: "Admin!Password2026",
      role: ROLES.SUPER_ADMIN,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
    {
      fullName: "Staff Admin",
      email: "staff.admin@example.com",
      phone: "+919710000003",
      password: "Admin!Password2026",
      role: ROLES.ADMIN,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
    {
      fullName: "Pending Other Admin",
      email: "other.admin@example.com",
      phone: "+919710000004",
      password: "Admin!Password2026",
      role: ROLES.ADMIN,
      accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
      approvalStatus: APPROVAL_STATUSES.PENDING,
      mustChangePassword: false,
    },
    {
      fullName: "Pending Courier",
      email: "courier.pending@example.com",
      phone: "+919710000002",
      password: "Driver!Password2026",
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
      approvalStatus: APPROVAL_STATUSES.PENDING,
      availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
      mustChangePassword: false,
    },
  ]);

  superAdminId = superAdmin._id.toString();
  otherAdminId = otherAdmin._id.toString();
  targetDriverId = driver._id.toString();

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: {
        email: "personnel.admin@example.com",
        password: "Admin!Password2026",
      },
    })
  ).jar;

  staffAdminJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: {
        email: staffAdmin.email,
        password: "Admin!Password2026",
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

test("Admin can approve, suspend, reactivate, and inspect delivery personnel without password exposure", async () => {
  const approveRes = await requestJson(
    `/api/admin/users/${targetDriverId}/approve`,
    { method: "PATCH", jar: adminJar }
  );
  assert.equal(approveRes.response.status, 200);
  assert.equal(approveRes.data.data.user.accountStatus, "ACTIVE");
  assert.equal(approveRes.data.data.user.availabilityStatus, "AVAILABLE");
  assert.equal(approveRes.data.data.user.password, undefined);

  const suspendRes = await requestJson(
    `/api/admin/users/${targetDriverId}/suspend`,
    {
      method: "PATCH",
      jar: adminJar,
      body: { reason: "Temporary leave verification" },
    }
  );
  assert.equal(suspendRes.response.status, 200);
  assert.equal(suspendRes.data.data.user.accountStatus, "SUSPENDED");

  const reactivateRes = await requestJson(
    `/api/admin/users/${targetDriverId}/reactivate`,
    {
      method: "PATCH",
      jar: adminJar,
      body: { reason: "Cleared for duty" },
    }
  );
  assert.equal(reactivateRes.response.status, 200);
  assert.equal(reactivateRes.data.data.user.accountStatus, "ACTIVE");
  assert.equal(reactivateRes.data.data.user.availabilityStatus, "AVAILABLE");

  // Reactivating an already active user fails cleanly
  const badReactivate = await requestJson(
    `/api/admin/users/${targetDriverId}/reactivate`,
    { method: "PATCH", jar: adminJar, body: {} }
  );
  assert.equal(badReactivate.response.status, 400);

  // Detail endpoint includes user & audit trail without password hash
  const detailRes = await requestJson(`/api/admin/users/${targetDriverId}`, {
    jar: adminJar,
  });
  assert.equal(detailRes.response.status, 200);
  assert.equal(detailRes.data.data.user.password, undefined);
  assert.ok(
    detailRes.data.data.auditLogs.some((a) => a.action === "USER_REACTIVATED")
  );
  assert.ok(
    detailRes.data.data.auditLogs.some((a) => a.action === "USER_SUSPENDED")
  );
});

test("DELIVERY_PERSONNEL cannot access admin personnel management endpoints", async () => {
  const driverLogin = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "courier.pending@example.com",
      password: "Driver!Password2026",
    },
  });
  assert.equal(driverLogin.response.status, 200);

  const listBlocked = await requestJson("/api/admin/users", {
    jar: driverLogin.jar,
  });
  assert.equal(listBlocked.response.status, 403);

  const detailBlocked = await requestJson(`/api/admin/users/${targetDriverId}`, {
    jar: driverLogin.jar,
  });
  assert.equal(detailBlocked.response.status, 403);
});

test("ADMIN can manage delivery personnel while SUPER_ADMIN exclusively manages ADMIN accounts", async () => {
  // Staff ADMIN cannot suspend primary SUPER_ADMIN
  const suspendSuperBlocked = await requestJson(
    `/api/admin/users/${superAdminId}/suspend`,
    {
      method: "PATCH",
      jar: staffAdminJar,
      body: { reason: "Primary account protection check" },
    }
  );
  assert.equal(suspendSuperBlocked.response.status, 403);

  // Staff ADMIN cannot approve, reject, suspend, or reactivate another ADMIN account
  const approveAdminBlocked = await requestJson(
    `/api/admin/users/${otherAdminId}/approve`,
    { method: "PATCH", jar: staffAdminJar }
  );
  assert.equal(approveAdminBlocked.response.status, 403);
  assert.equal(approveAdminBlocked.data.error.code, "SUPER_ADMIN_REQUIRED");

  // SUPER_ADMIN can approve, suspend, and reactivate an ADMIN account
  const approveAdminAllowed = await requestJson(
    `/api/admin/users/${otherAdminId}/approve`,
    { method: "PATCH", jar: adminJar }
  );
  assert.equal(approveAdminAllowed.response.status, 200);
  assert.equal(approveAdminAllowed.data.data.user.accountStatus, "ACTIVE");

  // Staff ADMIN remains permitted to suspend and reactivate DELIVERY_PERSONNEL
  const suspendDriver = await requestJson(
    `/api/admin/users/${targetDriverId}/suspend`,
    {
      method: "PATCH",
      jar: staffAdminJar,
      body: { reason: "Admin role verification check" },
    }
  );
  assert.equal(suspendDriver.response.status, 200);

  const reactivateDriver = await requestJson(
    `/api/admin/users/${targetDriverId}/reactivate`,
    {
      method: "PATCH",
      jar: staffAdminJar,
      body: { reason: "Restored after verification" },
    }
  );
  assert.equal(reactivateDriver.response.status, 200);
});
