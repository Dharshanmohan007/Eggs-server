import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { PassThrough } from "node:stream";
import dotenv from "dotenv";
import pino from "pino";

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
  "green_valley_eggs_test_phase10"
);
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";
process.env.ASSIGNMENT_EXPIRY_MINUTES = "30";

const mongoose = (await import("mongoose")).default;
const { default: connectDatabase, disconnectDatabase } = await import(
  "../src/config/db.js"
);
const { createApp } = await import("../src/app.js");
const User = (await import("../src/models/User.js")).default;
const Shop = (await import("../src/models/Shop.js")).default;
const InventoryItem = (await import("../src/models/InventoryItem.js")).default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const DeliveryReconciliation = (
  await import("../src/models/DeliveryReconciliation.js")
).default;
const PaymentRecord = (await import("../src/models/PaymentRecord.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const { migratePhase10ShopOwnershipIndexes } = await import(
  "../src/migrations/phase10ShopOwnershipIndexes.js"
);
const { provisionShopkeeperForShop } = await import(
  "../src/services/shopService.js"
);
const { requireActiveLinkedShop } = await import(
  "../src/middleware/authMiddleware.js"
);
const { hashToken } = await import("../src/utils/tokens.js");
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  ASSIGNMENT_HISTORY_OUTCOMES,
  ASSIGNMENT_STATUSES,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_VERIFICATION_STATUSES,
  PRICE_SOURCES,
  RECONCILIATION_STATUSES,
  RESERVATION_STATUSES,
} = await import("../src/constants/delivery.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");
const { SHOP_STATUSES } = await import("../src/models/Shop.js");

let server;
let baseUrl;

let adminUser;
let driverUser;
let eggProduct;
let shopA;
let shopB;
let shopInactive;
let shopConcurrency;
let shopRollback;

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
      jar[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
    }
  }
  return jar;
};

const requestJson = async (path, { method = "GET", body, jar = {} } = {}) => {
  const headers = { Origin: "http://localhost:5173" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const cookieHeader = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }
  if (method !== "GET" && jar.gve_csrf) {
    headers["X-CSRF-Token"] = jar.gve_csrf;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  return { response, data, jar: parseSetCookies(response, jar) };
};

const loginAs = async (email, password) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
  return res.jar;
};

const extractTokenFromActivationUrl = (activationUrl) => {
  const parsed = new URL(activationUrl);
  assert.equal(parsed.origin, "http://localhost:5173");
  assert.equal(parsed.pathname, "/activate-account");
  const token = parsed.searchParams.get("token");
  assert.ok(token && token.length >= 32, "Expected 256-bit token in URL");
  return token;
};

const buildSnap = (shop) => ({
  shopName: shop.shopName,
  ownerName: shop.ownerName,
  phone: shop.phone,
  address: shop.address,
  area: shop.area || "",
  city: shop.city,
  state: shop.state || "",
  pincode: shop.pincode || "",
  latitude: null,
  longitude: null,
});

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    Shop.init(),
    InventoryItem.init(),
    Delivery.init(),
    DeliveryReconciliation.init(),
    PaymentRecord.init(),
    AuditLog.init(),
    Notification.init(),
    RefreshToken.init(),
  ]);

  const adminPass = "P10Admin!2026#";
  const driverPass = "P10Driver!2026#";

  adminUser = await User.create({
    fullName: "Phase10 Staff Admin",
    email: "p10.admin@example.com",
    phone: "+919710000001",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverUser = await User.create({
    fullName: "Phase10 Test Driver",
    email: "p10.driver@example.com",
    phone: "+919710000002",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    address: "42 Warehouse Lane, Bengaluru",
    mustChangePassword: false,
  });

  eggProduct = await InventoryItem.create({
    itemName: "Phase10 Farm White Eggs",
    eggType: "WHITE",
    grade: "LARGE",
    packagingConfig: { eggsPerTray: 30, traysPerBox: 6, traysPerRack: 10 },
    totalBaseEggs: 10000,
    reservedBaseEggs: 0,
    availableBaseEggs: 10000,
    minimumStockBaseEggs: 600,
    minimumStockConfig: { inputQuantity: 20, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  [shopA, shopB, shopInactive, shopConcurrency, shopRollback] = await Shop.create([
    {
      shopName: "Sunrise Mart Phase10",
      ownerName: "Arun Sharma",
      phone: "+919710000011",
      email: "sunrise.mart@example.com",
      address: "10 Market Road",
      area: "Indiranagar",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560038",
      status: SHOP_STATUSES.ACTIVE,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
    {
      shopName: "Harvest Grocers Phase10",
      ownerName: "Meena Nair",
      phone: "+919710000012",
      email: "harvest.grocers@example.com",
      address: "25 High Street",
      area: "Koramangala",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560034",
      status: SHOP_STATUSES.ACTIVE,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
    {
      shopName: "Dormant Store Phase10",
      ownerName: "Vikram Patel",
      phone: "+919710000013",
      address: "88 Closed Lane",
      area: "Jayanagar",
      city: "Bengaluru",
      status: SHOP_STATUSES.INACTIVE,
      deactivatedAt: new Date(),
      deactivatedBy: adminUser._id,
      deactivationReason: "Temporarily closed",
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
    {
      shopName: "Race Shop Phase10",
      ownerName: "Rohan Rao",
      phone: "+919710000014",
      address: "19 Race Road",
      city: "Bengaluru",
      status: SHOP_STATUSES.ACTIVE,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
    {
      shopName: "Rollback Shop Phase10",
      ownerName: "Kiran Verma",
      phone: "+919710000015",
      address: "77 Rollback Road",
      city: "Bengaluru",
      status: SHOP_STATUSES.ACTIVE,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
  ]);

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  adminJar = await loginAs(adminUser.email, adminPass);
  driverJar = await loginAs(driverUser.email, driverPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("1. Targeted Phase 10 index migration replaces conflicting legacy ownerUser_1 safely, aborts on duplicates, preserves unrelated indexes, and is idempotent", async () => {
  const capturedLogs = [];
  const logStream = new PassThrough();
  logStream.on("data", (chunk) => capturedLogs.push(chunk.toString("utf8")));
  const testLogger = pino({ level: "info" }, logStream);

  await Shop.collection.createIndex(
    { shopName: 1, city: 1 },
    { name: "shopName_1_city_1_preserve_test" }
  );
  await Shop.collection.dropIndex("ownerUser_1");
  await User.collection.dropIndex("linkedShop_1");

  await Shop.collection.createIndex(
    { ownerUser: 1 },
    { sparse: true, name: "ownerUser_1" }
  );

  // Create duplicate ownerUser records temporarily while non-unique index exists to test duplicate safety guard
  const fakeOwnerId = new mongoose.Types.ObjectId();
  const [dup1, dup2] = await Shop.collection
    .insertMany([
      {
        shopName: "Dup Temp 1",
        ownerName: "Dup Owner",
        phone: "+919710099901",
        address: "Dup Addr 1",
        city: "Bengaluru",
        status: SHOP_STATUSES.ACTIVE,
        ownerUser: fakeOwnerId,
        createdBy: adminUser._id,
        updatedBy: adminUser._id,
      },
      {
        shopName: "Dup Temp 2",
        ownerName: "Dup Owner",
        phone: "+919710099902",
        address: "Dup Addr 2",
        city: "Bengaluru",
        status: SHOP_STATUSES.ACTIVE,
        ownerUser: fakeOwnerId,
        createdBy: adminUser._id,
        updatedBy: adminUser._id,
      },
    ])
    .then((r) => [r.insertedIds[0], r.insertedIds[1]]);

  await assert.rejects(
    () => migratePhase10ShopOwnershipIndexes({ loggerInstance: testLogger }),
    /duplicate non-null Shop\.ownerUser links detected/
  );

  await Shop.collection.deleteMany({ _id: { $in: [dup1, dup2] } });

  const firstRun = await migratePhase10ShopOwnershipIndexes({
    loggerInstance: testLogger,
  });
  assert.equal(firstRun.droppedLegacyOwnerIndex, true);
  assert.equal(firstRun.shopOwnerIndexName, "ownerUser_1");
  assert.equal(firstRun.userLinkedShopIndexName, "linkedShop_1");

  const secondRun = await migratePhase10ShopOwnershipIndexes({
    loggerInstance: testLogger,
  });
  assert.equal(secondRun.droppedLegacyOwnerIndex, false);

  const shopIndexes = await Shop.collection.indexes();
  assert.ok(
    shopIndexes.some((idx) => idx.name === "shopName_1_city_1_preserve_test"),
    "Unrelated indexes must remain untouched"
  );
  const ownerIdx = shopIndexes.find((idx) => idx.name === "ownerUser_1");
  assert.equal(ownerIdx.unique, true);
  assert.equal(ownerIdx.partialFilterExpression?.ownerUser?.$type, "objectId");

  const userIndexes = await User.collection.indexes();
  const linkedIdx = userIndexes.find((idx) => idx.name === "linkedShop_1");
  assert.equal(linkedIdx.unique, true);
  assert.equal(linkedIdx.partialFilterExpression?.linkedShop?.$type, "objectId");

  // Drop temporary test index after verifying preservation
  await Shop.collection.dropIndex("shopName_1_city_1_preserve_test");
  assert.ok(capturedLogs.length > 0);
});

test("2. Admin-only Shopkeeper provisioning, 1:1 DB uniqueness, inactive-shop blocking, non-SHOPKEEPER guard, and zero secret/token leakage", async () => {
  // Driver forbidden
  const driverAttempt = await requestJson(`/api/shops/${shopA._id}/shopkeeper`, {
    method: "POST",
    body: {
      fullName: "Unauthorized Attempt",
      email: "unauth.sk@example.com",
      phone: "+919710000100",
    },
    jar: driverJar,
  });
  assert.equal(driverAttempt.response.status, 403);

  // Cannot provision for INACTIVE shop
  const inactiveAttempt = await requestJson(
    `/api/shops/${shopInactive._id}/shopkeeper`,
    {
      method: "POST",
      body: {
        fullName: "Inactive Shop Owner",
        email: "inactive.sk@example.com",
        phone: "+919710000101",
      },
      jar: adminJar,
    }
  );
  assert.equal(inactiveAttempt.response.status, 400);
  assert.equal(inactiveAttempt.data.error?.code, "INACTIVE_SHOP");

  // Valid admin provisioning for shopA
  const provRes = await requestJson(`/api/shops/${shopA._id}/shopkeeper`, {
    method: "POST",
    body: {
      fullName: "Arun Shopkeeper",
      email: "arun.shopkeeper@example.com",
      phone: "+91 9710000201",
      address: "10 Market Road, Bengaluru",
    },
    jar: adminJar,
  });
  assert.equal(provRes.response.status, 201);
  assert.equal(provRes.data.data.user.role, ROLES.SHOPKEEPER);
  assert.equal(provRes.data.data.user.linkedShop, shopA._id.toString());
  assert.equal(provRes.data.data.user.activationPending, true);
  assert.equal(provRes.data.data.user.activatedAt, null);
  assert.ok(provRes.data.data.activationSetup?.activationUrl);

  const rawToken1 = extractTokenFromActivationUrl(
    provRes.data.data.activationSetup.activationUrl
  );
  const createdSkId = provRes.data.data.user.id;

  // Verify DB stores ONLY SHA-256 hash, never raw token, and User JSON/queries hide secrets
  const dbUserWithSecrets = await User.findById(createdSkId).select(
    "+activationTokenHash +activationTokenExpiresAt +password"
  );
  assert.equal(dbUserWithSecrets.activationTokenHash, hashToken(rawToken1));
  assert.notEqual(dbUserWithSecrets.activationTokenHash, rawToken1);

  const userJsonString = JSON.stringify(dbUserWithSecrets.toJSON());
  assert.equal(userJsonString.includes(rawToken1), false);
  assert.equal(userJsonString.includes(dbUserWithSecrets.activationTokenHash), false);
  assert.equal(userJsonString.includes("activationTokenHash"), false);

  // Verify GET /api/shops/:id, GET /api/admin/users, AuditLog, and Notification never contain raw token
  const [shopDetailRes, adminUsersRes, auditLogs, notifications] =
    await Promise.all([
      requestJson(`/api/shops/${shopA._id}`, { jar: adminJar }),
      requestJson("/api/admin/users?role=SHOPKEEPER", { jar: adminJar }),
      AuditLog.find({ entityId: shopA._id }).lean(),
      Notification.find({ recipient: createdSkId }).lean(),
    ]);

  assert.equal(shopDetailRes.response.status, 200);
  assert.equal(
    shopDetailRes.data.data.shop.ownerUser.activationPending,
    true
  );
  assert.equal(
    JSON.stringify(shopDetailRes.data).includes(rawToken1),
    false
  );
  assert.equal(
    JSON.stringify(adminUsersRes.data).includes(rawToken1),
    false
  );
  assert.equal(JSON.stringify(auditLogs).includes(rawToken1), false);
  assert.equal(notifications.length, 1);
  assert.equal(
    notifications[0].type,
    NOTIFICATION_TYPES.SHOPKEEPER_ACCOUNT_LINKED
  );
  assert.equal(JSON.stringify(notifications).includes(rawToken1), false);

  // Cannot provision second Shopkeeper for Shop A
  const dupShopRes = await requestJson(`/api/shops/${shopA._id}/shopkeeper`, {
    method: "POST",
    body: {
      fullName: "Second Owner",
      email: "second.owner@example.com",
      phone: "+919710000202",
    },
    jar: adminJar,
  });
  assert.equal(dupShopRes.response.status, 409);
  assert.equal(dupShopRes.data.error?.code, "SHOP_ALREADY_HAS_OWNER");

  // Cannot reuse Shopkeeper A's phone/email on Shop B
  const dupPhoneRes = await requestJson(`/api/shops/${shopB._id}/shopkeeper`, {
    method: "POST",
    body: {
      fullName: "Dup Contact",
      email: "distinct@example.com",
      phone: "+919710000201",
    },
    jar: adminJar,
  });
  assert.equal(dupPhoneRes.response.status, 409);

  // Model guard blocks attaching linkedShop to non-SHOPKEEPER
  await assert.rejects(
    () =>
      User.create({
        fullName: "Invalid Driver Link",
        email: "bad.link@example.com",
        phone: "+919710000299",
        password: "ValidPassword!1",
        role: ROLES.DELIVERY_PERSONNEL,
        linkedShop: shopB._id,
      }),
    /Only SHOPKEEPER accounts can be linked to a shop/
  );

  // DB partial unique index blocks duplicate ownerUser / linkedShop even bypassing service
  await assert.rejects(
    () =>
      Shop.collection.updateOne(
        { _id: shopB._id },
        { $set: { ownerUser: new mongoose.Types.ObjectId(createdSkId) } }
      ),
    (err) => err.code === 11000
  );

  // Store token1 on module closure via user record or test state check next
  shopA._testRawToken1 = rawToken1;
  shopA._testSkId = createdSkId;
});

test("3. Activation lifecycle: pre-activation login blocked, reissue invalidates old link, expiry enforced, concurrent single-use activation race", async () => {
  // Unactivated shopkeeper cannot log in (receives 401 & no session cookies)
  const preLoginRes = await requestJson("/api/auth/login", {
    method: "POST",
    body: {
      email: "arun.shopkeeper@example.com",
      password: "SomePassword!123",
    },
  });
  assert.equal(preLoginRes.response.status, 401);
  assert.equal(preLoginRes.data.error?.code, "INVALID_CREDENTIALS");
  assert.equal(preLoginRes.jar.gve_access, undefined);
  assert.equal(preLoginRes.jar.gve_refresh, undefined);

  // Reissue activation link
  const reissueRes = await requestJson(
    `/api/shops/${shopA._id}/shopkeeper/reissue-activation`,
    {
      method: "POST",
      jar: adminJar,
    }
  );
  assert.equal(reissueRes.response.status, 200);
  const rawToken2 = extractTokenFromActivationUrl(
    reissueRes.data.data.activationSetup.activationUrl
  );
  assert.notEqual(rawToken2, shopA._testRawToken1);

  // Prior token1 must be rejected immediately
  const oldTokenRes = await requestJson("/api/auth/activate-account", {
    method: "POST",
    body: {
      token: shopA._testRawToken1,
      password: "ShopPass!2026#",
      confirmPassword: "ShopPass!2026#",
    },
  });
  assert.equal(oldTokenRes.response.status, 400);
  assert.equal(
    oldTokenRes.data.error?.code,
    "INVALID_OR_EXPIRED_ACTIVATION_TOKEN"
  );

  // Expiry enforcement
  await User.updateOne(
    { _id: shopA._testSkId },
    { $set: { activationTokenExpiresAt: new Date(Date.now() - 60_000) } }
  );
  const expiredRes = await requestJson("/api/auth/activate-account", {
    method: "POST",
    body: {
      token: rawToken2,
      password: "ShopPass!2026#",
      confirmPassword: "ShopPass!2026#",
    },
  });
  assert.equal(expiredRes.response.status, 400);
  assert.equal(
    expiredRes.data.error?.code,
    "INVALID_OR_EXPIRED_ACTIVATION_TOKEN"
  );

  // Restore valid future expiry to test concurrent single-use activation
  await User.updateOne(
    { _id: shopA._testSkId },
    { $set: { activationTokenExpiresAt: new Date(Date.now() + 60 * 60_000) } }
  );

  const [actA, actB] = await Promise.all([
    requestJson("/api/auth/activate-account", {
      method: "POST",
      body: {
        token: rawToken2,
        password: "ShopPass!2026#",
        confirmPassword: "ShopPass!2026#",
      },
    }),
    requestJson("/api/auth/activate-account", {
      method: "POST",
      body: {
        token: rawToken2,
        password: "ShopPass!2026#",
        confirmPassword: "ShopPass!2026#",
      },
    }),
  ]);

  const statuses = [actA.response.status, actB.response.status].sort();
  assert.equal(statuses.filter((s) => s === 200).length, 1);
  const rejectedStatus = statuses.find((s) => s !== 200);
  assert.ok([400, 409].includes(rejectedStatus));

  // Third sequential reuse fails
  const reuseRes = await requestJson("/api/auth/activate-account", {
    method: "POST",
    body: {
      token: rawToken2,
      password: "ShopPass!2026#",
      confirmPassword: "ShopPass!2026#",
    },
  });
  assert.equal(reuseRes.response.status, 400);

  // Reissue after activation returns 409 ALREADY_ACTIVATED
  const reissueAfterRes = await requestJson(
    `/api/shops/${shopA._id}/shopkeeper/reissue-activation`,
    {
      method: "POST",
      jar: adminJar,
    }
  );
  assert.equal(reissueAfterRes.response.status, 409);
  assert.equal(reissueAfterRes.data.error?.code, "ALREADY_ACTIVATED");
});

test("4. Shopkeeper login, role boundaries, and Driver /api/delivery/profile completion", async () => {
  const skJar = await loginAs("arun.shopkeeper@example.com", "ShopPass!2026#");
  shopA._testJar = skJar;

  const profileRes = await requestJson("/api/shopkeeper/profile", {
    jar: skJar,
  });
  assert.equal(profileRes.response.status, 200);
  assert.equal(profileRes.data.data.user.role, ROLES.SHOPKEEPER);
  assert.equal(profileRes.data.data.user.activationPending, false);
  assert.ok(profileRes.data.data.user.activatedAt);
  assert.equal(profileRes.data.data.shop.id, shopA._id.toString());
  assert.equal(profileRes.data.data.shopStatusInfo.isInactive, false);

  // Strict RBAC isolation: Shopkeeper denied Admin, Driver, Delivery, Inventory, Reports
  const forbiddenPaths = [
    "/api/admin/dashboard",
    "/api/admin/users",
    "/api/admin/audit-logs",
    "/api/shops",
    `/api/shops/${shopB._id}`,
    "/api/inventory",
    "/api/deliveries",
    "/api/delivery/profile",
    "/api/reports/overview",
  ];

  for (const path of forbiddenPaths) {
    const res = await requestJson(path, { jar: skJar });
    assert.equal(
      res.response.status,
      403,
      `Expected 403 for SHOPKEEPER accessing ${path}, got ${res.response.status}`
    );
  }

  // Delivery personnel profile endpoint returns authenticated driver details cleanly
  const driverProfileRes = await requestJson("/api/delivery/profile", {
    jar: driverJar,
  });
  assert.equal(driverProfileRes.response.status, 200);
  assert.equal(
    driverProfileRes.data.data.user.role,
    ROLES.DELIVERY_PERSONNEL
  );
  assert.equal(
    driverProfileRes.data.data.user.email,
    "p10.driver@example.com"
  );

  // Driver denied Shopkeeper endpoints
  const driverSkProfile = await requestJson("/api/shopkeeper/profile", {
    jar: driverJar,
  });
  const driverSkDashboard = await requestJson("/api/shopkeeper/dashboard", {
    jar: driverJar,
  });
  assert.equal(driverSkProfile.response.status, 403);
  assert.equal(driverSkDashboard.response.status, 403);
});

test("5. Cross-shop isolation, financial accuracy (verified vs pending/rejected payments), and non-leakage of internal fields", async () => {
  // Provision & activate Shopkeeper B
  const provB = await requestJson(`/api/shops/${shopB._id}/shopkeeper`, {
    method: "POST",
    body: {
      fullName: "Meena Shopkeeper",
      email: "meena.shopkeeper@example.com",
      phone: "+919710000205",
    },
    jar: adminJar,
  });
  assert.equal(provB.response.status, 201);
  const tokenB = extractTokenFromActivationUrl(
    provB.data.data.activationSetup.activationUrl
  );
  const actB = await requestJson("/api/auth/activate-account", {
    method: "POST",
    body: {
      token: tokenB,
      password: "ShopBPass!2026#",
      confirmPassword: "ShopBPass!2026#",
    },
  });
  assert.equal(actB.response.status, 200);
  const skBJar = await loginAs("meena.shopkeeper@example.com", "ShopBPass!2026#");

  const now = new Date();
  const itemSnapshot = {
    inventoryItem: eggProduct._id,
    itemNameSnapshot: eggProduct.itemName,
    eggTypeSnapshot: eggProduct.eggType,
    gradeSnapshot: eggProduct.grade,
    requestedQuantity: 11,
    requestedUnit: INVENTORY_UNITS.TRAYS,
    conversionFactorUsed: 30,
    packagingSnapshot: eggProduct.packagingConfig,
    neededEggs: 330,
    dispatchedEggs: 340,
    pricePerEggPaise: 600,
    priceSource: PRICE_SOURCES.CATALOG,
  };

  // Shop A Delivery 1: Completed + approved reconciliation (300 delivered -> 180000 paise)
  const delA1 = await Delivery.create({
    deliveryReference: "GVE-P10-A1",
    shop: shopA._id,
    shopSnapshot: buildSnap(shopA),
    assignedDeliveryPersonnel: driverUser._id,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
    items: [itemSnapshot],
    totalRequestedBaseEggs: 330,
    deliveryStatus: DELIVERY_STATUSES.COMPLETED,
    assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
    reservationStatus: RESERVATION_STATUSES.CONVERTED_TO_DELIVERY,
    reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
    acceptedAt: now,
    dispatchedAt: now,
    reconciledAt: now,
    completedAt: now,
    adminNotes: "INTERNAL_SECRET_ADMIN_NOTE_DO_NOT_LEAK",
    assignmentHistory: [
      {
        cycle: 1,
        deliveryPersonnel: driverUser._id,
        assignedBy: adminUser._id,
        assignedAt: now,
        expiresAt: new Date(now.getTime() + 1800_000),
        outcome: ASSIGNMENT_HISTORY_OUTCOMES.REJECTED,
        respondedAt: now,
        reason: "INTERNAL_DRIVER_REJECTION_REASON_DO_NOT_LEAK",
      },
    ],
  });

  const recA1 = await DeliveryReconciliation.create({
    delivery: delA1._id,
    deliveryReference: delA1.deliveryReference,
    shop: shopA._id,
    shopSnapshot: {
      shopName: shopA.shopName,
      ownerName: shopA.ownerName,
      phone: shopA.phone,
      address: shopA.address,
      area: shopA.area,
      city: shopA.city,
    },
    assignedDeliveryPersonnel: driverUser._id,
    status: RECONCILIATION_STATUSES.APPROVED,
    originalSubmittedAt: now,
    submittedAt: now,
    submittedBy: driverUser._id,
    reviewedAt: now,
    reviewedBy: adminUser._id,
    items: [
      {
        inventoryItem: eggProduct._id,
        itemNameSnapshot: eggProduct.itemName,
        eggTypeSnapshot: eggProduct.eggType,
        gradeSnapshot: eggProduct.grade,
        requestedQuantitySnapshot: 11,
        requestedUnitSnapshot: INVENTORY_UNITS.TRAYS,
        dispatchedEggs: 340,
        deliveredEggs: 300,
        undeliveredEggs: 30,
        damagedEggs: 10,
        pendingWarehouseReturnEggs: 30,
        pendingDamageWriteOffEggs: 10,
      },
    ],
    totals: {
      dispatchedEggs: 340,
      deliveredEggs: 300,
      undeliveredEggs: 30,
      damagedEggs: 10,
      pendingWarehouseReturnEggs: 30,
      pendingDamageWriteOffEggs: 10,
    },
  });

  await PaymentRecord.create([
    {
      delivery: delA1._id,
      deliveryReference: delA1.deliveryReference,
      reconciliation: recA1._id,
      shop: shopA._id,
      shopSnapshot: {
        shopName: shopA.shopName,
        ownerName: shopA.ownerName,
        phone: shopA.phone,
        address: shopA.address,
        area: shopA.area,
        city: shopA.city,
      },
      assignedDeliveryPersonnel: driverUser._id,
      submittedBy: driverUser._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: now,
      amountPaise: 100000,
      paymentMethod: PAYMENT_METHODS.UPI,
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
      verifiedBy: adminUser._id,
      verifiedAt: now,
      evidence: {
        storageProvider: "CLOUDINARY",
        publicId: "PRIVATE_EVIDENCE_PUBLIC_ID_DO_NOT_LEAK",
        format: "jpg",
        mimeType: "image/jpeg",
        bytes: 12000,
        uploadedBy: driverUser._id,
        uploadedAt: now,
      },
    },
    {
      delivery: delA1._id,
      deliveryReference: delA1.deliveryReference,
      reconciliation: recA1._id,
      shop: shopA._id,
      shopSnapshot: {
        shopName: shopA.shopName,
        ownerName: shopA.ownerName,
        phone: shopA.phone,
        address: shopA.address,
        area: shopA.area,
        city: shopA.city,
      },
      assignedDeliveryPersonnel: driverUser._id,
      submittedBy: driverUser._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: now,
      amountPaise: 50000,
      paymentMethod: PAYMENT_METHODS.CASH,
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
    },
    {
      delivery: delA1._id,
      deliveryReference: delA1.deliveryReference,
      reconciliation: recA1._id,
      shop: shopA._id,
      shopSnapshot: {
        shopName: shopA.shopName,
        ownerName: shopA.ownerName,
        phone: shopA.phone,
        address: shopA.address,
        area: shopA.area,
        city: shopA.city,
      },
      assignedDeliveryPersonnel: driverUser._id,
      submittedBy: driverUser._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: now,
      amountPaise: 30000,
      paymentMethod: PAYMENT_METHODS.UPI,
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.REJECTED,
      rejectionReason: "INTERNAL_PAYMENT_REJECTION_DO_NOT_LEAK",
    },
  ]);

  // Shop A Delivery 2: Assigned, pending acceptance -> driver identity must remain hidden
  await Delivery.create({
    deliveryReference: "GVE-P10-A2",
    shop: shopA._id,
    shopSnapshot: buildSnap(shopA),
    assignedDeliveryPersonnel: driverUser._id,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
    items: [itemSnapshot],
    totalRequestedBaseEggs: 330,
    deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
    assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
    reservationStatus: RESERVATION_STATUSES.RESERVED,
    assignedAt: now,
  });

  // Shop B Delivery 1: Should never appear for Shopkeeper A
  const delB1 = await Delivery.create({
    deliveryReference: "GVE-P10-B1",
    shop: shopB._id,
    shopSnapshot: buildSnap(shopB),
    assignedDeliveryPersonnel: driverUser._id,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
    items: [
      {
        ...itemSnapshot,
        requestedQuantity: 5,
        neededEggs: 150,
        dispatchedEggs: 150,
      },
    ],
    totalRequestedBaseEggs: 150,
    deliveryStatus: DELIVERY_STATUSES.COMPLETED,
    assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
    reservationStatus: RESERVATION_STATUSES.CONVERTED_TO_DELIVERY,
    reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
    completedAt: now,
  });

  const recB1 = await DeliveryReconciliation.create({
    delivery: delB1._id,
    deliveryReference: delB1.deliveryReference,
    shop: shopB._id,
    shopSnapshot: {
      shopName: shopB.shopName,
      ownerName: shopB.ownerName,
      phone: shopB.phone,
      address: shopB.address,
      area: shopB.area,
      city: shopB.city,
    },
    assignedDeliveryPersonnel: driverUser._id,
    status: RECONCILIATION_STATUSES.APPROVED,
    originalSubmittedAt: now,
    submittedAt: now,
    submittedBy: driverUser._id,
    reviewedAt: now,
    reviewedBy: adminUser._id,
    items: [
      {
        inventoryItem: eggProduct._id,
        itemNameSnapshot: eggProduct.itemName,
        eggTypeSnapshot: eggProduct.eggType,
        gradeSnapshot: eggProduct.grade,
        requestedQuantitySnapshot: 5,
        requestedUnitSnapshot: INVENTORY_UNITS.TRAYS,
        dispatchedEggs: 150,
        deliveredEggs: 150,
        undeliveredEggs: 0,
        damagedEggs: 0,
        pendingWarehouseReturnEggs: 0,
        pendingDamageWriteOffEggs: 0,
      },
    ],
    totals: {
      dispatchedEggs: 150,
      deliveredEggs: 150,
      undeliveredEggs: 0,
      damagedEggs: 0,
      pendingWarehouseReturnEggs: 0,
      pendingDamageWriteOffEggs: 0,
    },
  });

  await PaymentRecord.create({
    delivery: delB1._id,
    deliveryReference: delB1.deliveryReference,
    reconciliation: recB1._id,
    shop: shopB._id,
    shopSnapshot: {
      shopName: shopB.shopName,
      ownerName: shopB.ownerName,
      phone: shopB.phone,
      address: shopB.address,
      area: shopB.area,
      city: shopB.city,
    },
    assignedDeliveryPersonnel: driverUser._id,
    submittedBy: driverUser._id,
    submittedByRole: ROLES.DELIVERY_PERSONNEL,
    submittedAt: now,
    amountPaise: 90000,
    paymentMethod: PAYMENT_METHODS.CASH,
    verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
    verifiedBy: adminUser._id,
    verifiedAt: now,
  });

  // Spoofed shopId query param rejected strictly
  const spoofRes = await requestJson(
    `/api/shopkeeper/dashboard?shopId=${shopB._id}`,
    { jar: shopA._testJar }
  );
  assert.equal(spoofRes.response.status, 400);

  // Shopkeeper A dashboard
  const dashARes = await requestJson("/api/shopkeeper/dashboard", {
    jar: shopA._testJar,
  });
  assert.equal(dashARes.response.status, 200);
  const { summary, deliveries } = dashARes.data.data;

  assert.equal(summary.totalDeliveries, 2);
  assert.equal(summary.activeDeliveries, 1);
  assert.equal(summary.completedDeliveries, 1);
  assert.equal(summary.totalApprovedDeliveredEggs, 300);
  // 300 * 600 = 180000 paise; verified = 100000; outstanding = 80000 (pending 50000 & rejected 30000 ignored)
  assert.equal(summary.totalBillablePaise, 180000);
  assert.equal(summary.totalVerifiedPaidPaise, 100000);
  assert.equal(summary.totalOutstandingPaise, 80000);

  const rowA1 = deliveries.find((d) => d.deliveryReference === "GVE-P10-A1");
  const rowA2 = deliveries.find((d) => d.deliveryReference === "GVE-P10-A2");
  assert.ok(rowA1 && rowA2);
  assert.equal(rowA1.deliveredEggs, 300);
  assert.equal(rowA1.undeliveredEggs, 30);
  assert.equal(rowA1.damagedEggs, 10);
  assert.equal(rowA1.driver.fullName, "Phase10 Test Driver");
  assert.equal(
    rowA1.billingSummary.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID
  );
  assert.equal(rowA2.driver, null);

  const rawDashAString = JSON.stringify(dashARes.data);
  assert.equal(rawDashAString.includes("GVE-P10-B1"), false);
  assert.equal(rawDashAString.includes(shopB.shopName), false);
  assert.equal(
    rawDashAString.includes("INTERNAL_SECRET_ADMIN_NOTE_DO_NOT_LEAK"),
    false
  );
  assert.equal(
    rawDashAString.includes("INTERNAL_DRIVER_REJECTION_REASON_DO_NOT_LEAK"),
    false
  );
  assert.equal(
    rawDashAString.includes("PRIVATE_EVIDENCE_PUBLIC_ID_DO_NOT_LEAK"),
    false
  );
  assert.equal(
    rawDashAString.includes("INTERNAL_PAYMENT_REJECTION_DO_NOT_LEAK"),
    false
  );

  // Shopkeeper B sees only Shop B
  const dashBRes = await requestJson("/api/shopkeeper/dashboard", {
    jar: skBJar,
  });
  assert.equal(dashBRes.response.status, 200);
  assert.equal(dashBRes.data.data.deliveries.length, 1);
  assert.equal(
    dashBRes.data.data.deliveries[0].deliveryReference,
    "GVE-P10-B1"
  );
  assert.equal(dashBRes.data.data.summary.totalBillablePaise, 90000);
  assert.equal(dashBRes.data.data.summary.totalVerifiedPaidPaise, 90000);
  assert.equal(dashBRes.data.data.summary.totalOutstandingPaise, 0);
});

test("6. INACTIVE shop preserves read-only historical access for linked active Shopkeeper while requireActiveLinkedShop blocks active mutations", async () => {
  const deactRes = await requestJson(`/api/shops/${shopA._id}/status`, {
    method: "PATCH",
    body: { status: SHOP_STATUSES.INACTIVE, reason: "Seasonal maintenance" },
    jar: adminJar,
  });
  assert.equal(deactRes.response.status, 200);

  const [profRes, dashRes] = await Promise.all([
    requestJson("/api/shopkeeper/profile", { jar: shopA._testJar }),
    requestJson("/api/shopkeeper/dashboard", { jar: shopA._testJar }),
  ]);

  assert.equal(profRes.response.status, 200);
  assert.equal(profRes.data.data.shopStatusInfo.isInactive, true);
  assert.equal(profRes.data.data.shopStatusInfo.readOnlyMode, true);
  assert.ok(profRes.data.data.shopStatusInfo.readOnlyNotice);

  assert.equal(dashRes.response.status, 200);
  assert.equal(dashRes.data.data.shopStatusInfo.isInactive, true);
  assert.equal(dashRes.data.data.deliveries.length, 2);

  // Unit verification of requireActiveLinkedShop blocking operational mutations when shop is INACTIVE
  let forwardedErr = null;
  requireActiveLinkedShop(
    { linkedShop: { status: SHOP_STATUSES.INACTIVE } },
    {},
    (err) => {
      forwardedErr = err || null;
    }
  );
  assert.ok(forwardedErr);
  assert.equal(forwardedErr.statusCode, 403);
  assert.equal(forwardedErr.code, "SHOP_INACTIVE");

  // Reactivate shop A
  const reactRes = await requestJson(`/api/shops/${shopA._id}/status`, {
    method: "PATCH",
    body: { status: SHOP_STATUSES.ACTIVE },
    jar: adminJar,
  });
  assert.equal(reactRes.response.status, 200);
});

test("7. Unlinking & suspension immediately revoke active sessions and block reactivating unlinked Shopkeepers", async () => {
  // Unlink Shopkeeper A
  const unlinkRes = await requestJson(`/api/shops/${shopA._id}/shopkeeper/unlink`, {
    method: "POST",
    body: { reason: "Ownership transferred to new manager" },
    jar: adminJar,
  });
  assert.equal(unlinkRes.response.status, 200);
  assert.equal(unlinkRes.data.data.shop.ownerUser, null);
  assert.equal(unlinkRes.data.data.unlinkedUser.linkedShop, null);
  assert.equal(
    unlinkRes.data.data.unlinkedUser.accountStatus,
    ACCOUNT_STATUSES.SUSPENDED
  );

  // Existing access session immediately rejected
  const staleDashRes = await requestJson("/api/shopkeeper/dashboard", {
    jar: shopA._testJar,
  });
  assert.ok([401, 403].includes(staleDashRes.response.status));

  // Existing refresh cookie immediately revoked
  const staleRefreshRes = await requestJson("/api/auth/refresh", {
    method: "POST",
    jar: shopA._testJar,
  });
  assert.equal(staleRefreshRes.response.status, 403);
  assert.equal(staleRefreshRes.data.error?.code, "SHOPKEEPER_UNLINKED");

  const revokedTokens = await RefreshToken.find({
    user: shopA._testSkId,
    revokedReason: "SHOP_UNLINKED",
  }).lean();
  assert.ok(revokedTokens.length >= 1);

  // Unlinked shopkeeper cannot be reactivated via generic admin reactivate endpoint
  const reactivateBlockedRes = await requestJson(
    `/api/admin/users/${shopA._testSkId}/reactivate`,
    {
      method: "PATCH",
      body: { reason: "Attempting invalid reactivation without shop link" },
      jar: adminJar,
    }
  );
  assert.equal(reactivateBlockedRes.response.status, 409);

  // Shop A can now be re-linked to a new shopkeeper A2; then suspend A2 to verify suspension revokes sessions
  const provA2 = await requestJson(`/api/shops/${shopA._id}/shopkeeper`, {
    method: "POST",
    body: {
      fullName: "New Shopkeeper A2",
      email: "a2.shopkeeper@example.com",
      phone: "+919710000210",
    },
    jar: adminJar,
  });
  assert.equal(provA2.response.status, 201);
  const tokenA2 = extractTokenFromActivationUrl(
    provA2.data.data.activationSetup.activationUrl
  );
  const actA2 = await requestJson("/api/auth/activate-account", {
    method: "POST",
    body: {
      token: tokenA2,
      password: "ShopA2Pass!2026#",
      confirmPassword: "ShopA2Pass!2026#",
    },
  });
  assert.equal(actA2.response.status, 200);
  const a2Jar = await loginAs("a2.shopkeeper@example.com", "ShopA2Pass!2026#");

  const suspendRes = await requestJson(
    `/api/admin/users/${provA2.data.data.user.id}/suspend`,
    {
      method: "PATCH",
      body: { reason: "Policy compliance hold" },
      jar: adminJar,
    }
  );
  assert.equal(suspendRes.response.status, 200);

  const a2AccessAfterSuspend = await requestJson("/api/shopkeeper/dashboard", {
    jar: a2Jar,
  });
  assert.ok([401, 403].includes(a2AccessAfterSuspend.response.status));

  const a2RefreshAfterSuspend = await requestJson("/api/auth/refresh", {
    method: "POST",
    jar: a2Jar,
  });
  assert.equal(a2RefreshAfterSuspend.response.status, 403);
  assert.equal(
    a2RefreshAfterSuspend.data.error?.code,
    "ACCOUNT_SUSPENDED"
  );
});

test("8. Concurrent provisioning race creates at most one Shopkeeper & transaction rollback leaves Shop/User/Audit/Notification untouched", async () => {
  const [race1, race2] = await Promise.all([
    requestJson(`/api/shops/${shopConcurrency._id}/shopkeeper`, {
      method: "POST",
      body: {
        fullName: "Race Candidate 1",
        email: "race1.sk@example.com",
        phone: "+919710000301",
      },
      jar: adminJar,
    }),
    requestJson(`/api/shops/${shopConcurrency._id}/shopkeeper`, {
      method: "POST",
      body: {
        fullName: "Race Candidate 2",
        email: "race2.sk@example.com",
        phone: "+919710000302",
      },
      jar: adminJar,
    }),
  ]);

  const raceStatuses = [race1.response.status, race2.response.status].sort();
  assert.deepEqual(raceStatuses, [201, 409].sort());

  const linkedUsers = await User.find({
    linkedShop: shopConcurrency._id,
  }).lean();
  assert.equal(linkedUsers.length, 1);

  const updatedRaceShop = await Shop.findById(shopConcurrency._id).lean();
  assert.equal(
    updatedRaceShop.ownerUser.toString(),
    linkedUsers[0]._id.toString()
  );

  // Transaction rollback test via beforeCommitHook
  await assert.rejects(
    () =>
      provisionShopkeeperForShop({
        shopId: shopRollback._id.toString(),
        payload: {
          fullName: "Rollback Candidate",
          email: "rollback.sk@example.com",
          phone: "+919710000399",
          address: "",
        },
        actingUser: adminUser,
        beforeCommitHook: async () => {
          throw new Error("Simulated failure before commit");
        },
      }),
    /Simulated failure before commit/
  );

  const [rolledShop, rolledUser, rolledAudits] = await Promise.all([
    Shop.findById(shopRollback._id).lean(),
    User.findOne({ email: "rollback.sk@example.com" }).lean(),
    AuditLog.find({ entityId: shopRollback._id }).lean(),
  ]);
  assert.equal(rolledShop.ownerUser, null);
  assert.equal(rolledUser, null);
  assert.equal(rolledAudits.length, 0);
});
