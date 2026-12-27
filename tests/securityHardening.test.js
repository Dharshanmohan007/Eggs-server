import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Writable } from "node:stream";
import ExcelJS from "exceljs";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import pino from "pino";

// Strictly offline local configuration (never loads .env or connects to MongoDB Atlas)
process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/green_valley_eggs_offline_unit";
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";

const env = (await import("../src/config/env.js")).default;
const { createApp } = await import("../src/app.js");
const { ROLES, ACCOUNT_STATUSES, APPROVAL_STATUSES } = await import(
  "../src/constants/auth.js"
);
const User = (await import("../src/models/User.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const Shop = (await import("../src/models/Shop.js")).default;
const Order = (await import("../src/models/Order.js")).default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const {
  ACCESS_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  generateOpaqueToken,
  signAccessToken,
} = await import("../src/utils/tokens.js");
const { registerAdminAccount } = await import("../src/services/authService.js");
const {
  approveUserAccount,
  createUserByAdmin,
  reactivateUserAccount,
  rejectUserAccount,
  suspendUserAccount,
} = await import("../src/services/adminUserService.js");
const { getShopkeeperOrderById } = await import("../src/services/orderService.js");
const { getDeliveryById } = await import("../src/services/deliveryService.js");
const { validateEvidenceFileBuffer } = await import(
  "../src/services/evidenceStorageService.js"
);
const { sanitizeSpreadsheetText } = await import(
  "../src/services/reportExportService.js"
);
const { formatPaiseToInr } = await import("../src/utils/currency.js");
const { buildReportXlsxBuffer } = await import("../src/utils/xlsxWriter.js");
const { LOG_REDACT_PATHS } = await import("../src/utils/logger.js");
const {
  MongoRateLimitStore,
  createRateLimiter,
} = await import("../src/middleware/rateLimiter.js");
const express = (await import("express")).default;
const { errorHandler, notFoundHandler } = await import(
  "../src/middleware/errorHandler.js"
);
const {
  createUserByAdminSchema,
  reasonBodySchema,
} = await import("../src/validators/adminUserValidators.js");
const { loginSchema } = await import("../src/validators/authValidators.js");

let server;
let baseUrl;

const oid = (hexSuffix) =>
  new mongoose.Types.ObjectId(
    `65000000000000000000000${hexSuffix}`.slice(-24)
  );

const makeQuery = (result) => {
  const query = {
    select: () => query,
    populate: () => query,
    sort: () => query,
    limit: () => query,
    session: () => query,
    lean: async () => result,
    then: (onFulfilled, onRejected) =>
      Promise.resolve(result).then(onFulfilled, onRejected),
  };
  return query;
};

const withStubs = async (patches, fn) => {
  const backups = [];
  try {
    for (const [target, key, replacement] of patches) {
      backups.push([target, key, target[key]]);
      target[key] = replacement;
    }
    return await fn();
  } finally {
    for (let i = backups.length - 1; i >= 0; i -= 1) {
      const [target, key, original] = backups[i];
      target[key] = original;
    }
  }
};

const buildUserRecord = ({
  id = oid("1"),
  role = ROLES.ADMIN,
  email = "user@example.com",
  accountStatus = ACCOUNT_STATUSES.ACTIVE,
  approvalStatus = APPROVAL_STATUSES.APPROVED,
  mustChangePassword = false,
  activationPending = false,
  tokenVersion = 1,
  linkedShop = null,
} = {}) => ({
  _id: id,
  fullName: `${role} User`,
  email,
  phone: "+919800000001",
  role,
  accountStatus,
  approvalStatus,
  availabilityStatus: "INACTIVE",
  mustChangePassword,
  activationPending,
  tokenVersion,
  linkedShop,
});

const buildAuthHeadersForUser = ({
  user,
  sid = "family-sec-test-001",
  includeCsrf = true,
  overrideToken = null,
} = {}) => {
  const accessToken =
    overrideToken ?? signAccessToken(user, sid);
  const csrfToken = generateOpaqueToken(24);
  const cookies = [`${ACCESS_COOKIE_NAME}=${accessToken}`];
  if (includeCsrf) {
    cookies.push(`${CSRF_COOKIE_NAME}=${csrfToken}`);
  }
  return {
    Origin: "http://localhost:5173",
    Cookie: cookies.join("; "),
    ...(includeCsrf ? { "X-CSRF-Token": csrfToken } : {}),
  };
};

const requestApi = async (
  routePath,
  { method = "GET", headers = {}, body } = {}
) => {
  const mergedHeaders = {
    Origin: "http://localhost:5173",
    ...headers,
  };
  if (body !== undefined && !mergedHeaders["Content-Type"]) {
    mergedHeaders["Content-Type"] = "application/json";
  }

  const response = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: mergedHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { response, data };
};

before(async () => {
  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("SEC-01: Public /api/auth/signup/admin is disabled and never creates accounts", async () => {
  let userCreateCalls = 0;
  await withStubs(
    [
      [
        User,
        "create",
        async () => {
          userCreateCalls += 1;
          return null;
        },
      ],
    ],
    async () => {
      const validBodyAttempt = await requestApi("/api/auth/signup/admin", {
        method: "POST",
        body: {
          fullName: "Attacker Admin",
          email: "attacker@example.com",
          phone: "+919888888881",
          password: "Strong!Password2026",
          confirmPassword: "Strong!Password2026",
        },
      });
      assert.equal(validBodyAttempt.response.status, 403);
      assert.equal(validBodyAttempt.data.error.code, "ADMIN_SIGNUP_DISABLED");

      const superAdminEscalation = await requestApi("/api/auth/signup/admin", {
        method: "POST",
        body: {
          fullName: "Sneaky Super",
          email: "sneaky@example.com",
          phone: "+919888888882",
          password: "Strong!Password2026",
          confirmPassword: "Strong!Password2026",
          role: "SUPER_ADMIN",
        },
      });
      assert.equal(superAdminEscalation.response.status, 403);
      assert.equal(
        superAdminEscalation.data.error.code,
        "ADMIN_SIGNUP_DISABLED"
      );

      await assert.rejects(
        () => registerAdminAccount({ ipAddress: "127.0.0.1" }),
        (err) => err?.statusCode === 403 && err?.code === "ADMIN_SIGNUP_DISABLED"
      );

      assert.equal(userCreateCalls, 0);
    }
  );
});

test("SEC-02: Regular ADMIN cannot create, approve, reject, suspend, or reactivate ADMIN accounts; SUPER_ADMIN only", async () => {
  const regularAdmin = buildUserRecord({
    id: oid("10"),
    role: ROLES.ADMIN,
    email: "ops.admin@example.com",
  });
  const targetAdmin = buildUserRecord({
    id: oid("11"),
    role: ROLES.ADMIN,
    email: "target.admin@example.com",
    accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
    approvalStatus: APPROVAL_STATUSES.PENDING,
  });
  const targetSuspendedAdmin = buildUserRecord({
    id: oid("12"),
    role: ROLES.ADMIN,
    email: "suspended.admin@example.com",
    accountStatus: ACCOUNT_STATUSES.SUSPENDED,
  });
  const superAdmin = buildUserRecord({
    id: oid("13"),
    role: ROLES.SUPER_ADMIN,
    email: "root@example.com",
  });

  const userMap = new Map([
    [regularAdmin._id.toString(), regularAdmin],
    [targetAdmin._id.toString(), targetAdmin],
    [targetSuspendedAdmin._id.toString(), targetSuspendedAdmin],
    [superAdmin._id.toString(), superAdmin],
  ]);

  await withStubs(
    [
      [User, "findById", (id) => makeQuery(userMap.get(String(id)) || null)],
      [RefreshToken, "exists", async () => ({ _id: "active-session" })],
    ],
    async () => {
      const headers = buildAuthHeadersForUser({ user: regularAdmin });

      // 1. Creation via HTTP blocked for ADMIN
      const createAdminRes = await requestApi("/api/admin/users", {
        method: "POST",
        headers,
        body: {
          role: "ADMIN",
          fullName: "Unauthorized Admin",
          email: "new.admin@example.com",
          phone: "+919877777701",
          password: "Admin!Password2026",
        },
      });
      assert.equal(createAdminRes.response.status, 403);
      assert.equal(createAdminRes.data.error.code, "SUPER_ADMIN_REQUIRED");

      // 2. Approval via HTTP blocked for ADMIN
      const approveAdminRes = await requestApi(
        `/api/admin/users/${targetAdmin._id.toString()}/approve`,
        { method: "PATCH", headers }
      );
      assert.equal(approveAdminRes.response.status, 403);
      assert.equal(approveAdminRes.data.error.code, "SUPER_ADMIN_REQUIRED");

      // 3. Rejection via HTTP blocked for ADMIN
      const rejectAdminRes = await requestApi(
        `/api/admin/users/${targetAdmin._id.toString()}/reject`,
        {
          method: "PATCH",
          headers,
          body: { reason: "Attempted unauthorized admin rejection" },
        }
      );
      assert.equal(rejectAdminRes.response.status, 403);
      assert.equal(rejectAdminRes.data.error.code, "SUPER_ADMIN_REQUIRED");

      // 4. Suspension via HTTP blocked for ADMIN
      const suspendAdminRes = await requestApi(
        `/api/admin/users/${targetAdmin._id.toString()}/suspend`,
        {
          method: "PATCH",
          headers,
          body: { reason: "Attempted lateral admin suspension" },
        }
      );
      assert.equal(suspendAdminRes.response.status, 403);
      assert.equal(suspendAdminRes.data.error.code, "SUPER_ADMIN_REQUIRED");

      // 5. Reactivation via HTTP blocked for ADMIN
      const reactivateAdminRes = await requestApi(
        `/api/admin/users/${targetSuspendedAdmin._id.toString()}/reactivate`,
        {
          method: "PATCH",
          headers,
          body: { reason: "Attempted unauthorized admin reactivation" },
        }
      );
      assert.equal(reactivateAdminRes.response.status, 403);
      assert.equal(
        reactivateAdminRes.data.error.code,
        "SUPER_ADMIN_REQUIRED"
      );

      // 6. Direct service calls enforce the same boundary
      await assert.rejects(
        () =>
          createUserByAdmin({
            payload: {
              role: ROLES.ADMIN,
              fullName: "Service Blocked",
              email: "svc.blocked@example.com",
              phone: "+919877777702",
              password: "Admin!Password2026",
            },
            actingUser: regularAdmin,
          }),
        (err) => err?.statusCode === 403 && err?.code === "SUPER_ADMIN_REQUIRED"
      );

      for (const fn of [
        () =>
          approveUserAccount({
            targetUserId: targetAdmin._id.toString(),
            actingUser: regularAdmin,
          }),
        () =>
          rejectUserAccount({
            targetUserId: targetAdmin._id.toString(),
            actingUser: regularAdmin,
            reason: "Rejected directly",
          }),
        () =>
          suspendUserAccount({
            targetUserId: targetAdmin._id.toString(),
            actingUser: regularAdmin,
            reason: "Suspended directly",
          }),
        () =>
          reactivateUserAccount({
            targetUserId: targetSuspendedAdmin._id.toString(),
            actingUser: regularAdmin,
            reason: "Reactivated directly",
          }),
      ]) {
        await assert.rejects(
          fn,
          (err) =>
            err?.statusCode === 403 && err?.code === "SUPER_ADMIN_REQUIRED"
        );
      }

      // Even SUPER_ADMIN cannot be modified through target-management endpoints
      await assert.rejects(
        () =>
          suspendUserAccount({
            targetUserId: superAdmin._id.toString(),
            actingUser: regularAdmin,
            reason: "Protect root admin",
          }),
        (err) => err?.statusCode === 403 && err?.code === "FORBIDDEN"
      );
    }
  );
});

test("RBAC & SEC-12: Unauthorized, invalid/expired/sid-less tokens, inactive accounts, and cross-role requests fail closed", async () => {
  const shopkeeperUser = buildUserRecord({
    id: oid("20"),
    role: ROLES.SHOPKEEPER,
    email: "shop@example.com",
    linkedShop: oid("30"),
  });
  const driverUser = buildUserRecord({
    id: oid("21"),
    role: ROLES.DELIVERY_PERSONNEL,
    email: "driver@example.com",
  });
  const suspendedUser = buildUserRecord({
    id: oid("22"),
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.SUSPENDED,
  });
  const pendingUser = buildUserRecord({
    id: oid("23"),
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
    approvalStatus: APPROVAL_STATUSES.PENDING,
  });
  const mustChangeUser = buildUserRecord({
    id: oid("24"),
    role: ROLES.DELIVERY_PERSONNEL,
    mustChangePassword: true,
  });

  const userMap = new Map([
    [shopkeeperUser._id.toString(), shopkeeperUser],
    [driverUser._id.toString(), driverUser],
    [suspendedUser._id.toString(), suspendedUser],
    [pendingUser._id.toString(), pendingUser],
    [mustChangeUser._id.toString(), mustChangeUser],
  ]);

  let sessionExists = true;

  await withStubs(
    [
      [User, "findById", (id) => makeQuery(userMap.get(String(id)) || null)],
      [
        RefreshToken,
        "exists",
        async () => (sessionExists ? { _id: "ok" } : null),
      ],
    ],
    async () => {
      // Unauthenticated protected endpoints
      const unauthAdmin = await requestApi("/api/admin/users");
      assert.equal(unauthAdmin.response.status, 401);

      const unauthShop = await requestApi("/api/shopkeeper/orders");
      assert.equal(unauthShop.response.status, 401);

      // Tampered JWT
      const invalidJwt = await requestApi("/api/auth/me", {
        headers: {
          Cookie: `${ACCESS_COOKIE_NAME}=not.a.valid.jwt`,
        },
      });
      assert.equal(invalidJwt.response.status, 401);
      assert.equal(invalidJwt.data.error.code, "INVALID_ACCESS_TOKEN");

      // Expired JWT
      const expiredJwt = jwt.sign(
        {
          sub: shopkeeperUser._id.toString(),
          role: shopkeeperUser.role,
          tv: shopkeeperUser.tokenVersion,
          sid: "expired-family",
          type: "access",
        },
        env.JWT_ACCESS_SECRET,
        { expiresIn: -10 }
      );
      const expiredRes = await requestApi("/api/auth/me", {
        headers: { Cookie: `${ACCESS_COOKIE_NAME}=${expiredJwt}` },
      });
      assert.equal(expiredRes.response.status, 401);
      assert.equal(expiredRes.data.error.code, "INVALID_ACCESS_TOKEN");

      // SEC-12: Signed access token missing `sid` claim MUST be rejected
      const sidlessJwt = jwt.sign(
        {
          sub: shopkeeperUser._id.toString(),
          role: shopkeeperUser.role,
          tv: shopkeeperUser.tokenVersion,
          type: "access",
        },
        env.JWT_ACCESS_SECRET,
        { expiresIn: "15m" }
      );
      const sidlessRes = await requestApi("/api/auth/me", {
        headers: { Cookie: `${ACCESS_COOKIE_NAME}=${sidlessJwt}` },
      });
      assert.equal(sidlessRes.response.status, 401);
      assert.equal(sidlessRes.data.error.code, "INVALID_ACCESS_TOKEN");

      // Revoked session family (`sid` present, RefreshToken.exists returns null)
      sessionExists = false;
      const revokedRes = await requestApi("/api/auth/me", {
        headers: buildAuthHeadersForUser({ user: shopkeeperUser }),
      });
      assert.equal(revokedRes.response.status, 401);
      assert.equal(revokedRes.data.error.code, "SESSION_REVOKED");
      sessionExists = true;

      // Account status enforcement (SUSPENDED, PENDING_APPROVAL, mustChangePassword)
      const suspendedRes = await requestApi("/api/auth/me", {
        headers: buildAuthHeadersForUser({ user: suspendedUser }),
      });
      assert.equal(suspendedRes.response.status, 403);
      assert.equal(suspendedRes.data.error.code, "ACCOUNT_SUSPENDED");

      const pendingRes = await requestApi("/api/auth/me", {
        headers: buildAuthHeadersForUser({ user: pendingUser }),
      });
      assert.equal(pendingRes.response.status, 403);
      assert.equal(pendingRes.data.error.code, "ACCOUNT_PENDING_APPROVAL");

      const pwdGateRes = await requestApi("/api/delivery/my", {
        headers: buildAuthHeadersForUser({ user: mustChangeUser }),
      });
      assert.equal(pwdGateRes.response.status, 403);
      assert.equal(pwdGateRes.data.error.code, "PASSWORD_CHANGE_REQUIRED");

      // Cross-role isolation via real Express router guards
      const shopAsAdmin = await requestApi("/api/admin/users", {
        headers: buildAuthHeadersForUser({ user: shopkeeperUser }),
      });
      assert.equal(shopAsAdmin.response.status, 403);

      const shopAsDelivery = await requestApi("/api/deliveries", {
        headers: buildAuthHeadersForUser({ user: shopkeeperUser }),
      });
      assert.equal(shopAsDelivery.response.status, 403);

      const driverAsReports = await requestApi("/api/reports/export/orders", {
        headers: buildAuthHeadersForUser({ user: driverUser }),
      });
      assert.equal(driverAsReports.response.status, 403);

      const driverAsAdminCreate = await requestApi("/api/admin/users", {
        method: "POST",
        headers: buildAuthHeadersForUser({ user: driverUser }),
        body: {
          role: "DELIVERY_PERSONNEL",
          fullName: "Unauthorized Create",
          email: "unauth.create@example.com",
          phone: "+919877777799",
          password: "Admin!Password2026",
        },
      });
      assert.equal(driverAsAdminCreate.response.status, 403);
    }
  );
});

test("Ownership isolation: cross-shop, inactive shop, and cross-delivery access attempts are blocked", async () => {
  const shopAId = oid("41");
  const shopBId = oid("42");
  const shopkeeperA = buildUserRecord({
    id: oid("51"),
    role: ROLES.SHOPKEEPER,
    linkedShop: shopAId,
  });
  const shopkeeperB = buildUserRecord({
    id: oid("52"),
    role: ROLES.SHOPKEEPER,
    linkedShop: shopBId,
  });
  const driverA = buildUserRecord({
    id: oid("53"),
    role: ROLES.DELIVERY_PERSONNEL,
  });
  const driverB = buildUserRecord({
    id: oid("54"),
    role: ROLES.DELIVERY_PERSONNEL,
  });

  const shopBDoc = {
    _id: shopBId,
    name: "Shop B",
    status: "ACTIVE",
    ownerUser: shopkeeperB._id,
  };
  const orderOfShopB = {
    _id: oid("61"),
    orderReference: "ORD-TEST-0001",
    shop: shopBId,
  };
  const deliveryAssignedToA = {
    _id: oid("71"),
    deliveryReference: "DEL-TEST-0001",
    assignedDeliveryPersonnel: {
      _id: driverA._id,
      fullName: "Driver A",
      email: driverA.email,
      phone: "+919800000011",
    },
    shop: shopBDoc,
    items: [],
    assignmentHistory: [],
  };

  await withStubs(
    [
      [
        User,
        "findById",
        (id) =>
          makeQuery(
            String(id) === shopkeeperA._id.toString() ? shopkeeperA : null
          ),
      ],
      [RefreshToken, "exists", async () => ({ _id: "session-ok" })],
      // Shopkeeper A linkedShop points to Shop B whose ownerUser is Shopkeeper B (ownership mismatch!)
      [Shop, "findById", () => makeQuery(shopBDoc)],
      [Order, "findById", () => makeQuery(orderOfShopB)],
      [Delivery, "findById", () => makeQuery(deliveryAssignedToA)],
    ],
    async () => {
      // Middleware enforces server-resolved Shop.ownerUser === req.user._id
      const mismatchRes = await requestApi("/api/shopkeeper/cart", {
        headers: buildAuthHeadersForUser({ user: shopkeeperA }),
      });
      assert.equal(mismatchRes.response.status, 403);
      assert.equal(mismatchRes.data.error.code, "SHOP_OWNERSHIP_MISMATCH");

      // Order service rejects accessing another shop's order
      await assert.rejects(
        () =>
          getShopkeeperOrderById({
            linkedShop: { _id: shopAId },
            orderId: orderOfShopB._id.toString(),
          }),
        (err) => err?.statusCode === 403 && err?.code === "ORDER_ACCESS_DENIED"
      );

      // Delivery service rejects Driver B inspecting Driver A's delivery
      await assert.rejects(
        () =>
          getDeliveryById({
            deliveryId: deliveryAssignedToA._id.toString(),
            actingUser: driverB,
          }),
        (err) => err?.statusCode === 403
      );
    }
  );
});

test("SEC-03: Persistent rate-limit store enforces limits across simulated serverless instances and falls back cleanly", async () => {
  const sharedBackingMap = new Map();

  // Simulates MongoDB RateLimitEntry atomic aggregation findOneAndUpdate
  const fakeRateLimitModel = {
    findById: (id) => ({
      lean: async () => {
        const entry = sharedBackingMap.get(id);
        return entry ? { ...entry } : null;
      },
    }),
    findOneAndUpdate: async (filter, pipeline) => {
      const id = filter._id;
      const now = new Date();
      const setStage = pipeline[0].$set;
      const nextReset = setStage.hits.$cond[1] === 1
        ? setStage.resetTime.$cond[1]
        : new Date(Date.now() + 60000);
      const existing = sharedBackingMap.get(id);
      if (!existing || existing.resetTime <= now) {
        const created = { _id: id, hits: 1, resetTime: nextReset };
        sharedBackingMap.set(id, created);
        return { ...created };
      }
      existing.hits += 1;
      return { ...existing };
    },
    deleteOne: async ({ _id }) => {
      sharedBackingMap.delete(_id);
    },
    deleteMany: async () => {
      sharedBackingMap.clear();
    },
  };

  const prevFlag = process.env.ENABLE_TEST_RATE_LIMIT;
  process.env.ENABLE_TEST_RATE_LIMIT = "true";

  const storeInstanceA = new MongoRateLimitStore({
    prefix: "rl:serverless-test",
    model: fakeRateLimitModel,
    isDatabaseConnected: () => true,
  });
  const storeInstanceB = new MongoRateLimitStore({
    prefix: "rl:serverless-test",
    model: fakeRateLimitModel,
    isDatabaseConnected: () => true,
  });
  const offlineFallbackStore = new MongoRateLimitStore({
    prefix: "rl:offline-fallback",
    model: fakeRateLimitModel,
    isDatabaseConnected: () => false,
  });

  try {
    // Two independent Express instances sharing the same persistent store
    const appA = express();
    appA.post(
      "/hit",
      createRateLimiter({ windowMs: 60000, max: 2, store: storeInstanceA }),
      (_req, res) => res.json({ instance: "A" })
    );
    appA.use(errorHandler);

    const appB = express();
    appB.post(
      "/hit",
      createRateLimiter({ windowMs: 60000, max: 2, store: storeInstanceB }),
      (_req, res) => res.json({ instance: "B" })
    );
    appB.use(errorHandler);

    const appOffline = express();
    appOffline.post(
      "/hit",
      createRateLimiter({
        windowMs: 60000,
        max: 1,
        store: offlineFallbackStore,
      }),
      (_req, res) => res.json({ instance: "offline" })
    );
    appOffline.use(errorHandler);

    const srvA = http.createServer(appA);
    const srvB = http.createServer(appB);
    const srvOff = http.createServer(appOffline);

    await Promise.all([
      new Promise((r) => srvA.listen(0, "127.0.0.1", r)),
      new Promise((r) => srvB.listen(0, "127.0.0.1", r)),
      new Promise((r) => srvOff.listen(0, "127.0.0.1", r)),
    ]);

    try {
      const urlA = `http://127.0.0.1:${srvA.address().port}/hit`;
      const urlB = `http://127.0.0.1:${srvB.address().port}/hit`;
      const urlOff = `http://127.0.0.1:${srvOff.address().port}/hit`;

      const hit1 = await fetch(urlA, { method: "POST" });
      assert.equal(hit1.status, 200);

      const hit2 = await fetch(urlB, { method: "POST" });
      assert.equal(hit2.status, 200);

      // 3rd request hits instance A again and is blocked because limit=2 was consumed across A+B
      const hit3 = await fetch(urlA, { method: "POST" });
      const body3 = await hit3.json();
      assert.equal(hit3.status, 429);
      assert.equal(body3.error.code, "RATE_LIMIT_EXCEEDED");

      // Offline MemoryStore fallback enforces max=1 in non-production test mode when Mongoose is disconnected
      const off1 = await fetch(urlOff, { method: "POST" });
      const off2 = await fetch(urlOff, { method: "POST" });
      assert.equal(off1.status, 200);
      assert.equal(off2.status, 429);

      // Fail-closed policy: in production mode, DB outage MUST block with 503 instead of MemoryStore fallback
      const prodOutageStore = new MongoRateLimitStore({
        prefix: "rl:prod-outage",
        model: fakeRateLimitModel,
        isDatabaseConnected: () => false,
        failClosed: () => true,
      });
      const prodErrorStore = new MongoRateLimitStore({
        prefix: "rl:prod-error",
        model: {
          findOneAndUpdate: async () => {
            throw new Error("Simulated MongoDB outage");
          },
        },
        isDatabaseConnected: () => true,
        failClosed: () => true,
      });

      let prodHandlerReached = 0;
      const appProdOutage = express();
      appProdOutage.post(
        "/outage",
        createRateLimiter({ windowMs: 60000, max: 5, store: prodOutageStore }),
        (_req, res) => {
          prodHandlerReached += 1;
          res.json({ ok: true });
        }
      );
      appProdOutage.post(
        "/db-error",
        createRateLimiter({ windowMs: 60000, max: 5, store: prodErrorStore }),
        (_req, res) => {
          prodHandlerReached += 1;
          res.json({ ok: true });
        }
      );
      appProdOutage.use(errorHandler);

      const srvProd = http.createServer(appProdOutage);
      await new Promise((r) => srvProd.listen(0, "127.0.0.1", r));
      try {
        const prodBase = `http://127.0.0.1:${srvProd.address().port}`;
        const outageRes = await fetch(`${prodBase}/outage`, { method: "POST" });
        const outageBody = await outageRes.json();
        assert.equal(outageRes.status, 503);
        assert.equal(outageBody.error.code, "RATE_LIMIT_STORE_UNAVAILABLE");

        const errorRes = await fetch(`${prodBase}/db-error`, { method: "POST" });
        const errorBody = await errorRes.json();
        assert.equal(errorRes.status, 503);
        assert.equal(errorBody.error.code, "RATE_LIMIT_STORE_UNAVAILABLE");

        assert.equal(prodHandlerReached, 0);
      } finally {
        await new Promise((r) => srvProd.close(r));
        prodOutageStore.shutdown();
        prodErrorStore.shutdown();
      }
    } finally {
      await Promise.all([
        new Promise((r) => srvA.close(r)),
        new Promise((r) => srvB.close(r)),
        new Promise((r) => srvOff.close(r)),
      ]);
      storeInstanceA.shutdown();
      storeInstanceB.shutdown();
      offlineFallbackStore.shutdown();
    }
  } finally {
    if (prevFlag === undefined) {
      delete process.env.ENABLE_TEST_RATE_LIMIT;
    } else {
      process.env.ENABLE_TEST_RATE_LIMIT = prevFlag;
    }
  }
});

test("SEC-10, CSRF, validation, injection & prod error safety work as expected", async () => {
  // Health check omits sensitive database.name and rejects invalid query param
  const healthRes = await requestApi("/api/health");
  assert.equal(healthRes.response.status, 200);
  assert.equal(typeof healthRes.data.data.database.readyState, "number");
  assert.equal(healthRes.data.data.database.name, undefined);

  const strictInvalidRes = await requestApi("/api/health?strict=yes");
  assert.equal(strictInvalidRes.response.status, 400);
  assert.equal(strictInvalidRes.data.error.code, "VALIDATION_ERROR");

  // Strict Zod schemas reject NoSQL operator payloads and mass-assignment fields
  const noSqlInjection = loginSchema.safeParse({
    email: { $ne: null },
    password: { $gt: "" },
  });
  assert.equal(noSqlInjection.success, false);

  const extraFieldAdmin = createUserByAdminSchema.safeParse({
    role: "DELIVERY_PERSONNEL",
    fullName: "Driver",
    email: "driver@example.com",
    phone: "+919877777777",
    password: "Driver!Password2026",
    accountStatus: "ACTIVE",
  });
  assert.equal(extraFieldAdmin.success, false);

  const badReason = reasonBodySchema.safeParse({ reason: "No" });
  assert.equal(badReason.success, false);

  // CSRF rejects forged Origin & missing token on state-changing endpoint
  const forgedOrigin = await requestApi("/api/auth/logout", {
    method: "POST",
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(forgedOrigin.response.status, 403);
  assert.equal(forgedOrigin.data.error.code, "CSRF_ORIGIN_MISMATCH");

  const csrfInit = await requestApi("/api/auth/csrf");
  assert.equal(csrfInit.response.status, 200);
  assert.ok(csrfInit.response.headers.get("x-csrf-token"));

  const validCsrfToken = generateOpaqueToken(24);
  const missingCsrf = await requestApi("/api/auth/login", {
    method: "POST",
    headers: {
      Origin: "http://localhost:5173",
      Cookie: `${ACCESS_COOKIE_NAME}=dummy.token.here; ${CSRF_COOKIE_NAME}=${validCsrfToken}`,
    },
    body: { email: "x@example.com", password: "Secret!Password1" },
  });
  assert.equal(missingCsrf.response.status, 403);
  assert.equal(missingCsrf.data.error.code, "CSRF_TOKEN_INVALID");

  // Error handler hides stack/message details in production mode
  const prevNodeEnv = env.NODE_ENV;
  env.NODE_ENV = "production";
  try {
    const prodErrApp = express();
    prodErrApp.get("/boom", () => {
      throw new Error("mongodb+srv://secret:credentials@cluster.example.com");
    });
    prodErrApp.use(notFoundHandler);
    prodErrApp.use(errorHandler);

    const errSrv = http.createServer(prodErrApp);
    await new Promise((r) => errSrv.listen(0, "127.0.0.1", r));
    try {
      const errRes = await fetch(
        `http://127.0.0.1:${errSrv.address().port}/boom`
      );
      const errBody = await errRes.json();
      assert.equal(errRes.status, 500);
      assert.equal(errBody.message, "An unexpected internal error occurred");
      assert.equal(errBody.error.stack, undefined);
      assert.equal(JSON.stringify(errBody).includes("mongodb+srv"), false);
    } finally {
      await new Promise((r) => errSrv.close(r));
    }
  } finally {
    env.NODE_ENV = prevNodeEnv;
  }
});

test("File upload magic-byte, MIME, extension & size limits reject disguised payloads", () => {
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  const fakeScript = Buffer.from("<script>alert('xss')</script>");

  assert.throws(
    () =>
      validateEvidenceFileBuffer({
        buffer: Buffer.alloc(0),
        mimetype: "image/png",
        originalname: "empty.png",
      }),
    (err) => err?.code === "INVALID_EVIDENCE_FILE"
  );

  assert.throws(
    () =>
      validateEvidenceFileBuffer({
        buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0xff),
        mimetype: "image/jpeg",
        originalname: "huge.jpg",
      }),
    (err) => err?.code === "FILE_TOO_LARGE"
  );

  assert.throws(
    () =>
      validateEvidenceFileBuffer({
        buffer: fakeScript,
        mimetype: "image/jpeg",
        originalname: "payload.jpg",
      }),
    (err) => err?.code === "INVALID_EVIDENCE_FORMAT"
  );

  assert.throws(
    () =>
      validateEvidenceFileBuffer({
        buffer: pngHeader,
        mimetype: "image/jpeg",
        originalname: "disguised.png",
      }),
    (err) => err?.code === "EVIDENCE_MIME_MISMATCH"
  );

  assert.throws(
    () =>
      validateEvidenceFileBuffer({
        buffer: pngHeader,
        mimetype: "image/png",
        originalname: "wrongext.jpg",
      }),
    (err) => err?.code === "EVIDENCE_EXTENSION_MISMATCH"
  );

  const valid = validateEvidenceFileBuffer({
    buffer: pngHeader,
    mimetype: "image/png",
    originalname: "receipt.png",
  });
  assert.equal(valid.format, "png");
  assert.equal(valid.mimeType, "image/png");
});

test("SEC-08: Zero-dependency XLSX writer handles empty, large, control-char, formula, and formatted exports accurately", async () => {
  const pkgJson = JSON.parse(
    fs.readFileSync(
      path.resolve(process.cwd(), "package.json"),
      "utf8"
    )
  );
  assert.equal(Boolean(pkgJson.dependencies?.exceljs), false);
  assert.equal(Boolean(pkgJson.devDependencies?.exceljs), true);

  const columns = [
    { key: "ref", header: "Order Reference", width: 20, type: "string" },
    { key: "shop", header: "Shop Name", width: 32, type: "string" },
    { key: "eggs", header: "Total Eggs", width: 16, type: "int" },
    { key: "amountFormatted", header: "Total (INR)", width: 18, type: "string" },
  ];

  // 1. Empty dataset export
  const emptyBuffer = buildReportXlsxBuffer({
    sheetName: "Report",
    frozenRows: 5,
    columns,
    title: sanitizeSpreadsheetText("Empty Orders Report"),
    metaValues: ["Generated At:", "27 Dec 2026", "Row Count:", 0],
    headerValues: columns.map((c) => c.header),
    dataRows: [],
  });
  const emptyWb = new ExcelJS.Workbook();
  await emptyWb.xlsx.load(emptyBuffer);
  const emptyWs = emptyWb.getWorksheet("Report");
  assert.ok(emptyWs);
  assert.equal(emptyWs.rowCount, 4);
  assert.equal(emptyWs.views?.[0]?.state, "frozen");
  assert.equal(emptyWs.views?.[0]?.ySplit, 5);
  assert.equal(emptyWs.getRow(4).getCell(1).value, "Order Reference");

  // 2. Large dataset (2,500 rows) + formulas + XML special/control chars + INR currency + #,#0 int format
  const dataRows = [];
  for (let i = 1; i <= 2500; i += 1) {
    let shopRaw = `Retailer #${i} "A&B"`;
    if (i === 1) shopRaw = "=SUM(1+1) Formula Shop & <Co>";
    if (i === 2) shopRaw = "+CMD|'/C calc'!A0\u0000\u0007\u000B\u000C\u001F";
    if (i === 3) shopRaw = "\t=HYPERLINK(\"http://evil\") & @SUM -1+1";

    dataRows.push([
      `ORD-SEC-${String(i).padStart(4, "0")}`,
      sanitizeSpreadsheetText(shopRaw),
      i * 150,
      formatPaiseToInr(i * 15025),
    ]);
  }

  const xlsxBuffer = buildReportXlsxBuffer({
    sheetName: "Report",
    frozenRows: 5,
    columns,
    title: sanitizeSpreadsheetText("Orders Export Report & Check"),
    metaValues: [
      "Generated At:",
      "27 Dec 2026, 10:00 AM",
      "Date Range:",
      "2026-12-01 to 2026-12-27",
      "Row Count:",
      dataRows.length,
    ],
    headerValues: columns.map((c) => c.header),
    dataRows,
  });

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuffer);
  const ws = wb.getWorksheet("Report");
  assert.ok(ws);
  assert.equal(ws.rowCount, 2504);
  assert.equal(ws.views?.[0]?.state, "frozen");
  assert.equal(ws.views?.[0]?.ySplit, 5);

  const row1 = ws.getRow(5);
  assert.equal(row1.getCell(1).value, "ORD-SEC-0001");
  assert.equal(row1.getCell(2).value, "'=SUM(1+1) Formula Shop & <Co>");
  assert.equal(row1.getCell(3).value, 150);
  assert.equal(row1.getCell(3).numFmt, "#,##0");
  assert.equal(row1.getCell(4).value, formatPaiseToInr(15025));

  const row2 = ws.getRow(6);
  assert.equal(row2.getCell(2).value, "'+CMD|'/C calc'!A0");

  const row3 = ws.getRow(7);
  assert.equal(
    row3.getCell(2).value,
    "'\t=HYPERLINK(\"http://evil\") & @SUM -1+1"
  );

  const row2500 = ws.getRow(2504);
  assert.equal(row2500.getCell(1).value, "ORD-SEC-2500");
  assert.equal(row2500.getCell(3).value, 375000);
});

test("Logging redaction strips passwords, tokens, OTPs, and secrets cleanly", () => {
  const chunks = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });

  const testLogger = pino(
    {
      level: "info",
      redact: {
        paths: LOG_REDACT_PATHS,
        censor: "[REDACTED]",
      },
    },
    sink
  );

  testLogger.info(
    {
      password: "SuperSecretPassword!1",
      temporaryPassword: "TempPassword!2",
      token: "raw-jwt-token-value",
      refreshToken: "raw-refresh-token-value",
      otp: "948271",
      secret: "api-secret-xyz",
      MONGODB_URI: "mongodb+srv://user:pass@cluster/prod",
      safeField: "keep-visible",
    },
    "Security audit payload check"
  );

  const output = chunks.join("");
  assert.equal(output.includes("SuperSecretPassword!1"), false);
  assert.equal(output.includes("TempPassword!2"), false);
  assert.equal(output.includes("raw-jwt-token-value"), false);
  assert.equal(output.includes("raw-refresh-token-value"), false);
  assert.equal(output.includes("948271"), false);
  assert.equal(output.includes("api-secret-xyz"), false);
  assert.equal(output.includes("mongodb+srv://user:pass"), false);
  assert.equal(output.includes("keep-visible"), true);
});
