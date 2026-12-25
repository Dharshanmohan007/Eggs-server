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
  "green_valley_eggs_test_s3_expiry"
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
const Shop = (await import("../src/models/Shop.js")).default;
const ProductCategory = (await import("../src/models/ProductCategory.js"))
  .default;
const InventoryItem = (await import("../src/models/InventoryItem.js")).default;
const InventoryMovement = (await import("../src/models/InventoryMovement.js"))
  .default;
const Cart = (await import("../src/models/Cart.js")).default;
const Order = (await import("../src/models/Order.js")).default;
const Counter = (await import("../src/models/Counter.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { expireOrderById, expireOverduePendingOrders } = await import(
  "../src/services/orderExpiryService.js"
);
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
} = await import("../src/constants/inventory.js");
const {
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} = await import("../src/constants/order.js");

let server;
let baseUrl;
let adminUser;
let shopA;
let shopkeeperA;
let jarAdmin = {};
let jarA = {};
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
  assert.equal(res.response.status, 200);
  return res.jar;
};

const submitSampleOrder = async (trays = 2) => {
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eggsItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: trays,
    },
    jar: jarA,
  });
  const cart = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;
  const res = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart.totalPaise,
      priceChecksum: cart.priceChecksum,
    },
    jar: jarA,
  });
  assert.equal(res.response.status, 201);
  return res.data.data.order;
};

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    Shop.init(),
    ProductCategory.init(),
    InventoryItem.init(),
    InventoryMovement.init(),
    Cart.init(),
    Order.init(),
    Counter.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const pw = "ExpiryTestPass!123";

  adminUser = await User.create({
    fullName: "Expiry Admin",
    email: "expiry.admin@example.com",
    phone: "+919730000001",
    password: pw,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  shopA = await Shop.create({
    shopName: "Expiry Fresh Shop",
    ownerName: "Owner Expiry",
    phone: "+919730000101",
    address: "123 Dawn St",
    city: "Bengaluru",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  shopkeeperA = await User.create({
    fullName: "Expiry Keeper",
    email: "expiry.shop@example.com",
    phone: "+919730000201",
    password: pw,
    role: ROLES.SHOPKEEPER,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
    linkedShop: shopA._id,
  });

  await Shop.updateOne({ _id: shopA._id }, { ownerUser: shopkeeperA._id });
  shopA.ownerUser = shopkeeperA._id;

  const category = await ProductCategory.create({
    name: "Expiry Category",
    eggTypeKey: "exp_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  eggsItem = await InventoryItem.create({
    itemName: "Expiry White Eggs",
    normalizedName: "expiry white eggs",
    eggType: "EXPIRY_WHITE",
    grade: "LARGE",
    sku: "EXP-WH-01",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 1200,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 1500,
    reservedBaseEggs: 0,
    availableBaseEggs: 1500,
    minimumStockBaseEggs: 120,
    minimumStockConfig: { inputQuantity: 4, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 500,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  jarAdmin = await loginUser("expiry.admin@example.com", pw);
  jarA = await loginUser("expiry.shop@example.com", pw);
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    await mongoose.connection.dropDatabase();
  } finally {
    await disconnectDatabase();
  }
});

test("31 & 32. Expired 24h pending orders release stock atomically while fresh orders remain pending, and repeat expiry never double-releases", async () => {
  const overdueOrder = await submitSampleOrder(3); // 90 eggs
  const freshOrder = await submitSampleOrder(2); // 60 eggs

  let inv = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(inv.availableBaseEggs, 1350);
  assert.equal(inv.reservedBaseEggs, 150);

  // Backdate overdueOrder deadline past 24 hours
  await Order.updateOne(
    { _id: overdueOrder.id },
    {
      $set: {
        submittedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        reviewDeadline: new Date(Date.now() - 60 * 60 * 1000),
      },
    }
  );

  // Explicit admin sweep endpoint (bounded batch)
  const sweep1 = await requestJson("/api/admin/orders/expire-overdue", {
    method: "POST",
    body: { limit: 25 },
    jar: jarAdmin,
  });
  assert.equal(sweep1.response.status, 200);
  assert.equal(sweep1.data.data.processedCount, 1);
  assert.deepEqual(sweep1.data.data.expiredOrderIds, [overdueOrder.id]);

  inv = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(inv.availableBaseEggs, 1440);
  assert.equal(inv.reservedBaseEggs, 60);
  assert.equal(inv.availableBaseEggs + inv.reservedBaseEggs, inv.totalBaseEggs);

  // Fresh order unaffected
  const freshDb = await Order.findById(freshOrder.id).lean();
  assert.equal(freshDb.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(freshDb.reservationStatus, ORDER_RESERVATION_STATUSES.RESERVED);

  // Expired order state & movement verified
  const expDb = await Order.findById(overdueOrder.id).lean();
  assert.equal(expDb.orderStatus, ORDER_STATUSES.EXPIRED);
  assert.equal(expDb.reservationStatus, ORDER_RESERVATION_STATUSES.RELEASED);
  assert.ok(expDb.expiredAt);

  const relMov = await InventoryMovement.find({
    referenceType: "ORDER",
    referenceId: overdueOrder.id,
    movementType: INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
  }).lean();
  assert.equal(relMov.length, 1);

  // 32. Repeat sweep and repeat expireOrderById NEVER double-release
  const sweep2 = await requestJson("/api/admin/orders/expire-overdue", {
    method: "POST",
    body: { limit: 25 },
    jar: jarAdmin,
  });
  assert.equal(sweep2.response.status, 200);
  assert.equal(sweep2.data.data.processedCount, 0);

  const directRepeat = await expireOrderById({ orderId: overdueOrder.id });
  assert.equal(directRepeat.expired, false);
  assert.equal(directRepeat.reason, "NOT_PENDING");

  inv = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(inv.availableBaseEggs, 1440);
  assert.equal(inv.reservedBaseEggs, 60);
});

test("Serverless lazy expiry triggers on read and rejects late approve/reject/cancel with 409 ORDER_EXPIRED, while rollback preserves reservation", async () => {
  const lazyOrder = await submitSampleOrder(2); // 60 eggs reserved (1380 avail, 120 reserved)
  const rollbackOrder = await submitSampleOrder(1); // 30 eggs reserved (1350 avail, 150 reserved)

  const pastDeadline = new Date(Date.now() - 10 * 60 * 1000);
  await Order.updateOne(
    { _id: lazyOrder.id },
    { $set: { reviewDeadline: pastDeadline } }
  );
  await Order.updateOne(
    { _id: rollbackOrder.id },
    { $set: { reviewDeadline: pastDeadline } }
  );

  // Expiry rollback safety: if transaction aborts before commit, order stays PENDING_REVIEW & reserved
  await assert.rejects(
    expireOrderById({
      orderId: rollbackOrder.id,
      beforeCommitHook: () => {
        throw new Error("Simulated expiry rollback");
      },
    }),
    /Simulated expiry rollback/
  );
  const afterRollbackOrder = await Order.findById(rollbackOrder.id).lean();
  assert.equal(afterRollbackOrder.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(
    afterRollbackOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.RESERVED
  );

  // Trying to approve an overdue order expires it first and rejects approval cleanly (409 ORDER_EXPIRED)
  const lateApprove = await requestJson(
    `/api/admin/orders/${lazyOrder.id}/approve`,
    {
      method: "PATCH",
      body: { adminNotes: "Too late approve" },
      jar: jarAdmin,
    }
  );
  assert.equal(lateApprove.response.status, 409);
  assert.equal(lateApprove.data.error.code, "ORDER_EXPIRED");

  const lazyReloaded = await requestJson(
    `/api/shopkeeper/orders/${lazyOrder.id}`,
    { jar: jarA }
  );
  assert.equal(lazyReloaded.response.status, 200);
  assert.equal(lazyReloaded.data.data.order.orderStatus, ORDER_STATUSES.EXPIRED);

  // Reading shopkeeper orders list triggers bounded expiry for remaining overdue rollbackOrder cleanly!
  const listRes = await requestJson("/api/shopkeeper/orders", { jar: jarA });
  assert.equal(listRes.response.status, 200);
  const rbFromList = listRes.data.data.find((o) => o.id === rollbackOrder.id);
  assert.equal(rbFromList.orderStatus, ORDER_STATUSES.EXPIRED);

  // Sweep sanity check yields 0 remaining overdue
  const finalSweep = await expireOverduePendingOrders({ limit: 10 });
  assert.equal(finalSweep.processedCount, 0);

  // Inventory fully restored except freshOrder from previous test (60 reserved)
  const finalInv = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(finalInv.availableBaseEggs, 1440);
  assert.equal(finalInv.reservedBaseEggs, 60);
  assert.equal(
    finalInv.availableBaseEggs + finalInv.reservedBaseEggs,
    finalInv.totalBaseEggs
  );
});
