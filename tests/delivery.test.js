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
  "green_valley_eggs_test_deliveries"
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
const { createDeliveryAndAssign } = await import(
  "../src/services/deliveryService.js"
);
const { runAssignmentExpirySweep } = await import(
  "../src/jobs/assignmentExpiryWorker.js"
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
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
  REASON_CATEGORIES,
} = await import("../src/constants/inventory.js");

let server;
let baseUrl;
let adminUser;
let adminJar = {};
let driverAJar = {};
let driverBJar = {};
let driverA;
let driverB;
let pendingDriver;
let suspendedDriver;
let activeShop;
let inactiveShop;
let whiteEggs;
let brownEggs;
let inactiveItem;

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

const assertStockInvariant = async (itemId) => {
  const doc = await InventoryItem.findById(itemId).lean();
  assert.ok(doc, "InventoryItem must exist");
  assert.equal(
    doc.availableBaseEggs + doc.reservedBaseEggs,
    doc.totalBaseEggs,
    "availableBaseEggs + reservedBaseEggs must equal totalBaseEggs"
  );
  assert.ok(doc.availableBaseEggs >= 0);
  assert.ok(doc.reservedBaseEggs >= 0);
  assert.ok(doc.totalBaseEggs >= 0);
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

  const adminPass = "AdminDelivery!123";
  const driverPass = "DriverDelivery!123";

  adminUser = await User.create({
    fullName: "Phase4 Admin",
    email: "p4.admin@example.com",
    phone: "+919700000001",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverA = await User.create({
    fullName: "Driver Alpha",
    email: "driver.a@example.com",
    phone: "+919700000002",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  driverB = await User.create({
    fullName: "Driver Beta",
    email: "driver.b@example.com",
    phone: "+919700000003",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  pendingDriver = await User.create({
    fullName: "Driver Pending",
    email: "driver.pending@example.com",
    phone: "+919700000004",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
    approvalStatus: APPROVAL_STATUSES.PENDING_APPROVAL,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  suspendedDriver = await User.create({
    fullName: "Driver Suspended",
    email: "driver.suspended@example.com",
    phone: "+919700000005",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.SUSPENDED,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  activeShop = await Shop.create({
    shopName: "Sunrise Mart",
    ownerName: "Kavita Rao",
    phone: "+919888000101",
    address: "14 MG Road",
    area: "Indiranagar",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560038",
    latitude: 12.9784,
    longitude: 77.6408,
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  inactiveShop = await Shop.create({
    shopName: "Closed Corner Shop",
    ownerName: "Ramesh Iyer",
    phone: "+919888000102",
    address: "99 Old Street",
    city: "Bengaluru",
    status: "INACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  whiteEggs = await InventoryItem.create({
    itemName: "White Eggs Large",
    normalizedName: "white eggs large",
    eggType: "WHITE_EGGS",
    grade: "LARGE",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 1500,
    reservedBaseEggs: 0,
    availableBaseEggs: 1500,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  brownEggs = await InventoryItem.create({
    itemName: "Brown Eggs Medium",
    normalizedName: "brown eggs medium",
    eggType: "BROWN_EGGS",
    grade: "MEDIUM",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 24, traysPerBox: 8, traysPerRack: 10 },
    totalBaseEggs: 480,
    reservedBaseEggs: 0,
    availableBaseEggs: 480,
    minimumStockBaseEggs: 120,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  inactiveItem = await InventoryItem.create({
    itemName: "Archived Duck Eggs",
    normalizedName: "archived duck eggs",
    eggType: "DUCK_EGGS",
    grade: "STANDARD",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 300,
    reservedBaseEggs: 0,
    availableBaseEggs: 300,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    isActive: false,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  adminJar = await loginUser("p4.admin@example.com", adminPass);
  driverAJar = await loginUser("driver.a@example.com", driverPass);
  driverBJar = await loginUser("driver.b@example.com", driverPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("GET /api/deliveries/available-personnel returns only eligible AVAILABLE drivers", async () => {
  const res = await requestJson("/api/deliveries/available-personnel", {
    jar: adminJar,
  });
  assert.equal(res.response.status, 200);
  const emails = res.data.data.map((u) => u.email);
  assert.ok(emails.includes("driver.a@example.com"));
  assert.ok(emails.includes("driver.b@example.com"));
  assert.ok(!emails.includes("driver.pending@example.com"));
  assert.ok(!emails.includes("driver.suspended@example.com"));
  assert.ok(!emails.includes("p4.admin@example.com"));

  const forbidden = await requestJson("/api/deliveries/available-personnel", {
    jar: driverAJar,
  });
  assert.equal(forbidden.response.status, 403);
});

test("Validation & negative guards reject invalid shops, inactive products, duplicates, and ineligible drivers", async () => {
  const fakeShopId = new mongoose.Types.ObjectId().toString();
  const resMissingShop = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: fakeShopId,
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(resMissingShop.response.status, 404);

  const resInactiveShop = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: inactiveShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(resInactiveShop.response.status, 400);

  const resInactiveProd = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: inactiveItem._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(resInactiveProd.response.status, 400);

  const resDupItems = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 2,
          requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        },
      ],
    },
  });
  assert.equal(resDupItems.response.status, 400);

  for (const ineligible of [pendingDriver, suspendedDriver, adminUser]) {
    const res = await requestJson("/api/deliveries", {
      method: "POST",
      jar: adminJar,
      body: {
        shopId: activeShop._id.toString(),
        deliveryPersonnelId: ineligible._id.toString(),
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            requestedQuantity: 1,
            requestedUnit: INVENTORY_UNITS.TRAYS,
          },
        ],
      },
    });
    assert.equal(res.response.status, 400);
  }

  const resInsufficient = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: brownEggs._id.toString(),
          requestedQuantity: 5,
          requestedUnit: INVENTORY_UNITS.RACKS,
        },
      ],
    },
  });
  assert.equal(resInsufficient.response.status, 400);
  const brownCheck = await assertStockInvariant(brownEggs._id);
  assert.equal(brownCheck.availableBaseEggs, 480);
  assert.equal(brownCheck.reservedBaseEggs, 0);
});

test("Transaction rollback on creation leaves inventory, movements, deliveries, and driver unchanged", async () => {
  const beforeDeliveries = await Delivery.countDocuments();
  const beforeMovements = await InventoryMovement.countDocuments();

  await assert.rejects(
    createDeliveryAndAssign({
      payload: {
        shopId: activeShop._id.toString(),
        deliveryPersonnelId: driverA._id.toString(),
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            requestedQuantity: 2,
            requestedUnit: INVENTORY_UNITS.TRAYS,
          },
        ],
      },
      actingUser: adminUser,
      beforeCommitHook: async () => {
        throw new Error("Simulated mid-transaction failure");
      },
    }),
    /Simulated mid-transaction failure/
  );

  assert.equal(await Delivery.countDocuments(), beforeDeliveries);
  assert.equal(await InventoryMovement.countDocuments(), beforeMovements);
  const stockAfter = await assertStockInvariant(whiteEggs._id);
  assert.equal(stockAfter.availableBaseEggs, 1500);
  assert.equal(stockAfter.reservedBaseEggs, 0);
  const freshDriver = await User.findById(driverA._id).lean();
  assert.equal(freshDriver.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);
});

test("Create delivery atomically reserves stock, captures snapshots, enforces idempotency, and accepts assignment", async () => {
  const idempotencyKey = `del-idem-${Date.now()}`;
  const res = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    extraHeaders: { "Idempotency-Key": idempotencyKey },
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      deliveryInstructions: "Side entrance unloading bay",
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.RACKS,
        },
        {
          inventoryItemId: brownEggs._id.toString(),
          requestedQuantity: 2,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });

  assert.equal(res.response.status, 201);
  const created = res.data.data.delivery;
  assert.match(created.deliveryReference, /^DEL-\d{4}-\d{5}$/);
  assert.equal(created.deliveryStatus, DELIVERY_STATUSES.ASSIGNED);
  assert.equal(created.assignmentStatus, ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE);
  assert.equal(created.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(created.assignmentCycle, 1);
  // White: 1 rack = 12 * 30 = 360; Brown: 2 trays = 2 * 24 = 48; Total = 408
  assert.equal(created.totalRequestedBaseEggs, 408);
  assert.equal(created.items[0].neededEggs, 360);
  assert.equal(created.items[0].conversionFactorUsed, 360);
  assert.equal(created.items[1].neededEggs, 48);
  assert.equal(created.items[1].conversionFactorUsed, 24);
  assert.equal(created.unitPrice, undefined);
  assert.equal(created.totalAmount, undefined);

  const whiteAfter = await assertStockInvariant(whiteEggs._id);
  assert.equal(whiteAfter.availableBaseEggs, 1140);
  assert.equal(whiteAfter.reservedBaseEggs, 360);

  const brownAfter = await assertStockInvariant(brownEggs._id);
  assert.equal(brownAfter.availableBaseEggs, 432);
  assert.equal(brownAfter.reservedBaseEggs, 48);

  const freshDriverA = await User.findById(driverA._id).lean();
  assert.equal(freshDriverA.availabilityStatus, DELIVERY_AVAILABILITY.ASSIGNED);

  // Check driver notification created
  const driverNotif = await Notification.findOne({
    recipient: driverA._id,
    type: NOTIFICATION_TYPES.DELIVERY_ASSIGNED,
    relatedEntityId: created.id,
  }).lean();
  assert.ok(driverNotif);

  // Duplicate idempotency key returns 409 without double reservation
  const dupRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    extraHeaders: { "Idempotency-Key": idempotencyKey },
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverB._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(dupRes.response.status, 409);
  assert.equal(dupRes.data.error.code, "DUPLICATE_REQUEST");

  // Single-active-delivery rule blocks assigning second delivery to driver A
  const busyDriverRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(busyDriverRes.response.status, 409);

  // Cross-driver access control checks
  const driverBForbiddenGet = await requestJson(`/api/deliveries/${created.id}`, {
    jar: driverBJar,
  });
  assert.equal(driverBForbiddenGet.response.status, 403);

  const driverBForbiddenAccept = await requestJson(
    `/api/deliveries/${created.id}/accept`,
    { method: "POST", jar: driverBJar }
  );
  assert.equal(driverBForbiddenAccept.response.status, 403);

  // Snapshot immutability: rename product & change packagingConfig after creation
  await InventoryItem.findByIdAndUpdate(whiteEggs._id, {
    $set: {
      itemName: "White Eggs Renamed",
      "packagingConfig.eggsPerTray": 20,
    },
  });

  // Driver A accepts
  const acceptRes = await requestJson(`/api/deliveries/${created.id}/accept`, {
    method: "POST",
    jar: driverAJar,
  });
  assert.equal(acceptRes.response.status, 200);
  const accepted = acceptRes.data.data.delivery;
  assert.equal(accepted.deliveryStatus, DELIVERY_STATUSES.ACCEPTED);
  assert.equal(accepted.assignmentStatus, ASSIGNMENT_STATUSES.ACCEPTED);
  assert.equal(accepted.items[0].itemNameSnapshot, "White Eggs Large");
  assert.equal(accepted.items[0].packagingSnapshot.eggsPerTray, 30);
  assert.equal(accepted.items[0].neededEggs, 360);

  // Driver cannot cancel
  const driverCancelForbidden = await requestJson(
    `/api/deliveries/${created.id}/cancel`,
    { method: "POST", jar: driverAJar, body: { reason: "Want to stop" } }
  );
  assert.equal(driverCancelForbidden.response.status, 403);

  // Pre-dispatch Admin cancel releases stock & restores driver A to AVAILABLE
  const cancelRes = await requestJson(`/api/deliveries/${created.id}/cancel`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "Shop closed unexpectedly before dispatch" },
  });
  assert.equal(cancelRes.response.status, 200);
  const cancelled = cancelRes.data.data.delivery;
  assert.equal(cancelled.deliveryStatus, DELIVERY_STATUSES.CANCELLED);
  assert.equal(cancelled.reservationStatus, RESERVATION_STATUSES.RELEASED);

  const whiteRestored = await assertStockInvariant(whiteEggs._id);
  assert.equal(whiteRestored.availableBaseEggs, 1500);
  assert.equal(whiteRestored.reservedBaseEggs, 0);
  const brownRestored = await assertStockInvariant(brownEggs._id);
  assert.equal(brownRestored.availableBaseEggs, 480);
  assert.equal(brownRestored.reservedBaseEggs, 0);
  const driverAAfterCancel = await User.findById(driverA._id).lean();
  assert.equal(driverAAfterCancel.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  // Restore original item packaging for remaining tests
  await InventoryItem.findByIdAndUpdate(whiteEggs._id, {
    $set: {
      itemName: "White Eggs Large",
      "packagingConfig.eggsPerTray": 30,
    },
  });
});

test("Rejection immediately releases stock, enforces mandatory reason, and reassignment freshly checks stock", async () => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: brownEggs._id.toString(),
          requestedQuantity: 10,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const delivery = createRes.data.data.delivery; // 10 * 24 = 240 eggs reserved out of 480

  const rejectNoReason = await requestJson(
    `/api/deliveries/${delivery.id}/reject`,
    { method: "POST", jar: driverAJar, body: { reason: "" } }
  );
  assert.equal(rejectNoReason.response.status, 400);

  const rejectRes = await requestJson(
    `/api/deliveries/${delivery.id}/reject`,
    {
      method: "POST",
      jar: driverAJar,
      body: { reason: "Vehicle puncture on route" },
    }
  );
  assert.equal(rejectRes.response.status, 200);
  const rejected = rejectRes.data.data.delivery;
  assert.equal(rejected.deliveryStatus, DELIVERY_STATUSES.CREATED);
  assert.equal(rejected.assignmentStatus, ASSIGNMENT_STATUSES.REJECTED);
  assert.equal(rejected.reservationStatus, RESERVATION_STATUSES.RELEASED);

  const brownAfterReject = await assertStockInvariant(brownEggs._id);
  assert.equal(brownAfterReject.availableBaseEggs, 480);
  assert.equal(brownAfterReject.reservedBaseEggs, 0);
  const driverAAfterReject = await User.findById(driverA._id).lean();
  assert.equal(driverAAfterReject.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  // Driver B creates another order taking 360 eggs from brownEggs, leaving 120 (< 240)
  const blockerRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: brownEggs._id.toString(),
          requestedQuantity: 15,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(blockerRes.response.status, 201);
  const blockerId = blockerRes.data.data.delivery.id;

  // Attempt reassigning rejected 240-egg delivery to Driver B must FAIL because only 120 available
  const reassignFailRes = await requestJson(
    `/api/deliveries/${delivery.id}/reassign`,
    {
      method: "POST",
      jar: adminJar,
      body: { deliveryPersonnelId: driverB._id.toString() },
    }
  );
  assert.equal(reassignFailRes.response.status, 400);
  assert.equal(reassignFailRes.data.error.code, "INSUFFICIENT_STOCK");
  const driverBCheck = await User.findById(driverB._id).lean();
  assert.equal(driverBCheck.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  // Cancel blocker so 480 available again, then reassign to Driver B succeeds in cycle 2
  const cancelBlocker = await requestJson(`/api/deliveries/${blockerId}/cancel`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "Releasing stock for original order" },
  });
  assert.equal(cancelBlocker.response.status, 200);

  const reassignOk = await requestJson(
    `/api/deliveries/${delivery.id}/reassign`,
    {
      method: "POST",
      jar: adminJar,
      body: { deliveryPersonnelId: driverB._id.toString() },
    }
  );
  assert.equal(reassignOk.response.status, 200);
  const reassigned = reassignOk.data.data.delivery;
  assert.equal(reassigned.assignmentCycle, 2);
  assert.equal(reassigned.deliveryStatus, DELIVERY_STATUSES.ASSIGNED);
  assert.equal(reassigned.assignmentStatus, ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE);
  assert.equal(reassigned.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(reassigned.assignedDeliveryPersonnel.id, driverB._id.toString());

  const brownReReserved = await assertStockInvariant(brownEggs._id);
  assert.equal(brownReReserved.availableBaseEggs, 240);
  assert.equal(brownReReserved.reservedBaseEggs, 240);

  const movements = await InventoryMovement.find({ referenceId: delivery.id })
    .sort({ createdAt: 1 })
    .lean();
  assert.equal(movements.length, 3);
  assert.deepEqual(
    movements.map((m) => m.movementType),
    [
      INVENTORY_MOVEMENT_TYPES.STOCK_RESERVED,
      INVENTORY_MOVEMENT_TYPES.STOCK_RELEASED,
      INVENTORY_MOVEMENT_TYPES.STOCK_RESERVED,
    ]
  );

  // Cleanup reassigned delivery via admin cancel
  const cleanupCancel = await requestJson(
    `/api/deliveries/${delivery.id}/cancel`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Cleanup test cycle 2" },
    }
  );
  assert.equal(cleanupCancel.response.status, 200);
});

test("Assignment expiry keeps GET read-only, releases stock on accept/worker, and prevents duplicate expiry notifications", async () => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: activeShop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: whiteEggs._id.toString(),
          requestedQuantity: 4,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
  });
  assert.equal(createRes.response.status, 201);
  const deliveryId = createRes.data.data.delivery.id;

  // Move deadline to the past
  await Delivery.findByIdAndUpdate(deliveryId, {
    $set: { assignmentExpiresAt: new Date(Date.now() - 60_000) },
  });

  // GET endpoints must stay strictly read-only
  const getRes = await requestJson(`/api/deliveries/${deliveryId}`, {
    jar: driverAJar,
  });
  assert.equal(getRes.response.status, 200);
  assert.equal(
    getRes.data.data.delivery.assignmentStatus,
    ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
  );
  assert.equal(getRes.data.data.delivery.isAssignmentOverdue, true);
  assert.equal(getRes.data.data.delivery.reservationStatus, RESERVATION_STATUSES.RESERVED);

  // Accept after deadline fails with 409 ASSIGNMENT_EXPIRED AND persists expiry cleanup + release
  const acceptExpired = await requestJson(`/api/deliveries/${deliveryId}/accept`, {
    method: "POST",
    jar: driverAJar,
  });
  assert.equal(acceptExpired.response.status, 409);
  assert.equal(acceptExpired.data.error.code, "ASSIGNMENT_EXPIRED");

  const expiredDoc = await Delivery.findById(deliveryId).lean();
  assert.equal(expiredDoc.deliveryStatus, DELIVERY_STATUSES.CREATED);
  assert.equal(expiredDoc.assignmentStatus, ASSIGNMENT_STATUSES.EXPIRED);
  assert.equal(expiredDoc.reservationStatus, RESERVATION_STATUSES.RELEASED);
  assert.ok(expiredDoc.expiredNotifiedAt);

  const stockAfterExpiry = await assertStockInvariant(whiteEggs._id);
  assert.equal(stockAfterExpiry.availableBaseEggs, 1500);
  assert.equal(stockAfterExpiry.reservedBaseEggs, 0);
  const driverAfterExpiry = await User.findById(driverA._id).lean();
  assert.equal(driverAfterExpiry.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  const notifCountBefore = await Notification.countDocuments({
    relatedEntityId: deliveryId,
    type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
  });
  assert.ok(notifCountBefore >= 2); // Driver + at least one admin

  // Running expiry worker & manual endpoint afterwards must do nothing & create zero duplicate notifications
  const sweepResult = await runAssignmentExpirySweep();
  assert.equal(sweepResult.processedCount || 0, 0);
  const batchRes = await requestJson("/api/deliveries/expire-overdue", {
    method: "POST",
    jar: adminJar,
  });
  assert.equal(batchRes.response.status, 200);
  assert.equal(batchRes.data.data.processedCount, 0);
  const notifCountAfter = await Notification.countDocuments({
    relatedEntityId: deliveryId,
    type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
  });
  assert.equal(notifCountAfter, notifCountBefore);
});

test("Concurrent assignment & concurrent stock reservation enforce single active driver and non-negative stock", async () => {
  // 1) Concurrent assignments to same driver A: only 1 succeeds
  const [r1, r2] = await Promise.all([
    requestJson("/api/deliveries", {
      method: "POST",
      jar: adminJar,
      body: {
        shopId: activeShop._id.toString(),
        deliveryPersonnelId: driverA._id.toString(),
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            requestedQuantity: 1,
            requestedUnit: INVENTORY_UNITS.TRAYS,
          },
        ],
      },
    }),
    requestJson("/api/deliveries", {
      method: "POST",
      jar: adminJar,
      body: {
        shopId: activeShop._id.toString(),
        deliveryPersonnelId: driverA._id.toString(),
        items: [
          {
            inventoryItemId: whiteEggs._id.toString(),
            requestedQuantity: 1,
            requestedUnit: INVENTORY_UNITS.TRAYS,
          },
        ],
      },
    }),
  ]);
  const statusesDriverRace = [r1.response.status, r2.response.status].sort();
  assert.deepEqual(statusesDriverRace, [201, 409]);

  // Cancel winning delivery to restore driver A & stock
  const winner = r1.response.status === 201 ? r1 : r2;
  await requestJson(`/api/deliveries/${winner.data.data.delivery.id}/cancel`, {
    method: "POST",
    jar: adminJar,
    body: { reason: "Cleanup concurrent driver test" },
  });

  // 2) Concurrent stock reservations across two different available drivers against tight stock (480 brown eggs)
  // Each requests 15 trays = 360 eggs -> only 1 can succeed cleanly
  const [s1, s2] = await Promise.all([
    requestJson("/api/deliveries", {
      method: "POST",
      jar: adminJar,
      body: {
        shopId: activeShop._id.toString(),
        deliveryPersonnelId: driverA._id.toString(),
        items: [
          {
            inventoryItemId: brownEggs._id.toString(),
            requestedQuantity: 15,
            requestedUnit: INVENTORY_UNITS.TRAYS,
          },
        ],
      },
    }),
    requestJson("/api/deliveries", {
      method: "POST",
      jar: adminJar,
      body: {
        shopId: activeShop._id.toString(),
        deliveryPersonnelId: driverB._id.toString(),
        items: [
          {
            inventoryItemId: brownEggs._id.toString(),
            requestedQuantity: 15,
            requestedUnit: INVENTORY_UNITS.TRAYS,
          },
        ],
      },
    }),
  ]);
  const successCount = [s1, s2].filter((x) => x.response.status === 201).length;
  assert.equal(successCount, 1);
  const loser = s1.response.status === 201 ? s2 : s1;
  assert.ok([400, 409].includes(loser.response.status));

  await assertStockInvariant(brownEggs._id);

  const winnerStock = s1.response.status === 201 ? s1 : s2;
  await requestJson(
    `/api/deliveries/${winnerStock.data.data.delivery.id}/cancel`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Cleanup concurrent stock test" },
    }
  );
  const finalBrown = await assertStockInvariant(brownEggs._id);
  assert.equal(finalBrown.availableBaseEggs, 480);
  assert.equal(finalBrown.reservedBaseEggs, 0);
});
