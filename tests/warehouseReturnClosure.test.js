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
  "green_valley_eggs_test_returns_closure"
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
const WarehouseReturn = (await import("../src/models/WarehouseReturn.js"))
  .default;
const PaymentRecord = (await import("../src/models/PaymentRecord.js")).default;
const Counter = (await import("../src/models/Counter.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const {
  closeDelivery,
  confirmWarehouseInspection,
  submitWarehouseReturn,
} = await import("../src/services/returnClosureService.js");
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  RETURN_STATUSES,
  WAREHOUSE_SURPLUS_CLASSIFICATIONS,
  WAREHOUSE_VARIANCE_TYPES,
} = await import("../src/constants/delivery.js");
const {
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
} = await import("../src/constants/inventory.js");

let server;
let baseUrl;
let adminUser;
let admin2User;
let driverA;
let driverB;
let adminJar = {};
let admin2Jar = {};
let driverAJar = {};
let driverBJar = {};
let shop;
let whiteEggs;
let legacyEggs;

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

const createReconciledDelivery = async ({
  driver,
  driverJar,
  item,
  requestedEggs,
  deliveredEggs,
  undeliveredEggs,
  damagedEggs,
  undeliveredReason = "",
  damagedReason = "",
}) => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driver._id.toString(),
      items: [
        {
          inventoryItemId: item._id.toString(),
          requestedQuantity: requestedEggs,
          requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201, JSON.stringify(createRes.data));
  const delivery = createRes.data.data.delivery;

  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/accept`, {
        method: "POST",
        jar: driverJar,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/dispatch`, {
        method: "POST",
        jar: adminJar,
        body: { dispatchNotes: "Phase 8 test dispatch" },
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/start`, {
        method: "POST",
        jar: driverJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reached-shop`, {
        method: "POST",
        jar: driverJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reconciliation`, {
        method: "POST",
        jar: driverJar,
        body: {
          items: [
            {
              inventoryItemId: item._id.toString(),
              deliveredEggs,
              undeliveredEggs,
              damagedEggs,
              ...(undeliveredReason ? { undeliveredReason } : {}),
              ...(damagedReason ? { damagedReason } : {}),
            },
          ],
        },
      })
    ).response.status,
    201
  );
  const approveRes = await requestJson(
    `/api/deliveries/${delivery.id}/reconciliation/approve`,
    {
      method: "POST",
      jar: adminJar,
      body: { notes: "Approved for Phase 8 workflow" },
    }
  );
  assert.equal(approveRes.response.status, 200);

  return approveRes.data.data.delivery;
};

const payAndVerifyFullAmount = async (deliveryId, amountPaise) => {
  const payRes = await requestJson(`/api/deliveries/${deliveryId}/payments`, {
    method: "POST",
    jar: adminJar,
    body: {
      paymentMethod: PAYMENT_METHODS.CASH,
      amountPaise,
      adminDirectReason: "Counter cash collected before delivery closure",
    },
  });
  assert.equal(payRes.response.status, 201, JSON.stringify(payRes.data));
  const paymentId = payRes.data.data.payment.id;

  const verRes = await requestJson(
    `/api/deliveries/payments/${paymentId}/verify`,
    {
      method: "POST",
      jar: admin2Jar,
      body: { notes: "Verified payment for test" },
    }
  );
  assert.equal(verRes.response.status, 200, JSON.stringify(verRes.data));
  return paymentId;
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
    WarehouseReturn.init(),
    PaymentRecord.init(),
    Counter.init(),
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const adminPass = "RetAdmin!2026#";
  const driverPass = "RetDriver!2026#";

  adminUser = await User.create({
    fullName: "Return Super Admin",
    email: "ret.admin1@example.com",
    phone: "+919500000001",
    password: adminPass,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  admin2User = await User.create({
    fullName: "Return Staff Admin",
    email: "ret.admin2@example.com",
    phone: "+919500000002",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverA = await User.create({
    fullName: "Return Driver A",
    email: "ret.driver.a@example.com",
    phone: "+919500000003",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  driverB = await User.create({
    fullName: "Return Driver B",
    email: "ret.driver.b@example.com",
    phone: "+919500000004",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  shop = await Shop.create({
    shopName: "Kaveri Fresh Mart",
    ownerName: "Meena Sundaram",
    phone: "+919555000101",
    address: "42 MG Road",
    city: "Mysuru",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  whiteEggs = await InventoryItem.create({
    itemName: "Return Test White Eggs",
    normalizedName: "return test white eggs",
    eggType: "WHITE_EGGS",
    grade: "LARGE",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 10000,
    reservedBaseEggs: 0,
    availableBaseEggs: 10000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600, // ₹6.00 / egg
    priceUpdatedAt: new Date(),
    priceUpdatedBy: adminUser._id,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  legacyEggs = await InventoryItem.create({
    itemName: "Return Test Legacy Eggs",
    normalizedName: "return test legacy eggs",
    eggType: "COUNTRY_EGGS",
    grade: "STANDARD",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 2000,
    reservedBaseEggs: 0,
    availableBaseEggs: 2000,
    minimumStockBaseEggs: 150,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: null,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = await loginUser("ret.admin1@example.com", adminPass);
  admin2Jar = await loginUser("ret.admin2@example.com", adminPass);
  driverAJar = await loginUser("ret.driver.a@example.com", driverPass);
  driverBJar = await loginUser("ret.driver.b@example.com", driverPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("1. Full undelivered return, physical confirmation, RETURN_IN stock restoration, and standard closure", async () => {
  const recDelivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: whiteEggs,
    requestedEggs: 300,
    deliveredEggs: 210,
    undeliveredEggs: 90,
    damagedEggs: 0,
    undeliveredReason: "Shop storage full for last 3 trays",
  });

  assert.equal(recDelivery.returnStatus, RETURN_STATUSES.PENDING_RETURN);

  // Driver checks return overview
  const driverOverview = await requestJson(
    `/api/deliveries/${recDelivery.id}/return`,
    { jar: driverAJar }
  );
  assert.equal(driverOverview.response.status, 200);
  assert.equal(driverOverview.data.data.eligibility.canDriverSubmitInitial, true);
  assert.equal(driverOverview.data.data.eligibility.requiresPhysicalReturn, true);

  // Other driver blocked
  const crossDriverRes = await requestJson(
    `/api/deliveries/${recDelivery.id}/return`,
    { jar: driverBJar }
  );
  assert.equal(crossDriverRes.response.status, 403);

  // Full billable payment settled before closure (210 * 600 = 126000 paise)
  await payAndVerifyFullAmount(recDelivery.id, 126000);

  // Closure blocked before physical return confirmation
  const preReturnClose = await requestJson(
    `/api/deliveries/${recDelivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: { closureNotes: "Premature closure attempt" },
    }
  );
  assert.equal(preReturnClose.response.status, 409);
  assert.equal(preReturnClose.data.error.code, "RETURN_INSPECTION_INCOMPLETE");

  const stockBeforeSubmit = await InventoryItem.findById(whiteEggs._id).lean();
  const subKey = `sub-${crypto.randomUUID()}`;

  // Driver submits full undelivered return (90 returned, 0 shortage)
  const submitRes = await requestJson(
    `/api/deliveries/${recDelivery.id}/return`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": subKey },
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            driverReturnedEggs: 90,
            driverShortageEggs: 0,
          },
        ],
        driverNotes: "Returning 3 intact trays",
      },
    }
  );
  assert.equal(submitRes.response.status, 201, JSON.stringify(submitRes.data));
  assert.equal(
    submitRes.data.data.warehouseReturn.status,
    RETURN_STATUSES.SUBMITTED
  );

  // Idempotent replay
  const submitReplay = await requestJson(
    `/api/deliveries/${recDelivery.id}/return`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": subKey },
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            driverReturnedEggs: 90,
            driverShortageEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(submitReplay.response.status, 200);
  assert.equal(submitReplay.data.data.idempotentReplay, true);

  // Driver cannot inspect own return & stock has not changed yet
  const driverInspectAttempt = await requestJson(
    `/api/deliveries/${recDelivery.id}/return/inspect`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 90,
            acceptedSoundEggs: 90,
            rejectedDamagedEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(driverInspectAttempt.response.status, 403);

  const driverAfterSubmit = await User.findById(driverA._id).lean();
  assert.equal(driverAfterSubmit.availabilityStatus, DELIVERY_AVAILABILITY.RETURNING);

  const stockAfterSubmit = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(stockAfterSubmit.totalBaseEggs, stockBeforeSubmit.totalBaseEggs);
  assert.equal(
    stockAfterSubmit.availableBaseEggs,
    stockBeforeSubmit.availableBaseEggs
  );

  // Admin confirms physical return (90 sound eggs)
  const inspectRes = await requestJson(
    `/api/deliveries/${recDelivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 90,
            acceptedSoundEggs: 90,
            rejectedDamagedEggs: 0,
          },
        ],
        inspectionNotes: "All 3 trays verified intact",
      },
    }
  );
  assert.equal(inspectRes.response.status, 200, JSON.stringify(inspectRes.data));
  assert.equal(
    inspectRes.data.data.warehouseReturn.status,
    RETURN_STATUSES.CONFIRMED
  );
  assert.equal(
    inspectRes.data.data.delivery.returnStatus,
    RETURN_STATUSES.CONFIRMED
  );

  const stockAfterInspect = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(
    stockAfterInspect.totalBaseEggs,
    stockBeforeSubmit.totalBaseEggs + 90
  );
  assert.equal(
    stockAfterInspect.availableBaseEggs,
    stockBeforeSubmit.availableBaseEggs + 90
  );
  assert.equal(
    stockAfterInspect.reservedBaseEggs,
    stockBeforeSubmit.reservedBaseEggs
  );
  assert.equal(
    stockAfterInspect.availableBaseEggs + stockAfterInspect.reservedBaseEggs,
    stockAfterInspect.totalBaseEggs
  );

  const returnInMovements = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: recDelivery.id,
    movementType: INVENTORY_MOVEMENT_TYPES.RETURN_IN,
  }).lean();
  assert.equal(returnInMovements.length, 1);
  assert.equal(returnInMovements[0].baseQuantityDelta, 90);
  assert.equal(returnInMovements[0].affectedBaseEggs, 90);
  assert.equal(
    returnInMovements[0].adjustmentDirection,
    ADJUSTMENT_DIRECTIONS.INCREASE
  );

  // Driver remains RETURNING until final closure (Correction 6)
  const driverBeforeClose = await User.findById(driverA._id).lean();
  assert.equal(driverBeforeClose.availabilityStatus, DELIVERY_AVAILABILITY.RETURNING);

  // Driver cannot close delivery
  const driverCloseRes = await requestJson(
    `/api/deliveries/${recDelivery.id}/close`,
    {
      method: "POST",
      jar: driverAJar,
      body: {},
    }
  );
  assert.equal(driverCloseRes.response.status, 403);

  // Admin closes delivery
  const closeRes = await requestJson(
    `/api/deliveries/${recDelivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: { closureNotes: "Closed after full payment and return verification" },
    }
  );
  assert.equal(closeRes.response.status, 200, JSON.stringify(closeRes.data));
  assert.equal(
    closeRes.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.COMPLETED
  );

  const driverAfterClose = await User.findById(driverA._id).lean();
  assert.equal(driverAfterClose.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  // Terminal COMPLETED state prevents repeat close or non-credit payments
  const repeatCloseRes = await requestJson(
    `/api/deliveries/${recDelivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: {},
    }
  );
  assert.equal(repeatCloseRes.response.status, 409);

  const postClosePay = await requestJson(
    `/api/deliveries/${recDelivery.id}/payments`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 100,
        adminDirectReason: "Attempt after full non-credit close",
      },
    }
  );
  assert.equal(postClosePay.response.status, 409);
  assert.equal(postClosePay.data.error.code, "DELIVERY_ALREADY_COMPLETED");

  const auditActions = (
    await AuditLog.find({ entityId: recDelivery.id }).lean()
  ).map((a) => a.action);
  assert.ok(auditActions.includes("DELIVERY_CLOSED"));

  const notifs = await Notification.find({
    relatedEntityId: recDelivery.id,
    type: {
      $in: [
        NOTIFICATION_TYPES.RETURN_SUBMITTED,
        NOTIFICATION_TYPES.RETURN_CONFIRMED,
        NOTIFICATION_TYPES.DELIVERY_COMPLETED,
      ],
    },
  }).lean();
  assert.ok(notifs.length >= 3);
});

test("2. Zero undelivered auto-sets NOT_REQUIRED and closure records reconciled damage write-off with 0 stock delta", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: whiteEggs,
    requestedEggs: 150,
    deliveredEggs: 130,
    undeliveredEggs: 0,
    damagedEggs: 20,
    damagedReason: "20 eggs cracked during unloading",
  });

  assert.equal(delivery.returnStatus, RETURN_STATUSES.NOT_REQUIRED);

  // Unnecessary driver return is blocked
  const zeroReturnAttempt = await requestJson(
    `/api/deliveries/${delivery.id}/return`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            driverReturnedEggs: 0,
            driverShortageEggs: 0,
          },
        ],
      },
    }
  );
  assert.equal(zeroReturnAttempt.response.status, 409);
  assert.equal(zeroReturnAttempt.data.error.code, "RETURN_NOT_REQUIRED");

  // Full payment for delivered quantity only (130 * 600 = 78000 paise)
  await payAndVerifyFullAmount(delivery.id, 78000);

  const stockBeforeClose = await InventoryItem.findById(whiteEggs._id).lean();
  const closeRes = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    jar: adminJar,
    body: { closureNotes: "Zero return closure with damaged write-off" },
  });
  assert.equal(closeRes.response.status, 200, JSON.stringify(closeRes.data));
  assert.equal(closeRes.data.data.delivery.deliveryStatus, DELIVERY_STATUSES.COMPLETED);
  assert.equal(closeRes.data.data.delivery.returnStatus, RETURN_STATUSES.NOT_REQUIRED);

  // Stock untouched by write-off (Correction 3 & 4)
  const stockAfterClose = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(stockAfterClose.totalBaseEggs, stockBeforeClose.totalBaseEggs);
  assert.equal(
    stockAfterClose.availableBaseEggs,
    stockBeforeClose.availableBaseEggs
  );
  assert.equal(
    stockAfterClose.reservedBaseEggs,
    stockBeforeClose.reservedBaseEggs
  );

  const damageWriteOffs = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: delivery.id,
    movementType: INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
  }).lean();
  assert.equal(damageWriteOffs.length, 1);
  assert.equal(damageWriteOffs[0].baseQuantityDelta, 0);
  assert.equal(damageWriteOffs[0].affectedBaseEggs, 20);
  assert.equal(
    damageWriteOffs[0].adjustmentDirection,
    ADJUSTMENT_DIRECTIONS.NONE
  );
  assert.equal(
    damageWriteOffs[0].previousBaseQuantity,
    damageWriteOffs[0].newBaseQuantity
  );
});

test("3. Shortage & dock variance mathematical conservation (no double-counting) + write-offs + discrepancy alert", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: whiteEggs,
    requestedEggs: 300,
    deliveredEggs: 180,
    undeliveredEggs: 120,
    damagedEggs: 0,
    undeliveredReason: "Shop reduced daily order",
  });

  // Driver declares 100 returned + 20 driver shortage (= 120 undelivered)
  const subRes = await requestJson(`/api/deliveries/${delivery.id}/return`, {
    method: "POST",
    jar: driverAJar,
    body: {
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          driverReturnedEggs: 100,
          driverShortageEggs: 20,
          driverDiscrepancyReason: "Dropped tray during transit",
        },
      ],
    },
  });
  assert.equal(subRes.response.status, 201, JSON.stringify(subRes.data));

  const stockBeforeInspect = await InventoryItem.findById(whiteEggs._id).lean();

  // Warehouse physically receives only 90 (variance = 10), accepts 75 sound, rejects 15 damaged
  // Missing check without reason -> fails 400
  const missingReasonsRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 90,
            acceptedSoundEggs: 75,
            rejectedDamagedEggs: 15,
          },
        ],
      },
    }
  );
  assert.equal(missingReasonsRes.response.status, 400);

  const inspectRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 90,
            acceptedSoundEggs: 75,
            rejectedDamagedEggs: 15,
            discrepancyReason: "10 additional eggs missing at dock count",
            damageInspectionReason: "15 eggs cracked in crate",
          },
        ],
        inspectionNotes: "Partial recovery with discrepancy logged",
      },
    }
  );
  assert.equal(inspectRes.response.status, 200, JSON.stringify(inspectRes.data));

  const ret = inspectRes.data.data.warehouseReturn;
  assert.equal(ret.hasDiscrepancy, true);
  assert.equal(ret.totals.approvedUndeliveredEggs, 120);
  assert.equal(ret.totals.driverReturnedEggs, 100);
  assert.equal(ret.totals.driverShortageEggs, 20);
  assert.equal(ret.totals.warehouseReceivedEggs, 90);
  assert.equal(ret.totals.acceptedSoundEggs, 75);
  assert.equal(ret.totals.rejectedDamagedEggs, 15);
  assert.equal(ret.totals.warehouseVarianceEggs, 10);
  assert.equal(ret.totals.finalMissingEggs, 30); // 20 + 10 == 30 (NOT 50!)

  const stockAfterInspect = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(
    stockAfterInspect.totalBaseEggs,
    stockBeforeInspect.totalBaseEggs + 75
  );
  assert.equal(
    stockAfterInspect.availableBaseEggs,
    stockBeforeInspect.availableBaseEggs + 75
  );

  const movements = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: delivery.id,
  }).lean();
  const byType = new Map(movements.map((m) => [m.movementType, m]));

  assert.equal(byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_IN).baseQuantityDelta, 75);
  assert.equal(
    byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF).affectedBaseEggs,
    15
  );
  assert.equal(
    byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF).baseQuantityDelta,
    0
  );
  assert.equal(
    byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF).affectedBaseEggs,
    30
  );
  assert.equal(
    byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF).baseQuantityDelta,
    0
  );

  const discNotifs = await Notification.find({
    relatedEntityId: delivery.id,
    type: NOTIFICATION_TYPES.RETURN_DISCREPANCY_RECORDED,
  }).lean();
  assert.ok(discNotifs.length >= 1);

  await payAndVerifyFullAmount(delivery.id, 180 * 600);
  const closeRes = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    jar: adminJar,
    body: { closureNotes: "Discrepancy delivery settled and closed" },
  });
  assert.equal(closeRes.response.status, 200);
});

test("4. Correction loop preserves history without altering inventory, followed by resubmission & confirmation", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverB,
    driverJar: driverBJar,
    item: whiteEggs,
    requestedEggs: 120,
    deliveredEggs: 70,
    undeliveredEggs: 50,
    damagedEggs: 0,
    undeliveredReason: "Remaining trays returned",
  });

  // Initial submission: 50 returned, 0 shortage
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return`, {
        method: "POST",
        jar: driverBJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 50,
              driverShortageEggs: 0,
            },
          ],
        },
      })
    ).response.status,
    201
  );

  // Admin returns for correction (reason too short -> 400)
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/${delivery.id}/return/return-for-correction`,
        {
          method: "POST",
          jar: adminJar,
          body: { reason: "no" },
        }
      )
    ).response.status,
    400
  );

  const stockBeforeCorr = await InventoryItem.findById(whiteEggs._id).lean();
  const corrRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/return-for-correction`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Counted only 45 eggs physically; please update shortage." },
    }
  );
  assert.equal(corrRes.response.status, 200);
  assert.equal(
    corrRes.data.data.warehouseReturn.status,
    RETURN_STATUSES.RETURNED_FOR_CORRECTION
  );
  assert.equal(
    (await InventoryItem.findById(whiteEggs._id).lean()).totalBaseEggs,
    stockBeforeCorr.totalBaseEggs
  );

  // Driver resubmits corrected return (45 returned, 5 shortage)
  const resubRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/resubmit`,
    {
      method: "POST",
      jar: driverBJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            driverReturnedEggs: 45,
            driverShortageEggs: 5,
            driverDiscrepancyReason: "5 eggs left at secondary counter",
          },
        ],
      },
    }
  );
  assert.equal(resubRes.response.status, 200, JSON.stringify(resubRes.data));
  assert.equal(resubRes.data.data.warehouseReturn.submissionCount, 2);
  assert.equal(
    resubRes.data.data.warehouseReturn.status,
    RETURN_STATUSES.RESUBMITTED
  );
  assert.equal(resubRes.data.data.warehouseReturn.submissions.length, 2);

  // Admin confirms 45 sound
  const confirmRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 45,
            acceptedSoundEggs: 45,
            rejectedDamagedEggs: 0,
            discrepancyReason: "Matches corrected 5-egg driver shortage",
          },
        ],
      },
    }
  );
  assert.equal(confirmRes.response.status, 200);
  assert.equal(confirmRes.data.data.warehouseReturn.submissions.length, 2);
  assert.equal(
    (await InventoryItem.findById(whiteEggs._id).lean()).totalBaseEggs,
    stockBeforeCorr.totalBaseEggs + 45
  );

  await payAndVerifyFullAmount(delivery.id, 70 * 600);
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/close`, {
        method: "POST",
        jar: adminJar,
        body: {},
      })
    ).response.status,
    200
  );
});

test("5. Validation guards, concurrent inspection protection, and transaction rollbacks", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: whiteEggs,
    requestedEggs: 90,
    deliveredEggs: 60,
    undeliveredEggs: 30,
    damagedEggs: 0,
    undeliveredReason: "1 tray undelivered",
  });

  // Exceeding undelivered -> 400
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return`, {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 31,
              driverShortageEggs: 0,
            },
          ],
        },
      })
    ).response.status,
    400
  );

  // Fractional -> 400
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return`, {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 15.5,
              driverShortageEggs: 14.5,
            },
          ],
        },
      })
    ).response.status,
    400
  );

  // Service-level rollback test on submitWarehouseReturn
  const preRollbackRet = await WarehouseReturn.findOne({
    delivery: delivery.id,
  }).lean();
  assert.equal(preRollbackRet, null);

  await assert.rejects(
    () =>
      submitWarehouseReturn({
        deliveryId: delivery.id,
        payload: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 30,
              driverShortageEggs: 0,
            },
          ],
        },
        actingUser: driverA,
        beforeCommitHook: async () => {
          throw new Error("Simulated return submission DB failure");
        },
      }),
    /Simulated return submission DB failure/
  );
  assert.equal(
    await WarehouseReturn.findOne({ delivery: delivery.id }).lean(),
    null
  );

  // Valid driver submit
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return`, {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 30,
              driverShortageEggs: 0,
            },
          ],
        },
      })
    ).response.status,
    201
  );

  // Received exceeds undelivered -> 400
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return/inspect`, {
        method: "POST",
        jar: adminJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              warehouseReceivedEggs: 31,
              acceptedSoundEggs: 31,
              rejectedDamagedEggs: 0,
            },
          ],
        },
      })
    ).response.status,
    400
  );

  // Rollback test on confirmWarehouseInspection
  const stockBeforeRollback = await InventoryItem.findById(whiteEggs._id).lean();
  await assert.rejects(
    () =>
      confirmWarehouseInspection({
        deliveryId: delivery.id,
        payload: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              warehouseReceivedEggs: 30,
              acceptedSoundEggs: 30,
              rejectedDamagedEggs: 0,
            },
          ],
        },
        actingUser: adminUser,
        beforeCommitHook: async () => {
          throw new Error("Simulated inspection failure");
        },
      }),
    /Simulated inspection failure/
  );
  assert.equal(
    (await InventoryItem.findById(whiteEggs._id).lean()).totalBaseEggs,
    stockBeforeRollback.totalBaseEggs
  );
  assert.equal(
    (await WarehouseReturn.findOne({ delivery: delivery.id }).lean()).status,
    RETURN_STATUSES.SUBMITTED
  );

  // Concurrent warehouse inspections -> exactly one 200 and one 409, stock restored once (+30)
  const inspectBody = {
    items: [
      {
        inventoryItemId: whiteEggs._id.toString(),
        warehouseReceivedEggs: 30,
        acceptedSoundEggs: 30,
        rejectedDamagedEggs: 0,
      },
    ],
  };
  const [r1, r2] = await Promise.all([
    requestJson(`/api/deliveries/${delivery.id}/return/inspect`, {
      method: "POST",
      jar: adminJar,
      body: inspectBody,
    }),
    requestJson(`/api/deliveries/${delivery.id}/return/inspect`, {
      method: "POST",
      jar: admin2Jar,
      body: inspectBody,
    }),
  ]);
  const statuses = [r1.response.status, r2.response.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  const stockAfterRace = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(stockAfterRace.totalBaseEggs, stockBeforeRollback.totalBaseEggs + 30);

  await payAndVerifyFullAmount(delivery.id, 60 * 600);
  // Rollback test on closeDelivery
  await assert.rejects(
    () =>
      closeDelivery({
        deliveryId: delivery.id,
        payload: { closureNotes: "Should roll back" },
        actingUser: adminUser,
        beforeCommitHook: async () => {
          throw new Error("Simulated closure failure");
        },
      }),
    /Simulated closure failure/
  );
  assert.equal(
    (await Delivery.findById(delivery.id).lean()).deliveryStatus,
    DELIVERY_STATUSES.RECONCILED
  );

  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/close`, {
        method: "POST",
        jar: adminJar,
        body: {},
      })
    ).response.status,
    200
  );
});

test("6. Decision 2 pending payment block, Decision 1 credit closure & post-closure payment collection", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: whiteEggs,
    requestedEggs: 100,
    deliveredEggs: 100,
    undeliveredEggs: 0,
    damagedEggs: 0,
  }); // 100 * 600 = 60,000 paise due

  assert.equal(delivery.returnStatus, RETURN_STATUSES.NOT_REQUIRED);

  // Driver collects partial UPI payment (20,000 paise), still PENDING verification
  const pendingPayRes = await requestJson(
    `/api/deliveries/${delivery.id}/payments`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        paymentMethod: PAYMENT_METHODS.UPI,
        amountPaise: 20000,
        transactionReference: "UPI-CRED-001",
      },
    }
  );
  assert.equal(pendingPayRes.response.status, 201);
  const firstPayId = pendingPayRes.data.data.payment.id;

  // Decision 2: Credit closure MUST NOT override pending verification!
  const pendingBlockedClose = await requestJson(
    `/api/deliveries/${delivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        authorizeCreditClosure: true,
        creditClosureReason: "Approved 7 day credit arrangement",
      },
    }
  );
  assert.equal(pendingBlockedClose.response.status, 409);
  assert.equal(pendingBlockedClose.data.error.code, "PENDING_PAYMENTS_EXIST");

  // Verify the 20,000 paise payment -> now PARTIALLY_PAID with 40,000 outstanding
  assert.equal(
    (
      await requestJson(`/api/deliveries/payments/${firstPayId}/verify`, {
        method: "POST",
        jar: admin2Jar,
        body: {},
      })
    ).response.status,
    200
  );

  // Standard closure blocked with outstanding balance
  const unpaidClose = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    jar: adminJar,
    body: {},
  });
  assert.equal(unpaidClose.response.status, 409);
  assert.equal(
    unpaidClose.data.error.code,
    "OUTSTANDING_BALANCE_REQUIRES_PAYMENT_OR_CREDIT"
  );

  // Credit closure with short reason rejected
  const shortReasonClose = await requestJson(
    `/api/deliveries/${delivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: { authorizeCreditClosure: true, creditClosureReason: "ok" },
    }
  );
  assert.equal(shortReasonClose.response.status, 400);

  // Authorized credit closure succeeds
  const creditCloseRes = await requestJson(
    `/api/deliveries/${delivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        authorizeCreditClosure: true,
        creditClosureReason: "Net-7 wholesale shop credit approved",
        closureNotes: "Closing delivery under credit exception",
      },
    }
  );
  assert.equal(creditCloseRes.response.status, 200, JSON.stringify(creditCloseRes.data));
  const closed = creditCloseRes.data.data.delivery;
  assert.equal(closed.deliveryStatus, DELIVERY_STATUSES.COMPLETED);
  assert.equal(closed.paymentStatus, DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID);
  assert.equal(closed.outstandingPaise, 40000);
  assert.equal(closed.creditClosure.authorized, true);
  assert.equal(closed.creditClosure.outstandingBalanceAtClosurePaise, 40000);

  // Credit closure notification emitted
  const creditNotifs = await Notification.find({
    relatedEntityId: delivery.id,
    type: NOTIFICATION_TYPES.DELIVERY_CREDIT_CLOSED,
  }).lean();
  assert.ok(creditNotifs.length >= 1);

  // Post-closure remaining payment submission & verification works while keeping delivery COMPLETED
  const postClosePayRes = await requestJson(
    `/api/deliveries/${delivery.id}/payments`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 40000,
        collectorNotes: "Post-closure credit settlement",
      },
    }
  );
  assert.equal(postClosePayRes.response.status, 201, JSON.stringify(postClosePayRes.data));
  const secondPayId = postClosePayRes.data.data.payment.id;

  const verifyPostPayRes = await requestJson(
    `/api/deliveries/payments/${secondPayId}/verify`,
    {
      method: "POST",
      jar: adminJar,
      body: { notes: "Credit balance cleared" },
    }
  );
  assert.equal(verifyPostPayRes.response.status, 200);
  assert.equal(
    verifyPostPayRes.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.COMPLETED
  );
  assert.equal(
    verifyPostPayRes.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PAID
  );
  assert.equal(verifyPostPayRes.data.data.delivery.outstandingPaise, 0);
  // Original credit closure snapshot remains intact
  assert.equal(
    verifyPostPayRes.data.data.delivery.creditClosure
      .outstandingBalanceAtClosurePaise,
    40000
  );
});

test("7. Correction 2 legacy unpriced delivery requires explicit legacy closure authorization & reason", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: legacyEggs,
    requestedEggs: 60,
    deliveredEggs: 60,
    undeliveredEggs: 0,
    damagedEggs: 0,
  });

  // Cannot auto-close as ₹0
  const autoCloseRes = await requestJson(
    `/api/deliveries/${delivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: {},
    }
  );
  assert.equal(autoCloseRes.response.status, 409);
  assert.equal(autoCloseRes.data.error.code, "LEGACY_UNPRICED_CLOSURE_REQUIRED");

  // Credit closure flag also rejected for unpriced legacy
  const creditTryRes = await requestJson(
    `/api/deliveries/${delivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        authorizeCreditClosure: true,
        creditClosureReason: "Wrong flag for legacy delivery",
      },
    }
  );
  assert.equal(creditTryRes.response.status, 409);
  assert.equal(creditTryRes.data.error.code, "LEGACY_UNPRICED_CLOSURE_REQUIRED");

  // Explicit legacy closure succeeds
  const legacyCloseRes = await requestJson(
    `/api/deliveries/${delivery.id}/close`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        authorizeLegacyUnpricedClosure: true,
        legacyClosureReason: "Settled offline under pre-pricing batch register",
      },
    }
  );
  assert.equal(legacyCloseRes.response.status, 200, JSON.stringify(legacyCloseRes.data));
  assert.equal(
    legacyCloseRes.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.COMPLETED
  );
  assert.equal(
    legacyCloseRes.data.data.delivery.legacyUnpricedClosure.authorized,
    true
  );

  const legacyNotifs = await Notification.find({
    relatedEntityId: delivery.id,
    type: NOTIFICATION_TYPES.DELIVERY_LEGACY_CLOSURE_AUTHORIZED,
  }).lean();
  assert.ok(legacyNotifs.length >= 1);
});

test("8. Correction 6 prevents restoring driver to AVAILABLE if another active delivery exists in DB", async () => {
  const delivery1 = await createReconciledDelivery({
    driver: driverB,
    driverJar: driverBJar,
    item: whiteEggs,
    requestedEggs: 60,
    deliveredEggs: 60,
    undeliveredEggs: 0,
    damagedEggs: 0,
  });
  await payAndVerifyFullAmount(delivery1.id, 60 * 600);

  // Create a synthetic secondary ASSIGNED delivery doc for driverB (edge-case guard verification)
  const synthetic = await Delivery.create({
    deliveryReference: `DEL-SYNTH-${Date.now()}`,
    shop: shop._id,
    shopSnapshot: {
      shopName: shop.shopName,
      ownerName: shop.ownerName,
      phone: shop.phone,
      address: shop.address,
      area: "",
      city: shop.city,
      state: "",
      pincode: "",
      latitude: null,
      longitude: null,
    },
    assignedDeliveryPersonnel: driverB._id,
    deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
    assignmentStatus: "PENDING_ACCEPTANCE",
    reservationStatus: "NONE",
    items: [
      {
        inventoryItem: whiteEggs._id,
        itemNameSnapshot: whiteEggs.itemName,
        eggTypeSnapshot: whiteEggs.eggType,
        gradeSnapshot: whiteEggs.grade,
        packagingSnapshot: whiteEggs.packagingConfig,
        requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        requestedQuantity: 30,
        conversionFactorUsed: 1,
        neededEggs: 30,
        pricePerEggPaiseSnapshot: 600,
      },
    ],
    totalRequestedBaseEggs: 30,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  await requestJson(`/api/deliveries/${delivery1.id}/close`, {
    method: "POST",
    jar: adminJar,
    body: {},
  });

  // Because synthetic active delivery exists, driverB must NOT become AVAILABLE
  const driverBDoc = await User.findById(driverB._id).lean();
  assert.notEqual(driverBDoc.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  // Cleanup synthetic doc and list returns endpoint check
  await Delivery.deleteOne({ _id: synthetic._id });
  await User.findByIdAndUpdate(driverB._id, {
    $set: { availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE },
  });

  const listReturnsRes = await requestJson("/api/deliveries/returns?limit=20", {
    jar: adminJar,
  });
  assert.equal(listReturnsRes.response.status, 200);
  assert.ok(Array.isArray(listReturnsRes.data.data));
  assert.ok(listReturnsRes.data.data.length >= 3);
});

test("9. Surplus audit: warehouseReceived > driverReturned requires explicit classification/authorization, preserves conservation, and blocks > undelivered", async () => {
  // Dispatch 300 eggs, reconcile 180 delivered, 120 approved undelivered
  const delivery = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    item: whiteEggs,
    requestedEggs: 300,
    deliveredEggs: 180,
    undeliveredEggs: 120,
    damagedEggs: 0,
    undeliveredReason: "Shop took 180 eggs only",
  });

  // Driver declares 90 returned and 30 shortage (= 120 undelivered)
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return`, {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 90,
              driverShortageEggs: 30,
              driverDiscrepancyReason: "Driver thought 30 eggs were misplaced",
            },
          ],
        },
      })
    ).response.status,
    201
  );

  // Guard 1: Warehouse received exceeding approvedUndelivered (121 > 120) must be blocked strictly
  const overUndeliveredRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 121,
            acceptedSoundEggs: 121,
            rejectedDamagedEggs: 0,
            authorizeSurplus: true,
            surplusClassification:
              WAREHOUSE_SURPLUS_CLASSIFICATIONS.COUNT_CORRECTION_AT_DOCK,
            surplusReason: "Attempting to restore more than approved undelivered",
          },
        ],
      },
    }
  );
  assert.equal(overUndeliveredRes.response.status, 400);
  assert.equal(overUndeliveredRes.data.error.code, "RECEIVED_EXCEEDS_UNDELIVERED");

  // Guard 2: Surplus within approved undelivered (110 > driverReturned 90) WITHOUT authorizeSurplus fails 400
  const unauthSurplusRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 110,
            acceptedSoundEggs: 100,
            rejectedDamagedEggs: 10,
            damageInspectionReason: "10 cracked eggs found in tray",
            discrepancyReason: "10 still missing",
          },
        ],
      },
    }
  );
  assert.equal(unauthSurplusRes.response.status, 400);
  assert.equal(
    unauthSurplusRes.data.error.code,
    "SURPLUS_AUTHORIZATION_REQUIRED"
  );

  // Guard 3: Surplus with authorizeSurplus=true but missing classification or short reason fails 400
  const missingClassRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 110,
            acceptedSoundEggs: 100,
            rejectedDamagedEggs: 10,
            damageInspectionReason: "10 cracked eggs found in tray",
            discrepancyReason: "10 still missing",
            authorizeSurplus: true,
            surplusReason: "Recovered spare tray under truck bench",
          },
        ],
      },
    }
  );
  assert.equal(missingClassRes.response.status, 400);

  // Guard 4: Using authorizeSurplus when warehouseReceived <= driverReturned (e.g. 90 <= 90) fails 400
  const invalidFlagRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 90,
            acceptedSoundEggs: 90,
            rejectedDamagedEggs: 0,
            authorizeSurplus: true,
            surplusClassification:
              WAREHOUSE_SURPLUS_CLASSIFICATIONS.DRIVER_UNDERCOUNT,
            surplusReason: "Invalid flag when no surplus exists",
          },
        ],
      },
    }
  );
  assert.equal(invalidFlagRes.response.status, 400);
  assert.equal(
    invalidFlagRes.data.error.code,
    "INVALID_SURPLUS_AUTHORIZATION"
  );

  const stockBeforeInspect = await InventoryItem.findById(whiteEggs._id).lean();

  // Valid authorized surplus inspection:
  // U=120, driverReturned=90, driverShortage=30
  // warehouseReceived=110 (acceptedSound=100, rejectedDamaged=10)
  // => warehouseSurplus=20, warehouseShortage=0, finalMissing = 30 + 0 - 20 = 10
  // => partition: 100 + 10 + 10 = 120 = U, zero duplication!
  const validSurplusRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 110,
            acceptedSoundEggs: 100,
            rejectedDamagedEggs: 10,
            discrepancyReason: "Net 10 eggs remained unaccounted after tray recovery",
            damageInspectionReason: "10 damaged eggs crushed on corner tray",
            authorizeSurplus: true,
            surplusClassification:
              WAREHOUSE_SURPLUS_CLASSIFICATIONS.LATE_TRUCK_RECOVERY,
            surplusReason:
              "Found 20 eggs tucked in side crate (+20 recovered over driver count 90)",
          },
        ],
        inspectionNotes: "Surplus recovered, damaged separated, net 10 missing",
      },
    }
  );
  assert.equal(
    validSurplusRes.response.status,
    200,
    JSON.stringify(validSurplusRes.data)
  );

  const ret = validSurplusRes.data.data.warehouseReturn;
  assert.equal(ret.hasSurplus, true);
  assert.equal(ret.hasShortage, true);
  assert.equal(ret.hasDiscrepancy, true);

  const line = ret.items[0];
  assert.equal(line.varianceType, WAREHOUSE_VARIANCE_TYPES.SURPLUS);
  assert.equal(line.warehouseShortageEggs, 0);
  assert.equal(line.warehouseSurplusEggs, 20);
  assert.equal(line.warehouseVarianceEggs, -20);
  assert.equal(line.finalMissingEggs, 10);
  assert.equal(line.surplusAuthorized, true);
  assert.equal(
    line.surplusClassification,
    WAREHOUSE_SURPLUS_CLASSIFICATIONS.LATE_TRUCK_RECOVERY
  );
  assert.equal(
    line.driverShortageEggs + line.warehouseShortageEggs - line.warehouseSurplusEggs,
    line.finalMissingEggs
  );
  assert.equal(
    line.acceptedSoundEggs + line.rejectedDamagedEggs + line.finalMissingEggs,
    line.approvedUndeliveredEggs
  );

  assert.equal(ret.totals.varianceType, WAREHOUSE_VARIANCE_TYPES.SURPLUS);
  assert.equal(ret.totals.warehouseShortageEggs, 0);
  assert.equal(ret.totals.warehouseSurplusEggs, 20);
  assert.equal(ret.totals.finalMissingEggs, 10);

  // Stock increased strictly by physically verified acceptedSoundEggs (+100)
  const stockAfterInspect = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(
    stockAfterInspect.totalBaseEggs,
    stockBeforeInspect.totalBaseEggs + 100
  );
  assert.equal(
    stockAfterInspect.availableBaseEggs,
    stockBeforeInspect.availableBaseEggs + 100
  );

  const movements = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: delivery.id,
  }).lean();
  const byType = new Map(movements.map((m) => [m.movementType, m]));

  assert.equal(byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_IN).baseQuantityDelta, 100);
  assert.ok(
    byType
      .get(INVENTORY_MOVEMENT_TYPES.RETURN_IN)
      .reason.includes("Authorized Surplus +20")
  );
  assert.equal(
    byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF).affectedBaseEggs,
    10
  );
  assert.equal(
    byType.get(INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF).affectedBaseEggs,
    10
  );

  const surplusNotifs = await Notification.find({
    relatedEntityId: delivery.id,
    type: NOTIFICATION_TYPES.RETURN_SURPLUS_AUTHORIZED,
  }).lean();
  assert.ok(surplusNotifs.length >= 1);

  await payAndVerifyFullAmount(delivery.id, 180 * 600);
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/close`, {
        method: "POST",
        jar: adminJar,
        body: { closureNotes: "Surplus return inspection closed" },
      })
    ).response.status,
    200
  );
});

test("10. Full recovery surplus zeroes out net shortage cleanly with NO shortage write-off and NO fake shortage reason required", async () => {
  const delivery = await createReconciledDelivery({
    driver: driverB,
    driverJar: driverBJar,
    item: whiteEggs,
    requestedEggs: 100,
    deliveredEggs: 0,
    undeliveredEggs: 100,
    damagedEggs: 0,
    undeliveredReason: "Shop closed; full stock returned",
  });

  // Driver miscounted 85 returned + 15 shortage
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return`, {
        method: "POST",
        jar: driverBJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 85,
              driverShortageEggs: 15,
              driverDiscrepancyReason: "Thought 15 eggs were missing in back row",
            },
          ],
        },
      })
    ).response.status,
    201
  );

  const stockBefore = await InventoryItem.findById(whiteEggs._id).lean();

  // Dock counts all 100 sound eggs returned (15 surplus recovered -> 0 finalMissingEggs!)
  // Notice: no discrepancyReason needed since finalMissingEggs === 0 and dockShortage === 0
  const inspectRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            warehouseReceivedEggs: 100,
            acceptedSoundEggs: 100,
            rejectedDamagedEggs: 0,
            authorizeSurplus: true,
            surplusClassification:
              WAREHOUSE_SURPLUS_CLASSIFICATIONS.DRIVER_UNDERCOUNT,
            surplusReason:
              "All 100 undelivered eggs confirmed present on recount at dock",
          },
        ],
      },
    }
  );
  assert.equal(inspectRes.response.status, 200, JSON.stringify(inspectRes.data));

  const ret = inspectRes.data.data.warehouseReturn;
  assert.equal(ret.hasSurplus, true);
  assert.equal(ret.hasShortage, false);
  assert.equal(ret.totals.varianceType, WAREHOUSE_VARIANCE_TYPES.SURPLUS);
  assert.equal(ret.totals.warehouseSurplusEggs, 15);
  assert.equal(ret.totals.warehouseShortageEggs, 0);
  assert.equal(ret.totals.warehouseVarianceEggs, -15);
  assert.equal(ret.totals.finalMissingEggs, 0);

  const stockAfter = await InventoryItem.findById(whiteEggs._id).lean();
  assert.equal(stockAfter.totalBaseEggs, stockBefore.totalBaseEggs + 100);

  // Zero shortage write-offs created because net shortage was recovered to 0
  const shortageWriteOffs = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: delivery.id,
    movementType: INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF,
  }).lean();
  assert.equal(shortageWriteOffs.length, 0);

  // 0 billable delivered eggs -> totalAmountDuePaise === 0 -> standard closure allowed immediately
  const closeRes = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    jar: adminJar,
    body: { closureNotes: "Zero delivered; full return recovered" },
  });
  assert.equal(closeRes.response.status, 200, JSON.stringify(closeRes.data));
});

test("11. Multi-item return prevents opposite dock shortage and dock surplus from canceling in totals (MIXED classification)", async () => {
  const secondItem = await InventoryItem.create({
    itemName: "Return Test Brown Eggs",
    normalizedName: "return test brown eggs",
    eggType: "BROWN_EGGS",
    grade: "MEDIUM",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 2000,
    reservedBaseEggs: 0,
    availableBaseEggs: 2000,
    minimumStockBaseEggs: 150,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 700,
    priceUpdatedAt: new Date(),
    priceUpdatedBy: adminUser._id,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  // Two-line delivery: 100 white + 100 brown
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 100,
          requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        },
        {
          inventoryItemId: secondItem._id.toString(),
          requestedQuantity: 100,
          requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const delId = createRes.data.data.delivery.id;

  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/accept`, {
        method: "POST",
        jar: driverAJar,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/dispatch`, {
        method: "POST",
        jar: adminJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/start`, {
        method: "POST",
        jar: driverAJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/reached-shop`, {
        method: "POST",
        jar: driverAJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/reconciliation`, {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              deliveredEggs: 20,
              undeliveredEggs: 80,
              damagedEggs: 0,
              undeliveredReason: "Shop took 20",
            },
            {
              inventoryItemId: secondItem._id.toString(),
              deliveredEggs: 20,
              undeliveredEggs: 80,
              damagedEggs: 0,
              undeliveredReason: "Shop took 20",
            },
          ],
        },
      })
    ).response.status,
    201
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/reconciliation/approve`, {
        method: "POST",
        jar: adminJar,
        body: {},
      })
    ).response.status,
    200
  );

  // Driver returns: white 70 (short 10) and brown 60 (short 20)
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/return`, {
        method: "POST",
        jar: driverAJar,
        body: {
          items: [
            {
              inventoryItemId: whiteEggs._id.toString(),
              driverReturnedEggs: 70,
              driverShortageEggs: 10,
              driverDiscrepancyReason: "10 white missing",
            },
            {
              inventoryItemId: secondItem._id.toString(),
              driverReturnedEggs: 60,
              driverShortageEggs: 20,
              driverDiscrepancyReason: "20 brown miscounted",
            },
          ],
        },
      })
    ).response.status,
    201
  );

  // Inspection:
  // White: received 60 (dock shortage +10 vs driver 70, finalMissing 20)
  // Brown: received 70 (dock surplus +10 vs driver 60, finalMissing 10)
  // Net signed variance sums (+10) + (-10) = 0, MUST still preserve warehouseShortageEggs=10, warehouseSurplusEggs=10, MIXED!
  const inspectRes = await requestJson(`/api/deliveries/${delId}/return/inspect`, {
    method: "POST",
    jar: adminJar,
    body: {
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          warehouseReceivedEggs: 60,
          acceptedSoundEggs: 60,
          rejectedDamagedEggs: 0,
          discrepancyReason: "10 more white missing at unloading dock",
        },
        {
          inventoryItemId: secondItem._id.toString(),
          warehouseReceivedEggs: 70,
          acceptedSoundEggs: 70,
          rejectedDamagedEggs: 0,
          discrepancyReason: "10 brown still missing net of recovered tray",
          authorizeSurplus: true,
          surplusClassification:
            WAREHOUSE_SURPLUS_CLASSIFICATIONS.DRIVER_UNDERCOUNT,
          surplusReason: "10 extra brown eggs found mixed in white crate",
        },
      ],
    },
  });
  assert.equal(inspectRes.response.status, 200, JSON.stringify(inspectRes.data));

  const ret = inspectRes.data.data.warehouseReturn;
  assert.equal(ret.hasShortage, true);
  assert.equal(ret.hasSurplus, true);
  assert.equal(ret.totals.warehouseShortageEggs, 10);
  assert.equal(ret.totals.warehouseSurplusEggs, 10);
  assert.equal(ret.totals.warehouseVarianceEggs, 0);
  assert.equal(ret.totals.varianceType, WAREHOUSE_VARIANCE_TYPES.MIXED);
  assert.equal(ret.totals.finalMissingEggs, 30); // 20 + 10 = 30

  const retWhite = ret.items.find(
    (i) => i.inventoryItem === whiteEggs._id.toString()
  );
  const retBrown = ret.items.find(
    (i) => i.inventoryItem === secondItem._id.toString()
  );
  assert.equal(retWhite.varianceType, WAREHOUSE_VARIANCE_TYPES.SHORTAGE);
  assert.equal(retBrown.varianceType, WAREHOUSE_VARIANCE_TYPES.SURPLUS);
  assert.equal(retWhite.warehouseShortageEggs, 10);
  assert.equal(retBrown.warehouseSurplusEggs, 10);

  await payAndVerifyFullAmount(delId, 20 * 600 + 20 * 700);
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delId}/close`, {
        method: "POST",
        jar: adminJar,
        body: {},
      })
    ).response.status,
    200
  );
});
