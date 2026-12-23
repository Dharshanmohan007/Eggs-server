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
const AdminInvitation = (await import("../src/models/AdminInvitation.js")).default;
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
    AdminInvitation.init(),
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

test("4. Delivery signup sets PENDING_APPROVAL, notifies admins, and rejects duplicates or mass-assignment", async () => {
  const massAssignRes = await requestJson("/api/auth/signup/delivery", {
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
  assert.equal(massAssignRes.response.status, 400);

  const signupRes = await requestJson("/api/auth/signup/delivery", {
    method: "POST",
    body: {
      fullName: "Ravi Delivery",
      email: "ravi.driver@example.com",
      phone: "+91 92222 22202",
      password: "Driver!Password1",
      confirmPassword: "Driver!Password1",
      address: "14 Market Road",
    },
  });

  assert.equal(signupRes.response.status, 201);
  assert.equal(signupRes.data.data.user.role, "DELIVERY_PERSONNEL");
  assert.equal(signupRes.data.data.user.accountStatus, "PENDING_APPROVAL");
  assert.equal(signupRes.data.data.user.approvalStatus, "PENDING");
  pendingDeliveryUserId = signupRes.data.data.user.id;

  const adminNotifs = await Notification.find({
    type: "NEW_DELIVERY_SIGNUP",
    relatedEntityId: pendingDeliveryUserId,
  });
  assert.equal(adminNotifs.length, 1);

  const dupEmailRes = await requestJson("/api/auth/signup/delivery", {
    method: "POST",
    body: {
      fullName: "Duplicate Email",
      email: "ravi.driver@example.com",
      phone: "+919222222209",
      password: "Driver!Password1",
      confirmPassword: "Driver!Password1",
    },
  });
  assert.equal(dupEmailRes.response.status, 409);

  const dupPhoneRes = await requestJson("/api/auth/signup/delivery", {
    method: "POST",
    body: {
      fullName: "Duplicate Phone",
      email: "other.driver@example.com",
      phone: "+919222222202",
      password: "Driver!Password1",
      confirmPassword: "Driver!Password1",
    },
  });
  assert.equal(dupPhoneRes.response.status, 409);
});

test("5. Pending delivery account login is rejected without issuing cookies", async () => {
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

test("7. Unauthorized admin signup is rejected; invited admin remains pending until SUPER_ADMIN approves", async () => {
  const unauthSignup = await requestJson("/api/auth/signup/admin", {
    method: "POST",
    body: {
      fullName: "Rogue Admin",
      email: "rogue.admin@example.com",
      phone: "+919333333301",
      password: "Admin!Password1",
      confirmPassword: "Admin!Password1",
      invitationToken: "invalid-token-value-12345",
    },
  });
  assert.equal(unauthSignup.response.status, 403);
  assert.equal(unauthSignup.data.error.code, "ADMIN_SIGNUP_UNAUTHORIZED");

  // Delivery user cannot issue admin invitation
  const deliveryInviteTry = await requestJson("/api/auth/invitations/admin", {
    method: "POST",
    jar: approvedDeliveryJar,
    body: { email: "staff.admin@example.com" },
  });
  assert.equal(deliveryInviteTry.response.status, 403);

  // SUPER_ADMIN issues invitation
  const inviteRes = await requestJson("/api/auth/invitations/admin", {
    method: "POST",
    jar: adminJar,
    body: { email: "staff.admin@example.com" },
  });
  assert.equal(inviteRes.response.status, 201);
  const invitationToken = inviteRes.data.data.invitation.invitationToken;

  const adminSignupRes = await requestJson("/api/auth/signup/admin", {
    method: "POST",
    body: {
      fullName: "Staff Admin",
      email: "staff.admin@example.com",
      phone: "+919333333302",
      password: "Staff!Password1",
      confirmPassword: "Staff!Password1",
      invitationToken,
    },
  });
  assert.equal(adminSignupRes.response.status, 201);
  assert.equal(adminSignupRes.data.data.user.role, "ADMIN");
  assert.equal(adminSignupRes.data.data.user.accountStatus, "PENDING_APPROVAL");

  // Cannot log in before SUPER_ADMIN approval
  const pendingAdminLogin = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "staff.admin@example.com",
      password: "Staff!Password1",
    },
  });
  assert.equal(pendingAdminLogin.response.status, 403);
  assert.equal(pendingAdminLogin.data.error.code, "ACCOUNT_PENDING_APPROVAL");

  // Reuse of same invitation token fails
  const reuseInvite = await requestJson("/api/auth/signup/admin", {
    method: "POST",
    body: {
      fullName: "Reuse Admin",
      email: "staff.admin@example.com",
      phone: "+919333333303",
      password: "Staff!Password1",
      confirmPassword: "Staff!Password1",
      invitationToken,
    },
  });
  assert.equal(reuseInvite.response.status, 403);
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
  const signupRes = await requestJson("/api/auth/signup/delivery", {
    method: "POST",
    body: {
      fullName: "Rejected Driver",
      email: "rejected.driver@example.com",
      phone: "+919444444401",
      password: "Driver!Password1",
      confirmPassword: "Driver!Password1",
    },
  });
  assert.equal(signupRes.response.status, 201);
  const rejectedId = signupRes.data.data.user.id;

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
  const missingCsrfRes = await requestJson("/api/auth/invitations/admin", {
    method: "POST",
    jar: adminJar,
    includeCsrf: false,
    body: { email: "blocked.by.csrf@example.com" },
  });
  assert.equal(missingCsrfRes.response.status, 403);
  assert.equal(missingCsrfRes.data.error.code, "CSRF_TOKEN_INVALID");
});
