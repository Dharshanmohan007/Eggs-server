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
  "green_valley_eggs_test_reconciliation"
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
const InventoryMovement = (await import("../src/models/InventoryMovement.js"))
  .default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const DeliveryReconciliation = (
  await import("../src/models/DeliveryReconciliation.js")
).default;
const Counter = (await import("../src/models/Counter.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { approveReconciliation, submitReconciliation } = await import(
  "../src/services/reconciliationService.js"
);
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  DELIVERY_STATUSES,
  RECONCILIATION_REVIEW_DECISIONS,
  RECONCILIATION_STATUSES,
} = await import("../src/constants/delivery.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");

let server;
let baseUrl;
let adminUser;
let driverA;
let driverB;
let adminJar = {};
let driverAJar = {};
let driverBJar = {};
let shop;
let whiteEggs;
let brownEggs;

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

const requestJson = async (
  path,
  { method = "GET", body, jar = {}, extraHeaders = {} } = {}
) => {
  const headers = {
    Origin: "http://localhost:5173",
    ...extraHeaders,
  };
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

const loginUser = async (email, password) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
  return res.jar;
};

const createReachedShopDelivery = async ({
  driver,
  driverJar,
  items,
}) => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driver._id.toString(),
      items,
    },
  });
  assert.equal(createRes.response.status, 201);
  const deliveryId = createRes.data.data.delivery.id;

  assert.equal(
    (
      await requestJson(`/api/deliveries/${deliveryId}/accept`, {
        method: "POST",
        jar: driverJar,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${deliveryId}/dispatch`, {
        method: "POST",
        jar: adminJar,
        body: { dispatchNotes: "Test dispatch" },
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${deliveryId}/start`, {
        method: "POST",
        jar: driverJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${deliveryId}/reached-shop`, {
        method: "POST",
        jar: driverJar,
        body: {},
      })
    ).response.status,
    200
  );

  return deliveryId;
};

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    Shop.init(),
    InventoryItem.init(),
    InventoryMovement.init(),
    Delivery.init(),
    DeliveryReconciliation.init(),
    Counter.init(),
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const adminPass = "ReconcileAdmin!123";
  const driverPass = "ReconcileDriver!123";

  adminUser = await User.create({
    fullName: "Reconciliation Admin",
    email: "rec.admin@example.com",
    phone: "+919500000001",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverA = await User.create({
    fullName: "Reconciliation Driver A",
    email: "rec.driver.a@example.com",
    phone: "+919500000002",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  driverB = await User.create({
    fullName: "Reconciliation Driver B",
    email: "rec.driver.b@example.com",
    phone: "+919500000003",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  shop = await Shop.create({
    shopName: "Fresh Basket Market",
    ownerName: "Vikram Desai",
    phone: "+919555000101",
    address: "77 Cunningham Road",
    city: "Bengaluru",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  whiteEggs = await InventoryItem.create({
    itemName: "Classic White Eggs",
    normalizedName: "classic white eggs",
    eggType: "WHITE_EGGS",
    grade: "LARGE",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 3000,
    reservedBaseEggs: 0,
    availableBaseEggs: 3000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  brownEggs = await InventoryItem.create({
    itemName: "Country Brown Eggs",
    normalizedName: "country brown eggs",
    eggType: "BROWN_EGGS",
    grade: "MEDIUM",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 24, traysPerBox: 8, traysPerRack: 10 },
    totalBaseEggs: 2400,
    reservedBaseEggs: 0,
    availableBaseEggs: 2400,
    minimumStockBaseEggs: 240,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = await loginUser("rec.admin@example.com", adminPass);
  driverAJar = await loginUser("rec.driver.a@example.com", driverPass);
  driverBJar = await loginUser("rec.driver.b@example.com", driverPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("Validation & authorization block invalid quantities, incomplete items, pre-arrival calls, and cross-driver actions", async () => {
  // 1) Create an IN_TRANSIT delivery -> cannot submit reconciliation before REACHED_SHOP
  const preReachCreate = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 2,
          requestedUnit: INVENTORY_UNITS.TRAYS, // 60 eggs
        },
      ],
    },
  });
  assert.equal(preReachCreate.response.status, 201);
  const deliveryId = preReachCreate.data.data.delivery.id;

  await requestJson(`/api/deliveries/${deliveryId}/accept`, {
    method: "POST",
    jar: driverAJar,
  });
  await requestJson(`/api/deliveries/${deliveryId}/dispatch`, {
    method: "POST",
    jar: adminJar,
    body: {},
  });
  await requestJson(`/api/deliveries/${deliveryId}/start`, {
    method: "POST",
    jar: driverAJar,
    body: {},
  });

  const prematureRes = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(prematureRes.response.status, 409);

  // Move to REACHED_SHOP + add a fresh two-item delivery scenario? First finish REACHED_SHOP on this delivery
  await requestJson(`/api/deliveries/${deliveryId}/reached-shop`, {
    method: "POST",
    jar: driverAJar,
    body: {},
  });

  // Cross-driver GET and POST rejected (403)
  const crossGet = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    { jar: driverBJar }
  );
  assert.equal(crossGet.response.status, 403);

  const crossPost = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    {
      method: "POST",
      jar: driverBJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(crossPost.response.status, 403);

  // Admin cannot submit driver reconciliation
  const adminSubmitForbidden = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(adminSubmitForbidden.response.status, 403);

  // Negative, fractional, mismatch, and exceed checks (dispatched = 60 eggs)
  const badCases = [
    { deliveredEggs: -1, undeliveredEggs: 61, damagedEggs: 0, undeliveredReason: "Shop closed" },
    { deliveredEggs: 59.5, undeliveredEggs: 0.5, damagedEggs: 0, undeliveredReason: "Frac" },
    { deliveredEggs: 50, undeliveredEggs: 5, damagedEggs: 0, undeliveredReason: "Short sum" },
    { deliveredEggs: 61, undeliveredEggs: 0, damagedEggs: 0 },
    { deliveredEggs: 0, undeliveredEggs: 61, damagedEggs: 0, undeliveredReason: "Too big" },
    { deliveredEggs: 0, undeliveredEggs: 0, damagedEggs: 61, damagedReason: "Too big" },
    { deliveredEggs: 50, undeliveredEggs: 10, damagedEggs: 0 }, // Missing undeliveredReason
    { deliveredEggs: 55, undeliveredEggs: 0, damagedEggs: 5 }, // Missing damagedReason
  ];

  for (const itemCase of badCases) {
    const res = await requestJson(
      `/api/deliveries/${deliveryId}/reconciliation`,
      {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              ...itemCase,
            },
          ],
        },
      }
    );
    assert.equal(
      res.response.status,
      400,
      `Expected 400 for case ${JSON.stringify(itemCase)}, got ${res.response.status}`
    );
  }

  // Transaction rollback test on initial submission
  const recsBeforeRollback = await DeliveryReconciliation.countDocuments({
    delivery: deliveryId,
  });
  await assert.rejects(
    submitReconciliation({
      deliveryId,
      payload: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
      actingUser: driverA,
      beforeCommitHook: async () => {
        throw new Error("Simulated reconciliation submit failure");
      },
    }),
    /Simulated reconciliation submit failure/
  );
  assert.equal(
    await DeliveryReconciliation.countDocuments({ delivery: deliveryId }),
    recsBeforeRollback
  );
  const deliveryUnchanged = await Delivery.findById(deliveryId).lean();
  assert.equal(
    deliveryUnchanged.reconciliationStatus,
    RECONCILIATION_STATUSES.NOT_SUBMITTED
  );

  // Driver approves self? Blocked 403 -> check after real submit below
  // Now test missing product line on a 2-item delivery on Driver B:
  const twoItemId = await createReachedShopDelivery({
    driver: driverB,
    driverJar: driverBJar,
    items: [
      {
        inventoryItemId: whiteEggs._id.toString(),
        requestedQuantity: 1,
        requestedUnit: INVENTORY_UNITS.TRAYS, // 30
      },
      {
        inventoryItemId: brownEggs._id.toString(),
        requestedQuantity: 2,
        requestedUnit: INVENTORY_UNITS.TRAYS, // 48
      },
    ],
  });

  const missingLineRes = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation`,
    {
      method: "POST",
      jar: driverBJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 30,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(missingLineRes.response.status, 400);
  assert.equal(
    missingLineRes.data.error.code,
    "INCOMPLETE_RECONCILIATION_ITEMS"
  );

  // Complete Driver B delivery cleanly (return-for-correction + resubmission + approval next test or reject test here)
  const submitTwoRes = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation`,
    {
      method: "POST",
      jar: driverBJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 25,
            undeliveredEggs: 5,
            damagedEggs: 0,
            undeliveredReason: "Shop requested smaller white egg batch",
          },
          {
            inventoryItemId: brownEggs._id.toString(),
            deliveredEggs: 48,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(submitTwoRes.response.status, 201);

  // Driver cannot approve own reconciliation (403)
  const selfApproveForbidden = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation/approve`,
    { method: "POST", jar: driverBJar, body: {} }
  );
  assert.equal(selfApproveForbidden.response.status, 403);

  // Admin reject requires reason >= 3 chars
  const rejectNoReason = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation/reject`,
    { method: "POST", jar: adminJar, body: { reason: "no" } }
  );
  assert.equal(rejectNoReason.response.status, 400);

  // Reject transitions to REJECTED; driver cannot resubmit & admin cannot approve afterwards
  const rejectOk = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation/reject`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Discrepancy unresolved during audit check" },
    }
  );
  assert.equal(rejectOk.response.status, 200);
  assert.equal(
    rejectOk.data.data.reconciliation.status,
    RECONCILIATION_STATUSES.REJECTED
  );
  assert.equal(
    rejectOk.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.REACHED_SHOP
  );

  const resubmitAfterReject = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation/resubmit`,
    {
      method: "POST",
      jar: driverBJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 30,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
          {
            inventoryItemId: brownEggs._id.toString(),
            deliveredEggs: 48,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(resubmitAfterReject.response.status, 409);

  const approveAfterReject = await requestJson(
    `/api/deliveries/${twoItemId}/reconciliation/approve`,
    { method: "POST", jar: adminJar, body: {} }
  );
  assert.equal(approveAfterReject.response.status, 409);

  // Submit delivery A validly with mixed delivered/undelivered/damaged for next flow? Keep for next test!
  // Let's clean up Driver A delivery via approval or finish its lifecycle in the next test using a fresh GET/submit.
});

test("Return for correction, immutable history, resubmission, concurrent approval, idempotency & untouched inventory", async () => {
  // Reuse the REACHED_SHOP delivery on Driver A (60 whiteEggs dispatched = total left 3000 - 90 = 2910)
  const deliveriesRes = await requestJson(
    "/api/deliveries/my?deliveryStatus=REACHED_SHOP",
    { jar: driverAJar }
  );
  assert.equal(deliveriesRes.response.status, 200);
  const deliveryId = deliveriesRes.data.data[0].id;

  const whiteBefore = await InventoryItem.findById(whiteEggs._id).lean();
  const brownBefore = await InventoryItem.findById(brownEggs._id).lean();
  const movementCountBefore = await InventoryMovement.countDocuments();

  // Initial submit with idempotency key
  const subKey1 = `rec-sub-${Date.now()}`;
  const submit1 = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": subKey1 },
      body: {
        driverNotes: "2 trays partially damaged near gate",
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 50,
            undeliveredEggs: 5,
            damagedEggs: 5,
            undeliveredReason: "Shop storage rack full",
            damagedReason: "Cracked shells during unload",
          },
        ],
      },
    }
  );
  assert.equal(submit1.response.status, 201);
  const rec1 = submit1.data.data.reconciliation;
  assert.equal(rec1.status, RECONCILIATION_STATUSES.SUBMITTED);
  assert.equal(rec1.submissionCount, 1);
  assert.equal(rec1.totals.deliveredEggs, 50);
  assert.equal(rec1.totals.pendingWarehouseReturnEggs, 5);
  assert.equal(rec1.totals.pendingDamageWriteOffEggs, 5);

  // Idempotent retry returns 200 idempotentReplay without duplicate notification/audit
  const subAuditBefore = await AuditLog.countDocuments({
    action: "RECONCILIATION_SUBMITTED",
    "metadata.deliveryId": new mongoose.Types.ObjectId(deliveryId),
  });
  const submitReplay = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": subKey1 },
      body: {
        driverNotes: "2 trays partially damaged near gate",
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 50,
            undeliveredEggs: 5,
            damagedEggs: 5,
            undeliveredReason: "Shop storage rack full",
            damagedReason: "Cracked shells during unload",
          },
        ],
      },
    }
  );
  assert.equal(submitReplay.response.status, 200);
  assert.equal(submitReplay.data.data.idempotentReplay, true);
  assert.equal(
    await AuditLog.countDocuments({
      action: "RECONCILIATION_SUBMITTED",
      "metadata.deliveryId": new mongoose.Types.ObjectId(deliveryId),
    }),
    subAuditBefore
  );

  // Duplicate initial submit with DIFFERENT key returns 409
  const dupSubmit = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": "different-rec-key" },
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(dupSubmit.response.status, 409);

  // Admin list reconciliations pendingReview=true shows our submitted reconciliation
  const listRes = await requestJson(
    "/api/deliveries/reconciliations?pendingReview=true",
    { jar: adminJar }
  );
  assert.equal(listRes.response.status, 200);
  assert.ok(listRes.data.data.some((r) => r.deliveryReference === rec1.deliveryReference));

  // Return for correction requires reason >= 3 chars
  const returnBad = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation/return-for-correction`,
    { method: "POST", jar: adminJar, body: { reason: "ab" } }
  );
  assert.equal(returnBad.response.status, 400);

  const returnOk = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation/return-for-correction`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Recount confirms 2 eggs broken, 8 returned undelivered" },
    }
  );
  assert.equal(returnOk.response.status, 200);
  assert.equal(
    returnOk.data.data.reconciliation.status,
    RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION
  );

  // Admin cannot approve while RETURNED_FOR_CORRECTION
  const approveWhileReturned = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation/approve`,
    { method: "POST", jar: adminJar, body: {} }
  );
  assert.equal(approveWhileReturned.response.status, 409);

  // Driver resubmits corrected quantities
  const resubKey = `rec-resub-${Date.now()}`;
  const resubRes = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation/resubmit`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": resubKey },
      body: {
        driverNotes: "Recount verified with shopkeeper",
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 50,
            undeliveredEggs: 8,
            damagedEggs: 2,
            undeliveredReason: "8 eggs returned due to shelf capacity",
            damagedReason: "2 eggs cracked during handling",
          },
        ],
      },
    }
  );
  assert.equal(resubRes.response.status, 200);
  const resubRec = resubRes.data.data.reconciliation;
  assert.equal(resubRec.status, RECONCILIATION_STATUSES.RESUBMITTED);
  assert.equal(resubRec.submissionCount, 2);
  // Original submission #1 remains strictly immutable
  assert.equal(resubRec.submissions[0].totals.undeliveredEggs, 5);
  assert.equal(resubRec.submissions[0].totals.damagedEggs, 5);
  assert.equal(
    resubRec.submissions[0].reviewDecision.status,
    RECONCILIATION_REVIEW_DECISIONS.RETURNED_FOR_CORRECTION
  );
  assert.equal(resubRec.submissions[1].totals.undeliveredEggs, 8);
  assert.equal(resubRec.submissions[1].totals.damagedEggs, 2);

  // Approval rollback hook test
  await assert.rejects(
    approveReconciliation({
      deliveryId,
      notes: "Should roll back",
      actingUser: adminUser,
      beforeCommitHook: async () => {
        throw new Error("Simulated approval rollback failure");
      },
    }),
    /Simulated approval rollback failure/
  );
  const checkAfterRollback = await DeliveryReconciliation.findOne({
    delivery: deliveryId,
  }).lean();
  assert.equal(checkAfterRollback.status, RECONCILIATION_STATUSES.RESUBMITTED);

  // Concurrent approval race: strictly ONE succeeds with 200, other returns 409
  const [a1, a2] = await Promise.all([
    requestJson(`/api/deliveries/${deliveryId}/reconciliation/approve`, {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": "approve-race-1" },
      body: { notes: "Approved after verification" },
    }),
    requestJson(`/api/deliveries/${deliveryId}/reconciliation/approve`, {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": "approve-race-2" },
      body: { notes: "Approved concurrently" },
    }),
  ]);
  const approvalStatuses = [a1.response.status, a2.response.status].sort();
  assert.deepEqual(approvalStatuses, [200, 409]);

  const approvedWinner = a1.response.status === 200 ? a1 : a2;
  const winnerKey =
    a1.response.status === 200 ? "approve-race-1" : "approve-race-2";
  assert.equal(
    approvedWinner.data.data.reconciliation.status,
    RECONCILIATION_STATUSES.APPROVED
  );
  assert.equal(
    approvedWinner.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.RECONCILED
  );
  assert.ok(approvedWinner.data.data.delivery.reconciledAt);
  assert.equal(
    approvedWinner.data.data.reconciliation.reviewHistory.length,
    2
  );

  // Idempotent replay with winning key returns 200 idempotentReplay without double audit/notif
  const approveReplay = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation/approve`,
    {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": winnerKey },
      body: { notes: "Replay" },
    }
  );
  assert.equal(approveReplay.response.status, 200);
  assert.equal(approveReplay.data.data.idempotentReplay, true);

  // Re-submitting after APPROVED is blocked (409)
  const resubmitAfterApprove = await requestJson(
    `/api/deliveries/${deliveryId}/reconciliation/resubmit`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(resubmitAfterApprove.response.status, 409);

  // Notifications & audit logs verification
  const driverNotifs = await Notification.find({
    recipient: driverA._id,
    relatedEntityId: deliveryId,
    type: {
      $in: [
        NOTIFICATION_TYPES.RECONCILIATION_RETURNED_FOR_CORRECTION,
        NOTIFICATION_TYPES.RECONCILIATION_APPROVED,
      ],
    },
  }).lean();
  assert.equal(driverNotifs.length, 2);

  const adminRecAudits = await AuditLog.find({
    "metadata.deliveryId": new mongoose.Types.ObjectId(deliveryId),
    action: {
      $in: [
        "RECONCILIATION_SUBMITTED",
        "RECONCILIATION_RETURNED_FOR_CORRECTION",
        "RECONCILIATION_RESUBMITTED",
        "RECONCILIATION_APPROVED",
      ],
    },
  }).lean();
  assert.equal(adminRecAudits.length, 4);

  // Inventory integrity verification: NONE of available, reserved, total, or InventoryMovement count changed!
  const whiteAfter = await InventoryItem.findById(whiteEggs._id).lean();
  const brownAfter = await InventoryItem.findById(brownEggs._id).lean();
  const movementCountAfter = await InventoryMovement.countDocuments();

  assert.equal(whiteAfter.totalBaseEggs, whiteBefore.totalBaseEggs);
  assert.equal(whiteAfter.availableBaseEggs, whiteBefore.availableBaseEggs);
  assert.equal(whiteAfter.reservedBaseEggs, whiteBefore.reservedBaseEggs);
  assert.equal(brownAfter.totalBaseEggs, brownBefore.totalBaseEggs);
  assert.equal(brownAfter.availableBaseEggs, brownBefore.availableBaseEggs);
  assert.equal(brownAfter.reservedBaseEggs, brownBefore.reservedBaseEggs);
  assert.equal(movementCountAfter, movementCountBefore);
});
