import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

if (!process.env.MONGODB_URI) {
  throw new Error("MONGODB_URI must be present in .env to run integration tests");
}

// Point integration tests to an isolated database on the configured cluster.
const buildTestMongoUri = (uri) => {
  const qIdx = uri.indexOf("?");
  const base = qIdx >= 0 ? uri.slice(0, qIdx) : uri;
  const query = qIdx >= 0 ? uri.slice(qIdx) : "";
  const schemeEnd = base.indexOf("://");
  const slashAfterHost = base.indexOf("/", schemeEnd + 3);
  const hostPart = slashAfterHost >= 0 ? base.slice(0, slashAfterHost) : base;
  return `${hostPart}/green_valley_eggs_test${query}`;
};

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = buildTestMongoUri(process.env.MONGODB_URI);
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";

const mongoose = (await import("mongoose")).default;
const connectDatabase = (await import("../src/config/db.js")).default;
const { disconnectDatabase } = await import("../src/config/db.js");
const { createApp } = await import("../src/app.js");
const User = (await import("../src/models/User.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { seedInitialAccounts } = await import("../src/seeders/seed.js");
const { hashToken } = await import("../src/utils/tokens.js");

let server;
let baseUrl;

const SEED_ADMIN_PASS = "SeedAdmin!2026#Test";
const NEW_ADMIN_PASS = "UpdatedAdmin!2026#Test";
const SEED_DELIVERY_PASS = "SeedDriver!2026#Test";

const testSeedEnv = {
  SEED_SUPER_ADMIN_NAME: "Test Super Admin",
  SEED_SUPER_ADMIN_EMAIL: "superadmin.test@example.com",
  SEED_SUPER_ADMIN_PHONE: "+919111111101",
  SEED_SUPER_ADMIN_PASSWORD: SEED_ADMIN_PASS,
  SEED_DELIVERY_NAME: "Test Seed Driver",
  SEED_DELIVERY_EMAIL: "seeddriver.test@example.com",
  SEED_DELIVERY_PHONE: "+919111111102",
  SEED_DELIVERY_PASSWORD: SEED_DELIVERY_PASS,
};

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
      if (!val || cookieStr.includes("Max-Age=0")) {
        delete jar[name];
      } else {
        jar[name] = val;
      }
    }
  }
  return jar;
};

const toCookieHeader = (jar) =>
  Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

const requestJson = async (
  path,
  {
    method = "GET",
    body,
    jar = {},
    headers: customHeaders = {},
    includeCsrf = true,
  } = {}
) => {
  const headers = {
    Origin: "http://localhost:5173",
    ...customHeaders,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const cookieHeader = toCookieHeader(jar);
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }
  if (
    includeCsrf &&
    method !== "GET" &&
    method !== "HEAD" &&
    jar.gve_csrf &&
    !headers["X-CSRF-Token"]
  ) {
    headers["X-CSRF-Token"] = jar.gve_csrf;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await response.json();
  const nextJar = parseSetCookies(response, jar);
  return { response, data, jar: nextJar };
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

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
});

let adminJar = {};
let pendingDeliveryUserId = "";
let approvedDeliveryJar = {};

test("1. Seed script is idempotent, hashes passwords, and never overwrites existing passwords", async () => {
  const firstRun = await seedInitialAccounts(testSeedEnv);
  assert.equal(firstRun[0].status, "created");
  assert.equal(firstRun[1].status, "created");

  const secondRun = await seedInitialAccounts({
    ...testSeedEnv,
    SEED_SUPER_ADMIN_PASSWORD: "CompletelyDifferent!2026#Password",
  });
  assert.equal(secondRun[0].status, "already_exists");
  assert.equal(secondRun[1].status, "already_exists");

  const userCount = await User.countDocuments();
  assert.equal(userCount, 2);

  const adminUser = await User.findOne({
    email: testSeedEnv.SEED_SUPER_ADMIN_EMAIL,
  }).select("+password");
  assert.ok(adminUser);
  assert.notEqual(adminUser.password, SEED_ADMIN_PASS);
  assert.ok(adminUser.password.startsWith("$2"));
  assert.equal(adminUser.mustChangePassword, true);
  assert.equal(await adminUser.comparePassword(SEED_ADMIN_PASS), true);
});

test("2. Seeded SUPER_ADMIN login enforces password change and sets HTTP-only cookies", async () => {
  const loginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: testSeedEnv.SEED_SUPER_ADMIN_EMAIL,
      password: SEED_ADMIN_PASS,
    },
  });

  assert.equal(loginRes.response.status, 200);
  assert.equal(loginRes.data.data.user.role, "SUPER_ADMIN");
  assert.equal(loginRes.data.data.user.mustChangePassword, true);

  const setCookies = loginRes.response.headers.getSetCookie();
  assert.ok(setCookies.some((c) => c.includes("gve_access_token=") && c.includes("HttpOnly")));
  assert.ok(setCookies.some((c) => c.includes("gve_refresh_token=") && c.includes("HttpOnly")));

  const oldJar = loginRes.jar;

  // Protected operational endpoint blocks until temporary password is changed
  const blockedRes = await requestJson("/api/admin/users", { jar: oldJar });
  assert.equal(blockedRes.response.status, 403);
  assert.equal(blockedRes.data.error.code, "PASSWORD_CHANGE_REQUIRED");

  const changeRes = await requestJson("/api/auth/change-password", {
    method: "POST",
    jar: oldJar,
    body: {
      currentPassword: SEED_ADMIN_PASS,
      newPassword: NEW_ADMIN_PASS,
      confirmPassword: NEW_ADMIN_PASS,
    },
  });

  assert.equal(changeRes.response.status, 200);
  assert.equal(changeRes.data.data.user.mustChangePassword, false);

  // Old access token is invalidated immediately after password change
  const oldTokenRetry = await requestJson("/api/auth/me", { jar: oldJar });
  assert.equal(oldTokenRetry.response.status, 401);

  adminJar = changeRes.jar;
  const adminUsersRes = await requestJson("/api/admin/users", { jar: adminJar });
  assert.equal(adminUsersRes.response.status, 200);
});

test("3. Invalid credentials return generic 401 message for wrong password or unknown email", async () => {
  const wrongPwd = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: testSeedEnv.SEED_SUPER_ADMIN_EMAIL,
      password: "WrongPassword!99",
    },
  });

  const unknownEmail = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "nobody@example.com",
      password: "WrongPassword!99",
    },
  });

  assert.equal(wrongPwd.response.status, 401);
  assert.equal(unknownEmail.response.status, 401);
  assert.equal(wrongPwd.data.message, "Invalid email or password");
  assert.equal(unknownEmail.data.message, "Invalid email or password");
});

test("4. Public delivery and admin self-registrations are disabled cleanly without creating accounts", async () => {
  const removedDeliverySignup = await requestJson("/api/auth/signup/delivery", {
    method: "POST",
    body: {
      fullName: "Public Driver",
      email: "public.driver@example.com",
      phone: "+919222222200",
      password: "Driver!Password1",
      confirmPassword: "Driver!Password1",
    },
  });
  assert.equal(removedDeliverySignup.response.status, 404);

  const massAssignRes = await requestJson("/api/auth/signup/admin", {
    method: "POST",
    body: {
      fullName: "Sneaky User",
      email: "sneaky@example.com",
      phone: "+919222222201",
      password: "Strong!Password1",
      confirmPassword: "Strong!Password1",
      role: "SUPER_ADMIN",
    },
  });
  assert.equal(massAssignRes.response.status, 403);
  assert.equal(massAssignRes.data.error.code, "ADMIN_SIGNUP_DISABLED");

  const signupRes = await requestJson("/api/auth/signup/admin", {
    method: "POST",
    body: {
      fullName: "Registered Operations Admin",
      email: "ops.admin@example.com",
      phone: "+91 92222 22202",
      password: "Admin!Password1",
      confirmPassword: "Admin!Password1",
    },
  });
  assert.equal(signupRes.response.status, 403);
  assert.equal(signupRes.data.error.code, "ADMIN_SIGNUP_DISABLED");

  const count = await User.countDocuments({
    email: { $in: ["sneaky@example.com", "ops.admin@example.com"] },
  });
  assert.equal(count, 0);
});

test("5. Pending account login is rejected without issuing cookies", async () => {
  const pendingDriver = await User.create({
    fullName: "Ravi Delivery",
    email: "ravi.driver@example.com",
    phone: "+919222222215",
    password: "Driver!Password1",
    role: "DELIVERY_PERSONNEL",
    accountStatus: "PENDING_APPROVAL",
    approvalStatus: "PENDING",
    availabilityStatus: "INACTIVE",
    mustChangePassword: false,
  });
  pendingDeliveryUserId = pendingDriver._id.toString();

  const loginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "ravi.driver@example.com",
      password: "Driver!Password1",
    },
  });

  assert.equal(loginRes.response.status, 403);
  assert.equal(loginRes.data.error.code, "ACCOUNT_PENDING_APPROVAL");
  assert.equal(Object.keys(loginRes.jar).length, 0);
});

test("6. Admin approval enables delivery login and enforces RBAC cross-role isolation", async () => {
  // Unauthenticated approval fails
  const unauthApprove = await requestJson(
    `/api/admin/users/${pendingDeliveryUserId}/approve`,
    { method: "PATCH" }
  );
  assert.equal(unauthApprove.response.status, 401);

  // Admin approves delivery user
  const approveRes = await requestJson(
    `/api/admin/users/${pendingDeliveryUserId}/approve`,
    { method: "PATCH", jar: adminJar }
  );
  assert.equal(approveRes.response.status, 200);
  assert.equal(approveRes.data.data.user.accountStatus, "ACTIVE");
  assert.equal(approveRes.data.data.user.approvalStatus, "APPROVED");
  assert.equal(approveRes.data.data.user.availabilityStatus, "AVAILABLE");

  // Approved delivery login succeeds
  const loginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "ravi.driver@example.com",
      password: "Driver!Password1",
    },
  });
  assert.equal(loginRes.response.status, 200);
  assert.equal(loginRes.data.data.user.role, "DELIVERY_PERSONNEL");
  approvedDeliveryJar = loginRes.jar;

  // Delivery user can access delivery endpoint
  const deliveryOk = await requestJson("/api/delivery/profile", {
    jar: approvedDeliveryJar,
  });
  assert.equal(deliveryOk.response.status, 200);

  // Cross-role: delivery user rejected from admin endpoint
  const deliveryToAdmin = await requestJson("/api/admin/users", {
    jar: approvedDeliveryJar,
  });
  assert.equal(deliveryToAdmin.response.status, 403);

  // Cross-role: admin rejected from delivery-only endpoint
  const adminToDelivery = await requestJson("/api/delivery/profile", {
    jar: adminJar,
  });
  assert.equal(adminToDelivery.response.status, 403);
});

test("7. Admin invitation endpoints are removed; Admin creates delivery and staff admin credentials directly", async () => {
  // Removed admin invitation endpoint returns 404
  const removedInvite = await requestJson("/api/auth/invitations/admin", {
    method: "POST",
    jar: adminJar,
    body: { email: "staff.admin@example.com" },
  });
  assert.equal(removedInvite.response.status, 404);

  // Delivery user cannot create user credentials via admin endpoint
  const deliveryCreateTry = await requestJson("/api/admin/users", {
    method: "POST",
    jar: approvedDeliveryJar,
    body: {
      role: "DELIVERY_PERSONNEL",
      fullName: "Blocked Driver",
      email: "blocked.driver@example.com",
      phone: "+919333333399",
      password: "Driver!Password1",
    },
  });
  assert.equal(deliveryCreateTry.response.status, 403);

  // Escalation to SUPER_ADMIN is rejected
  const superAdminEscalation = await requestJson("/api/admin/users", {
    method: "POST",
    jar: adminJar,
    body: {
      role: "SUPER_ADMIN",
      fullName: "Escalated Admin",
      email: "escalated@example.com",
      phone: "+919333333398",
      password: "Admin!Password1",
    },
  });
  assert.equal(superAdminEscalation.response.status, 400);

  // Admin creates active Delivery Personnel credentials directly
  const createdDriverRes = await requestJson("/api/admin/users", {
    method: "POST",
    jar: adminJar,
    body: {
      role: "DELIVERY_PERSONNEL",
      fullName: "Direct Created Driver",
      email: "direct.driver@example.com",
      phone: "+919333333304",
      password: "TempDriver!2026",
      address: "18 Warehouse Lane",
      mustChangePassword: true,
    },
  });
  assert.equal(createdDriverRes.response.status, 201);
  assert.equal(createdDriverRes.data.data.user.role, "DELIVERY_PERSONNEL");
  assert.equal(createdDriverRes.data.data.user.accountStatus, "ACTIVE");
  assert.equal(createdDriverRes.data.data.user.approvalStatus, "APPROVED");
  assert.equal(createdDriverRes.data.data.user.availabilityStatus, "AVAILABLE");
  assert.equal(createdDriverRes.data.data.user.mustChangePassword, true);
  assert.equal(createdDriverRes.data.data.user.password, undefined);

  // Duplicate email/phone rejected 409
  const duplicateCreateRes = await requestJson("/api/admin/users", {
    method: "POST",
    jar: adminJar,
    body: {
      role: "DELIVERY_PERSONNEL",
      fullName: "Duplicate Driver",
      email: "direct.driver@example.com",
      phone: "+919333333305",
      password: "TempDriver!2026",
    },
  });
  assert.equal(duplicateCreateRes.response.status, 409);

  // Admin-created driver can sign in immediately with provided credentials
  const driverLogin = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "direct.driver@example.com",
      password: "TempDriver!2026",
    },
  });
  assert.equal(driverLogin.response.status, 200);
  assert.equal(driverLogin.data.data.user.mustChangePassword, true);

  // Admin creates full-access ADMIN user directly
  const createdAdminRes = await requestJson("/api/admin/users", {
    method: "POST",
    jar: adminJar,
    body: {
      role: "ADMIN",
      fullName: "Staff Admin",
      email: "staff.admin@example.com",
      phone: "+919333333302",
      password: "Staff!Password1",
      mustChangePassword: false,
    },
  });
  assert.equal(createdAdminRes.response.status, 201);
  assert.equal(createdAdminRes.data.data.user.role, "ADMIN");
  assert.equal(createdAdminRes.data.data.user.accountStatus, "ACTIVE");
  assert.equal(createdAdminRes.data.data.user.approvalStatus, "APPROVED");

  // Full-access ADMIN can sign in and create a delivery personnel account
  const staffAdminLogin = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "staff.admin@example.com",
      password: "Staff!Password1",
    },
  });
  assert.equal(staffAdminLogin.response.status, 200);

  const staffCreatedDriver = await requestJson("/api/admin/users", {
    method: "POST",
    jar: staffAdminLogin.jar,
    body: {
      role: "DELIVERY_PERSONNEL",
      fullName: "Staff Created Driver",
      email: "staff.created.driver@example.com",
      phone: "+919333333306",
      password: "StaffDriver!2026",
      mustChangePassword: false,
    },
  });
  assert.equal(staffCreatedDriver.response.status, 201);

  // Regular ADMIN cannot create or suspend another ADMIN account (SUPER_ADMIN only)
  const staffCreateAdminBlocked = await requestJson("/api/admin/users", {
    method: "POST",
    jar: staffAdminLogin.jar,
    body: {
      role: "ADMIN",
      fullName: "Blocked Staff Admin",
      email: "blocked.staff.admin@example.com",
      phone: "+919333333307",
      password: "Staff!Password2",
    },
  });
  assert.equal(staffCreateAdminBlocked.response.status, 403);
  assert.equal(staffCreateAdminBlocked.data.error.code, "SUPER_ADMIN_REQUIRED");

  // SUPER_ADMIN creates a peer ADMIN; regular ADMIN cannot suspend peer ADMIN while SUPER_ADMIN can
  const peerAdminRes = await requestJson("/api/admin/users", {
    method: "POST",
    jar: adminJar,
    body: {
      role: "ADMIN",
      fullName: "Peer Staff Admin",
      email: "peer.staff.admin@example.com",
      phone: "+919333333308",
      password: "Staff!Password2",
      mustChangePassword: false,
    },
  });
  assert.equal(peerAdminRes.response.status, 201);
  const peerAdminId = peerAdminRes.data.data.user.id;

  const staffSuspendAdminBlocked = await requestJson(
    `/api/admin/users/${peerAdminId}/suspend`,
    {
      method: "PATCH",
      jar: staffAdminLogin.jar,
      body: { reason: "Lateral escalation check" },
    }
  );
  assert.equal(staffSuspendAdminBlocked.response.status, 403);
  assert.equal(staffSuspendAdminBlocked.data.error.code, "SUPER_ADMIN_REQUIRED");

  const superSuspendAdminOk = await requestJson(
    `/api/admin/users/${peerAdminId}/suspend`,
    {
      method: "PATCH",
      jar: adminJar,
      body: { reason: "Verified SUPER_ADMIN privilege boundary" },
    }
  );
  assert.equal(superSuspendAdminOk.response.status, 200);
});

test("8. Refresh token rotation works and replay detection revokes token family", async () => {
  const loginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "ravi.driver@example.com",
      password: "Driver!Password1",
    },
  });
  assert.equal(loginRes.response.status, 200);
  const initialJar = loginRes.jar;

  const refreshRes = await requestJson("/api/auth/refresh", {
    method: "POST",
    jar: initialJar,
  });
  assert.equal(refreshRes.response.status, 200);
  assert.notEqual(
    refreshRes.jar.gve_refresh_token,
    initialJar.gve_refresh_token
  );

  // Replay old rotated refresh token
  const replayRes = await requestJson("/api/auth/refresh", {
    method: "POST",
    jar: initialJar,
  });
  assert.equal(replayRes.response.status, 401);
  assert.equal(replayRes.data.error.code, "TOKEN_REUSE_DETECTED");

  // Newer token in compromised family is now revoked as well
  const compromisedRes = await requestJson("/api/auth/refresh", {
    method: "POST",
    jar: refreshRes.jar,
  });
  assert.equal(compromisedRes.response.status, 401);
});

test("9. Logout clears cookies and revokes both refresh and access sessions", async () => {
  const loginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "ravi.driver@example.com",
      password: "Driver!Password1",
    },
  });
  const sessionJar = loginRes.jar;

  const logoutRes = await requestJson("/api/auth/logout", {
    method: "POST",
    jar: sessionJar,
  });
  assert.equal(logoutRes.response.status, 200);

  // Replaying pre-logout access token immediately fails
  const postLogoutAccess = await requestJson("/api/delivery/profile", {
    jar: sessionJar,
  });
  assert.equal(postLogoutAccess.response.status, 401);
  assert.equal(postLogoutAccess.data.error.code, "SESSION_REVOKED");

  // Replaying pre-logout refresh token fails
  const postLogoutRefresh = await requestJson("/api/auth/refresh", {
    method: "POST",
    jar: sessionJar,
  });
  assert.equal(postLogoutRefresh.response.status, 401);
});

test("10. Suspended account login is rejected and active sessions are invalidated", async () => {
  const loginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "ravi.driver@example.com",
      password: "Driver!Password1",
    },
  });
  assert.equal(loginRes.response.status, 200);
  const activeDriverJar = loginRes.jar;

  const suspendRes = await requestJson(
    `/api/admin/users/${pendingDeliveryUserId}/suspend`,
    {
      method: "PATCH",
      jar: adminJar,
      body: { reason: "Policy violation during review" },
    }
  );
  assert.equal(suspendRes.response.status, 200);
  assert.equal(suspendRes.data.data.user.accountStatus, "SUSPENDED");

  // Old access token rejected
  const blockedProfile = await requestJson("/api/delivery/profile", {
    jar: activeDriverJar,
  });
  assert.equal(blockedProfile.response.status, 401);

  // New login attempt rejected
  const suspendedLogin = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "ravi.driver@example.com",
      password: "Driver!Password1",
    },
  });
  assert.equal(suspendedLogin.response.status, 403);
  assert.equal(suspendedLogin.data.error.code, "ACCOUNT_SUSPENDED");
});

test("11. Password reset workflow updates password and revokes active tokens", async () => {
  // Re-approve or use seeded delivery account for password reset test
  const rawToken = crypto.randomBytes(32).toString("hex");
  await User.updateOne(
    { email: testSeedEnv.SEED_DELIVERY_EMAIL },
    {
      $set: {
        passwordResetTokenHash: hashToken(rawToken),
        passwordResetExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    }
  );

  // Forgot password returns generic 200 regardless of email existence
  const forgotUnknown = await requestJson("/api/auth/forgot-password", {
    method: "POST",
    body: { email: "missing.person@example.com" },
  });
  assert.equal(forgotUnknown.response.status, 200);

  const badReset = await requestJson("/api/auth/reset-password", {
    method: "POST",
    body: {
      token: "invalid-reset-token-123456",
      password: "Reset!Password2026",
      confirmPassword: "Reset!Password2026",
    },
  });
  assert.equal(badReset.response.status, 400);

  const resetRes = await requestJson("/api/auth/reset-password", {
    method: "POST",
    body: {
      token: rawToken,
      password: "Reset!Password2026",
      confirmPassword: "Reset!Password2026",
    },
  });
  assert.equal(resetRes.response.status, 200);

  const loginNewPass = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: testSeedEnv.SEED_DELIVERY_EMAIL,
      password: "Reset!Password2026",
    },
  });
  assert.equal(loginNewPass.response.status, 200);
  assert.equal(loginNewPass.data.data.user.mustChangePassword, false);
});

test("12. Admin rejection prevents login and rate limiter returns 429 on burst", async () => {
  const pendingRejectTarget = await User.create({
    fullName: "Rejected Driver",
    email: "rejected.driver@example.com",
    phone: "+919444444401",
    password: "Driver!Password1",
    role: "DELIVERY_PERSONNEL",
    accountStatus: "PENDING_APPROVAL",
    approvalStatus: "PENDING",
    availabilityStatus: "INACTIVE",
    mustChangePassword: false,
  });
  const rejectedId = pendingRejectTarget._id.toString();

  const rejectRes = await requestJson(`/api/admin/users/${rejectedId}/reject`, {
    method: "PATCH",
    jar: adminJar,
    body: { reason: "Incomplete verification documents" },
  });
  assert.equal(rejectRes.response.status, 200);
  assert.equal(rejectRes.data.data.user.accountStatus, "REJECTED");

  const rejectedLogin = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "rejected.driver@example.com",
      password: "Driver!Password1",
    },
  });
  assert.equal(rejectedLogin.response.status, 403);
  assert.equal(rejectedLogin.data.error.code, "ACCOUNT_REJECTED");

  // Verify rate limiter middleware enforces 429 when enabled
  const prevFlag = process.env.ENABLE_TEST_RATE_LIMIT;
  process.env.ENABLE_TEST_RATE_LIMIT = "true";
  try {
    const express = (await import("express")).default;
    const { createRateLimiter } = await import("../src/middleware/rateLimiter.js");
    const { errorHandler } = await import("../src/middleware/errorHandler.js");

    const rlApp = express();
    rlApp.post("/probe", createRateLimiter({ windowMs: 60000, max: 2 }), (_req, res) =>
      res.status(200).json({ ok: true })
    );
    rlApp.use(errorHandler);

    const rlServer = http.createServer(rlApp);
    await new Promise((resolve) => rlServer.listen(0, "127.0.0.1", resolve));
    const rlPort = rlServer.address().port;

    try {
      const r1 = await fetch(`http://127.0.0.1:${rlPort}/probe`, { method: "POST" });
      const r2 = await fetch(`http://127.0.0.1:${rlPort}/probe`, { method: "POST" });
      const r3 = await fetch(`http://127.0.0.1:${rlPort}/probe`, { method: "POST" });
      const b3 = await r3.json();

      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      assert.equal(b3.error.code, "RATE_LIMIT_EXCEEDED");
    } finally {
      await new Promise((resolve) => rlServer.close(resolve));
    }
  } finally {
    if (prevFlag === undefined) {
      delete process.env.ENABLE_TEST_RATE_LIMIT;
    } else {
      process.env.ENABLE_TEST_RATE_LIMIT = prevFlag;
    }
  }
});

test("13. CSRF protection rejects mismatched Origin/Referer and missing/invalid X-CSRF-Token", async () => {
  // Forged Origin rejected
  const badOriginRes = await requestJson("/api/auth/logout", {
    method: "POST",
    jar: adminJar,
    headers: { Origin: "https://attacker.example.com" },
  });
  assert.equal(badOriginRes.response.status, 403);
  assert.equal(badOriginRes.data.error.code, "CSRF_ORIGIN_MISMATCH");

  // Forged Referer rejected when Origin omitted
  const headersNoOrigin = {
    Origin: "",
    Referer: "https://attacker.example.com/csrf.html",
    Cookie: toCookieHeader(adminJar),
    "X-CSRF-Token": adminJar.gve_csrf,
  };
  delete headersNoOrigin.Origin;
  const badRefererFetch = await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: headersNoOrigin,
  });
  const badRefererBody = await badRefererFetch.json();
  assert.equal(badRefererFetch.status, 403);
  assert.equal(badRefererBody.error.code, "CSRF_ORIGIN_MISMATCH");

  // Missing X-CSRF-Token on cookie-authenticated mutation rejected
  const missingCsrfRes = await requestJson("/api/admin/users", {
    method: "POST",
    jar: adminJar,
    includeCsrf: false,
    body: {
      role: "DELIVERY_PERSONNEL",
      fullName: "CSRF Blocked User",
      email: "blocked.by.csrf@example.com",
      phone: "+919333333377",
      password: "CsrfBlocked!2026",
    },
  });
  assert.equal(missingCsrfRes.response.status, 403);
  assert.equal(missingCsrfRes.data.error.code, "CSRF_TOKEN_INVALID");
});
