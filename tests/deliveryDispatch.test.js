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
  "green_valley_eggs_test_dispatch"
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
const Counter = (await import("../src/models/Counter.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { dispatchDelivery } = await import(
  "../src/services/deliveryService.js"
);
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  ASSIGNMENT_STATUSES,
  DELIVERY_STATUSES,
  RESERVATION_STATUSES,
} = await import("../src/constants/delivery.js");
const {
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
} = await import("../src/constants/inventory.js");

let server;
let baseUrl;
let adminUser;
let adminJar = {};
let driverAJar = {};
let driverBJar = {};
let driverA;
let driverB;
let shop;
let eggsItem;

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

const assertStockState = async (
  itemId,
  { totalBaseEggs, availableBaseEggs, reservedBaseEggs }
) => {
  const doc = await InventoryItem.findById(itemId).lean();
  assert.ok(doc);
  assert.equal(
    doc.availableBaseEggs + doc.reservedBaseEggs,
    doc.totalBaseEggs,
    "Inventory invariant violated"
  );
  if (totalBaseEggs !== undefined) assert.equal(doc.totalBaseEggs, totalBaseEggs);
  if (availableBaseEggs !== undefined)
    assert.equal(doc.availableBaseEggs, availableBaseEggs);
  if (reservedBaseEggs !== undefined)
    assert.equal(doc.reservedBaseEggs, reservedBaseEggs);
  return doc;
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
    Counter.init(),
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const adminPass = "DispatchAdmin!123";
  const driverPass = "DispatchDriver!123";

  adminUser = await User.create({
    fullName: "Dispatch Admin",
    email: "dispatch.admin@example.com",
    phone: "+919600000001",
    password: adminPass,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverA = await User.create({
    fullName: "Dispatch Driver A",
    email: "dispatch.driver.a@example.com",
    phone: "+919600000002",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  driverB = await User.create({
    fullName: "Dispatch Driver B",
    email: "dispatch.driver.b@example.com",
    phone: "+919600000003",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  shop = await Shop.create({
    shopName: "Emerald Superstore",
    ownerName: "Meera Nair",
    phone: "+919666000101",
    address: "221 Residency Road",
    area: "Shanthala Nagar",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560025",
    latitude: 12.9716,
    longitude: 77.5946,
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  eggsItem = await InventoryItem.create({
    itemName: "Farm Fresh White Eggs",
    normalizedName: "farm fresh white eggs",
    eggType: "WHITE_EGGS",
    grade: "LARGE",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 1200,
    reservedBaseEggs: 0,
    availableBaseEggs: 1200,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = await loginUser("dispatch.admin@example.com", adminPass);
  driverAJar = await loginUser("dispatch.driver.a@example.com", driverPass);
  driverBJar = await loginUser("dispatch.driver.b@example.com", driverPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("Dispatch rejects pre-acceptance, cancelled, and driver-initiated dispatch attempts", async () => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: eggsItem._id.toString(),
          requestedQuantity: 2,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const deliveryId = createRes.data.data.delivery.id;

  // Before driver accepts (ASSIGNED / PENDING_ACCEPTANCE)
  const preAcceptDispatch = await requestJson(
    `/api/deliveries/${deliveryId}/dispatch`,
    { method: "POST", jar: adminJar, body: {} }
  );
  assert.equal(preAcceptDispatch.response.status, 409);

  // Driver cannot start journey before dispatch
  const startBeforeAccept = await requestJson(
    `/api/deliveries/${deliveryId}/start`,
    { method: "POST", jar: driverAJar, body: {} }
  );
  assert.equal(startBeforeAccept.response.status, 409);

  // Driver cannot dispatch
  const driverDispatchForbidden = await requestJson(
    `/api/deliveries/${deliveryId}/dispatch`,
    { method: "POST", jar: driverAJar, body: {} }
  );
  assert.equal(driverDispatchForbidden.response.status, 403);

  // Cancel and attempt dispatch on cancelled delivery
  const cancelRes = await requestJson(`/api/deliveries/${deliveryId}/cancel`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "Pre-dispatch cancellation verification" },
  });
  assert.equal(cancelRes.response.status, 200);

  const cancelledDispatch = await requestJson(
    `/api/deliveries/${deliveryId}/dispatch`,
    { method: "POST", jar: adminJar, body: {} }
  );
  assert.equal(cancelledDispatch.response.status, 409);

  await assertStockState(eggsItem._id, {
    totalBaseEggs: 1200,
    availableBaseEggs: 1200,
    reservedBaseEggs: 0,
  });
});

test("Dispatch transaction rollback leaves inventory, movements, and delivery untouched", async () => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: eggsItem._id.toString(),
          requestedQuantity: 4,
          requestedUnit: INVENTORY_UNITS.TRAYS, // 120 eggs
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const deliveryId = createRes.data.data.delivery.id;

  const acceptRes = await requestJson(`/api/deliveries/${deliveryId}/accept`, {
    method: "POST",
    jar: driverAJar,
  });
  assert.equal(acceptRes.response.status, 200);

  const movementsBefore = await InventoryMovement.countDocuments({
    referenceId: deliveryId,
  });

  await assert.rejects(
    dispatchDelivery({
      deliveryId,
      dispatchNotes: "Should roll back",
      actingUser: adminUser,
      beforeCommitHook: async () => {
        throw new Error("Simulated dispatch rollback failure");
      },
    }),
    /Simulated dispatch rollback failure/
  );

  const deliveryAfter = await Delivery.findById(deliveryId).lean();
  assert.equal(deliveryAfter.deliveryStatus, DELIVERY_STATUSES.ACCEPTED);
  assert.equal(deliveryAfter.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(deliveryAfter.dispatchedAt, null);
  assert.equal(
    await InventoryMovement.countDocuments({ referenceId: deliveryId }),
    movementsBefore
  );
  await assertStockState(eggsItem._id, {
    totalBaseEggs: 1200,
    availableBaseEggs: 1080,
    reservedBaseEggs: 120,
  });

  // Cleanup via pre-dispatch cancel
  await requestJson(`/api/deliveries/${deliveryId}/cancel`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "Cleanup after rollback test" },
  });
  await assertStockState(eggsItem._id, {
    totalBaseEggs: 1200,
    availableBaseEggs: 1200,
    reservedBaseEggs: 0,
  });
});

test("Full Phase 5 lifecycle: Dispatch deducts inventory atomically, Start Journey, Reached Shop, Idempotency & Security", async () => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: eggsItem._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.RACKS, // 12 * 30 = 360 eggs
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const delivery = createRes.data.data.delivery;
  const deliveryId = delivery.id;

  // Reserved: 360, available: 840, total: 1200
  await assertStockState(eggsItem._id, {
    totalBaseEggs: 1200,
    availableBaseEggs: 840,
    reservedBaseEggs: 360,
  });

  // Accept delivery
  const acceptRes = await requestJson(`/api/deliveries/${deliveryId}/accept`, {
    method: "POST",
    jar: driverAJar,
  });
  assert.equal(acceptRes.response.status, 200);

  // Driver cannot start journey or reach shop before dispatch
  const preDispatchStart = await requestJson(
    `/api/deliveries/${deliveryId}/start`,
    { method: "POST", jar: driverAJar, body: {} }
  );
  assert.equal(preDispatchStart.response.status, 409);

  const preDispatchReached = await requestJson(
    `/api/deliveries/${deliveryId}/reached-shop`,
    { method: "POST", jar: driverAJar, body: {} }
  );
  assert.equal(preDispatchReached.response.status, 409);

  // Modify item name after acceptance to verify historical snapshot immutability on dispatch movement
  await InventoryItem.findByIdAndUpdate(eggsItem._id, {
    $set: { itemName: "Renamed After Acceptance Eggs" },
  });

  // Confirm dispatch with idempotency key
  const dispKey = `disp-key-${Date.now()}`;
  const dispatchRes = await requestJson(
    `/api/deliveries/${deliveryId}/dispatch`,
    {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": dispKey },
      body: { dispatchNotes: "Loaded onto Van #4 at Bay 2" },
    }
  );
  assert.equal(dispatchRes.response.status, 200);
  assert.equal(dispatchRes.data.data.idempotentReplay, false);
  const dispatched = dispatchRes.data.data.delivery;
  assert.equal(dispatched.deliveryStatus, DELIVERY_STATUSES.DISPATCHED);
  assert.equal(dispatched.assignmentStatus, ASSIGNMENT_STATUSES.ACCEPTED);
  assert.equal(dispatched.reservationStatus, RESERVATION_STATUSES.DISPATCHED);
  assert.equal(dispatched.totalDispatchedBaseEggs, 360);
  assert.equal(dispatched.items[0].dispatchedEggs, 360);
  assert.equal(dispatched.dispatchNotes, "Loaded onto Van #4 at Bay 2");
  assert.ok(dispatched.dispatchedAt);
  assert.equal(dispatched.dispatchedBy.id, adminUser._id.toString());

  // Inventory deduction check: total -= 360, reserved -= 360, available unchanged (840)
  await assertStockState(eggsItem._id, {
    totalBaseEggs: 840,
    availableBaseEggs: 840,
    reservedBaseEggs: 0,
  });

  // STOCK_DISPATCHED movement verification
  const dispatchMovement = await InventoryMovement.findOne({
    referenceId: deliveryId,
    movementType: INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED,
  }).lean();
  assert.ok(dispatchMovement);
  assert.equal(dispatchMovement.baseQuantityDelta, -360);
  assert.equal(dispatchMovement.previousBaseQuantity, 1200);
  assert.equal(dispatchMovement.newBaseQuantity, 840);
  assert.equal(dispatchMovement.deliveryReference, delivery.deliveryReference);
  assert.equal(
    dispatchMovement.itemSnapshot.itemName,
    "Farm Fresh White Eggs"
  );
  assert.equal(dispatchMovement.performedBy.toString(), adminUser._id.toString());
  assert.ok(dispatchMovement.operationKey.includes("STOCK_DISPATCHED"));

  // Cannot cancel after dispatch
  const postDispatchCancel = await requestJson(
    `/api/deliveries/${deliveryId}/cancel`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Attempt post-dispatch cancel" },
    }
  );
  assert.equal(postDispatchCancel.response.status, 409);

  // Driver notification created without customer phone leak
  const dispatchNotif = await Notification.find({
    recipient: driverA._id,
    relatedEntityId: deliveryId,
    type: NOTIFICATION_TYPES.DELIVERY_DISPATCHED,
  }).lean();
  assert.equal(dispatchNotif.length, 1);
  assert.ok(!dispatchNotif[0].message.includes(shop.phone));

  // Retry dispatch with SAME Idempotency-Key -> idempotent replay, zero extra movements/notifs/audits
  const auditCountBeforeReplay = await AuditLog.countDocuments({
    entityId: deliveryId,
    action: "DELIVERY_DISPATCHED",
  });
  const dispatchReplay = await requestJson(
    `/api/deliveries/${deliveryId}/dispatch`,
    {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": dispKey },
      body: { dispatchNotes: "Loaded onto Van #4 at Bay 2" },
    }
  );
  assert.equal(dispatchReplay.response.status, 200);
  assert.equal(dispatchReplay.data.data.idempotentReplay, true);
  assert.equal(
    await AuditLog.countDocuments({
      entityId: deliveryId,
      action: "DELIVERY_DISPATCHED",
    }),
    auditCountBeforeReplay
  );
  assert.equal(
    await Notification.countDocuments({
      recipient: driverA._id,
      relatedEntityId: deliveryId,
      type: NOTIFICATION_TYPES.DELIVERY_DISPATCHED,
    }),
    1
  );

  // Second dispatch attempt without matching key -> 409 ALREADY_DISPATCHED
  const duplicateDispatch = await requestJson(
    `/api/deliveries/${deliveryId}/dispatch`,
    {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": "different-key" },
      body: {},
    }
  );
  assert.equal(duplicateDispatch.response.status, 409);
  assert.equal(duplicateDispatch.data.error.code, "ALREADY_DISPATCHED");

  // Reached-shop cannot precede Start Journey
  const reachedBeforeStart = await requestJson(
    `/api/deliveries/${deliveryId}/reached-shop`,
    { method: "POST", jar: driverAJar, body: {} }
  );
  assert.equal(reachedBeforeStart.response.status, 409);

  // Cross-driver & Admin cannot start journey
  const crossStart = await requestJson(`/api/deliveries/${deliveryId}/start`, {
    method: "POST",
    jar: driverBJar,
    body: {},
  });
  assert.equal(crossStart.response.status, 403);

  const adminStart = await requestJson(`/api/deliveries/${deliveryId}/start`, {
    method: "POST",
    jar: adminJar,
    body: {},
  });
  assert.equal(adminStart.response.status, 403);

  // Driver A starts journey with idempotency key
  const startKey = `start-${Date.now()}`;
  const startRes = await requestJson(`/api/deliveries/${deliveryId}/start`, {
    method: "POST",
    jar: driverAJar,
    extraHeaders: { "Idempotency-Key": startKey },
    body: {},
  });
  assert.equal(startRes.response.status, 200);
  assert.equal(startRes.data.data.delivery.deliveryStatus, DELIVERY_STATUSES.IN_TRANSIT);
  assert.ok(startRes.data.data.delivery.startedAt);

  // Driver availability transitions to ON_DELIVERY, stock untouched
  const driverAInTransit = await User.findById(driverA._id).lean();
  assert.equal(
    driverAInTransit.availabilityStatus,
    DELIVERY_AVAILABILITY.ON_DELIVERY
  );
  await assertStockState(eggsItem._id, {
    totalBaseEggs: 840,
    availableBaseEggs: 840,
    reservedBaseEggs: 0,
  });

  // Start journey idempotent replay -> 200 without duplicate admin notifications
  const transitNotifBefore = await Notification.countDocuments({
    relatedEntityId: deliveryId,
    type: NOTIFICATION_TYPES.DELIVERY_IN_TRANSIT,
  });
  assert.equal(transitNotifBefore, 1);

  const startReplay = await requestJson(`/api/deliveries/${deliveryId}/start`, {
    method: "POST",
    jar: driverAJar,
    extraHeaders: { "Idempotency-Key": startKey },
    body: {},
  });
  assert.equal(startReplay.response.status, 200);
  assert.equal(startReplay.data.data.idempotentReplay, true);
  assert.equal(
    await Notification.countDocuments({
      relatedEntityId: deliveryId,
      type: NOTIFICATION_TYPES.DELIVERY_IN_TRANSIT,
    }),
    1
  );

  // Repeated non-idempotent start -> 409
  const dupStart = await requestJson(`/api/deliveries/${deliveryId}/start`, {
    method: "POST",
    jar: driverAJar,
    body: {},
  });
  assert.equal(dupStart.response.status, 409);

  // Driver B cannot mark reached-shop
  const crossReached = await requestJson(
    `/api/deliveries/${deliveryId}/reached-shop`,
    { method: "POST", jar: driverBJar, body: {} }
  );
  assert.equal(crossReached.response.status, 403);

  // Admin cannot mark reached-shop
  const adminReached = await requestJson(
    `/api/deliveries/${deliveryId}/reached-shop`,
    { method: "POST", jar: adminJar, body: {} }
  );
  assert.equal(adminReached.response.status, 403);

  // Driver A marks reached shop
  const reachKey = `reach-${Date.now()}`;
  const reachedRes = await requestJson(
    `/api/deliveries/${deliveryId}/reached-shop`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": reachKey },
      body: {},
    }
  );
  assert.equal(reachedRes.response.status, 200);
  const reached = reachedRes.data.data.delivery;
  assert.equal(reached.deliveryStatus, DELIVERY_STATUSES.REACHED_SHOP);
  assert.ok(reached.reachedShopAt);

  // Inventory count still untouched after start + reached-shop (only 1 reserve + 1 dispatch)
  assert.equal(
    await InventoryMovement.countDocuments({ referenceId: deliveryId }),
    2
  );

  // Driver A still cannot receive another delivery while holding REACHED_SHOP
  const secondAssign = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: eggsItem._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(secondAssign.response.status, 409);

  // Audit logs exist for all 3 Phase 5 steps
  const audits = await AuditLog.find({
    entityId: deliveryId,
    action: {
      $in: [
        "DELIVERY_DISPATCHED",
        "DELIVERY_STARTED_JOURNEY",
        "DELIVERY_REACHED_SHOP",
      ],
    },
  }).lean();
  assert.equal(audits.length, 3);
});

test("Concurrent dispatch attempts execute stock deduction at most once", async () => {
  // Driver B takes 2 trays = 60 eggs out of remaining 840
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverB._id.toString(),
      items: [
        {
          inventoryItemId: eggsItem._id.toString(),
          requestedQuantity: 2,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const deliveryId = createRes.data.data.delivery.id;

  const acceptRes = await requestJson(`/api/deliveries/${deliveryId}/accept`, {
    method: "POST",
    jar: driverBJar,
  });
  assert.equal(acceptRes.response.status, 200);

  const [d1, d2] = await Promise.all([
    requestJson(`/api/deliveries/${deliveryId}/dispatch`, {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": "race-key-1" },
      body: { dispatchNotes: "Race 1" },
    }),
    requestJson(`/api/deliveries/${deliveryId}/dispatch`, {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": "race-key-2" },
      body: { dispatchNotes: "Race 2" },
    }),
  ]);

  const statuses = [d1.response.status, d2.response.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  // Remaining stock: 840 - 60 = 780 total, 780 available, 0 reserved
  await assertStockState(eggsItem._id, {
    totalBaseEggs: 780,
    availableBaseEggs: 780,
    reservedBaseEggs: 0,
  });

  assert.equal(
    await InventoryMovement.countDocuments({
      referenceId: deliveryId,
      movementType: INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED,
    }),
    1
  );
});
