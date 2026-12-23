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
  "green_valley_eggs_test_notifications"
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
const Notification = (await import("../src/models/Notification.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");

let server;
let baseUrl;
let adminJar = {};
let driverJar = {};
let adminNotificationId = "";
let driverNotificationId = "";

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
    Notification.init(),
    AuditLog.init(),
    RefreshToken.init(),
  ]);

  const [admin, driver] = await User.create([
    {
      fullName: "Notif Admin",
      email: "notif.admin@example.com",
      phone: "+919740000001",
      password: "Admin!Password2026",
      role: ROLES.ADMIN,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
    {
      fullName: "Notif Driver",
      email: "notif.driver@example.com",
      phone: "+919740000002",
      password: "Driver!Password2026",
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
  ]);

  const [nAdmin, nDriver] = await Notification.create([
    {
      recipient: admin._id,
      title: "Low Stock Alert",
      message: "White Eggs low stock",
      type: NOTIFICATION_TYPES.LOW_STOCK,
    },
    {
      recipient: driver._id,
      title: "Driver Account Approved",
      message: "Your driver account is active",
      type: NOTIFICATION_TYPES.ACCOUNT_APPROVED,
    },
  ]);

  adminNotificationId = nAdmin._id.toString();
  driverNotificationId = nDriver._id.toString();

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: {
        email: "notif.admin@example.com",
        password: "Admin!Password2026",
      },
    })
  ).jar;

  driverJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: {
        email: "notif.driver@example.com",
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

test("Notification visibility and mark-read mutations are strictly scoped to recipient", async () => {
  const adminList = await requestJson("/api/notifications", { jar: adminJar });
  assert.equal(adminList.response.status, 200);
  assert.equal(adminList.data.data.length, 1);
  assert.equal(adminList.data.data[0].id, adminNotificationId);
  assert.equal(adminList.data.meta.unreadCount, 1);

  // Driver cannot mark Admin's notification read
  const crossUserRead = await requestJson(
    `/api/notifications/${adminNotificationId}/read`,
    { method: "PATCH", jar: driverJar }
  );
  assert.equal(crossUserRead.response.status, 404);

  // Driver can mark own notification read
  const ownRead = await requestJson(
    `/api/notifications/${driverNotificationId}/read`,
    { method: "PATCH", jar: driverJar }
  );
  assert.equal(ownRead.response.status, 200);
  assert.equal(ownRead.data.data.notification.isRead, true);

  // Admin mark-all-read only affects Admin's notifications
  const adminMarkAll = await requestJson("/api/notifications/read-all", {
    method: "PATCH",
    jar: adminJar,
  });
  assert.equal(adminMarkAll.response.status, 200);
  assert.equal(adminMarkAll.data.data.modifiedCount, 1);
});

test("Audit logs endpoint supports filtering and restricts access to admins only", async () => {
  const driverBlocked = await requestJson("/api/admin/audit-logs", {
    jar: driverJar,
  });
  assert.equal(driverBlocked.response.status, 403);

  const adminLogs = await requestJson("/api/admin/audit-logs?module=AUTH", {
    jar: adminJar,
  });
  assert.equal(adminLogs.response.status, 200);
  assert.ok(adminLogs.data.data.length >= 2);
  assert.ok(adminLogs.data.data.every((entry) => entry.module === "AUTH"));
});
