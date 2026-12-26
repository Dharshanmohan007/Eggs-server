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
const {
  expireOrderById,
  expireOverduePendingOrders,
  isRecoverableExpiryError,
  recordExpiryFailureMetadata,
} = await import("../src/services/orderExpiryService.js");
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
  OVERDUE_PENDING_EXPIRY_STATUS,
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

let fixtureSeq = 100;
const createPendingOrderFixture = async ({
  trays = 1,
  deadlineOffsetMs = -60_000,
  inventoryItemId = eggsItem._id,
  skipStockReserve = false,
  baseEggsOverride = null,
}) => {
  fixtureSeq += 1;
  const now = new Date();
  const baseEggs = baseEggsOverride ?? trays * 30;
  const unitPricePaise = 30 * 500;
  const lineTotalPaise = baseEggs * 500;
  const orderId = new mongoose.Types.ObjectId();

  if (!skipStockReserve) {
    const upd = await InventoryItem.findOneAndUpdate(
      { _id: eggsItem._id, availableBaseEggs: { $gte: baseEggs } },
      { $inc: { availableBaseEggs: -baseEggs, reservedBaseEggs: baseEggs } },
      { returnDocument: "after" }
    );
    assert.ok(upd, "Fixture failed to reserve test stock");
  }

  return Order.create({
    _id: orderId,
    orderReference: `ORD-2026-S3A${String(fixtureSeq).padStart(2, "0")}`,
    shop: shopA._id,
    shopSnapshot: {
      shopName: shopA.shopName,
      ownerName: shopA.ownerName,
      phone: shopA.phone,
      address: shopA.address,
      city: shopA.city,
    },
    shopkeeper: shopkeeperA._id,
    items: [
      {
        inventoryItem: inventoryItemId,
        sku: eggsItem.sku,
        itemName: eggsItem.itemName,
        eggType: eggsItem.eggType,
        grade: eggsItem.grade,
        packagingSnapshot: eggsItem.packagingConfig,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        requestedQuantity: trays,
        baseEggs,
        pricePerEggPaise: 500,
        priceSource: "CATALOG",
        unitPricePaise,
        lineTotalPaise,
      },
    ],
    totalBaseEggs: baseEggs,
    currency: "INR",
    subtotalPaise: lineTotalPaise,
    totalPaise: lineTotalPaise,
    priceChecksum: crypto
      .createHash("sha256")
      .update(`${orderId.toString()}:${lineTotalPaise}`)
      .digest("hex"),
    orderStatus: ORDER_STATUSES.PENDING_REVIEW,
    reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
    statusHistory: [
      {
        status: ORDER_STATUSES.PENDING_REVIEW,
        previousStatus: null,
        changedBy: shopkeeperA._id,
        changedByRole: ROLES.SHOPKEEPER,
        source: "CHECKOUT",
        reason: "Order submitted",
        changedAt: now,
      },
    ],
    reservationMetadata: {
      reservedAt: now,
      operationKeyPrefix: `order:${orderId.toString()}`,
    },
    submittedAt: new Date(now.getTime() + deadlineOffsetMs - 24 * 60 * 60 * 1000),
    reviewDeadline: new Date(now.getTime() + deadlineOffsetMs),
    createdBy: shopkeeperA._id,
    lastUpdatedBy: shopkeeperA._id,
  });
};

test("Part B: Poison-pill failures do not starve newer valid overdue orders, backoff progresses cleanly, metadata failures report explicitly, and transient recovery works", async () => {
  await Order.deleteMany({});
  await InventoryMovement.deleteMany({});
  await InventoryItem.updateOne(
    { _id: eggsItem._id },
    { $set: { totalBaseEggs: 1500, availableBaseEggs: 1500, reservedBaseEggs: 0 } }
  );

  // Oldest 2 overdue orders will fail:
  // #1 missing InventoryItem -> INVENTORY_ITEM_NOT_FOUND
  // #2 baseEggs exceeds reservedBaseEggs -> RESERVATION_INVARIANT_MISMATCH
  const poisonMissingItem = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -120 * 60 * 1000,
    inventoryItemId: new mongoose.Types.ObjectId(),
    skipStockReserve: true,
  });
  const poisonInvariant = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -100 * 60 * 1000,
    skipStockReserve: true,
    baseEggsOverride: 1400, // exceeds eggsItem reservedBaseEggs
  });

  // 3 newer valid overdue orders behind the poison pills
  const valid1 = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -80 * 60 * 1000,
  });
  const valid2 = await createPendingOrderFixture({
    trays: 2,
    deadlineOffsetMs: -60 * 60 * 1000,
  });
  const valid3 = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -40 * 60 * 1000,
  });

  const sweepTime = new Date();
  // Bounded sweep (limit 2): must NOT starve on the 2 oldest failures, and expires valid1 & valid2 oldest-first
  const sweep1 = await expireOverduePendingOrders({
    limit: 2,
    maxScan: 5,
    now: sweepTime,
  });
  assert.equal(sweep1.scannedCount, 4);
  assert.equal(sweep1.processedCount, 2);
  assert.equal(sweep1.failedCount, 2);
  assert.equal(sweep1.metadataFailureCount, 0);
  assert.equal(sweep1.scanCapReached, false);
  assert.deepEqual(sweep1.expiredOrderIds, [
    valid1._id.toString(),
    valid2._id.toString(),
  ]);

  // Failing records stay PENDING_REVIEW / RESERVED with backoff metadata populated
  const reloadPoison1 = await Order.findById(poisonMissingItem._id).lean();
  assert.equal(reloadPoison1.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(
    reloadPoison1.reservationStatus,
    ORDER_RESERVATION_STATUSES.RESERVED
  );
  assert.equal(reloadPoison1.expiryMetadata.attemptCount, 1);
  assert.equal(
    reloadPoison1.expiryMetadata.lastErrorCode,
    "INVENTORY_ITEM_NOT_FOUND"
  );
  assert.ok(reloadPoison1.expiryMetadata.lastFailureAt);
  assert.ok(
    new Date(reloadPoison1.expiryMetadata.nextRetryAt).getTime() >
      sweepTime.getTime()
  );

  // Stock reflects only valid1 (30) + valid2 (60) released; valid3 (30) still reserved
  let inv = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(inv.availableBaseEggs, 1470);
  assert.equal(inv.reservedBaseEggs, 30);
  assert.equal(inv.availableBaseEggs + inv.reservedBaseEggs, inv.totalBaseEggs);

  // Second sweep skips backed-off poison records cleanly and processes valid3
  const sweep2 = await expireOverduePendingOrders({ limit: 2, now: sweepTime });
  assert.equal(sweep2.scannedCount, 1);
  assert.equal(sweep2.processedCount, 1);
  assert.equal(sweep2.failedCount, 0);
  assert.deepEqual(sweep2.expiredOrderIds, [valid3._id.toString()]);

  inv = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(inv.availableBaseEggs, 1500);
  assert.equal(inv.reservedBaseEggs, 0);

  // Concurrency guard: recordExpiryFailureMetadata NEVER overwrites a committed EXPIRED order
  const guardResult = await recordExpiryFailureMetadata({
    orderId: valid3._id,
    error: new Error("Late stale failure"),
  });
  assert.equal(guardResult.recorded, false);
  assert.equal(guardResult.reason, "NO_LONGER_PENDING");
  const valid3After = await Order.findById(valid3._id).lean();
  assert.equal(valid3After.orderStatus, ORDER_STATUSES.EXPIRED);
  assert.equal(valid3After.expiryMetadata.lastErrorCode, null);

  // Hard maxScan cap test: 3 eligible failing records with maxScan=2 stops cleanly at 2
  const validBehindCap = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -20 * 60 * 1000,
  });
  const capOrder = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -110 * 60 * 1000,
    inventoryItemId: new mongoose.Types.ObjectId(),
    skipStockReserve: true,
  });
  await Order.updateOne(
    { _id: { $in: [poisonMissingItem._id, poisonInvariant._id] } },
    { $set: { "expiryMetadata.nextRetryAt": null } }
  );

  const boundedCapSweep = await expireOverduePendingOrders({
    limit: 2,
    maxScan: 2,
  });
  assert.equal(boundedCapSweep.scannedCount, 2);
  assert.equal(boundedCapSweep.processedCount, 0);
  assert.equal(boundedCapSweep.failedCount, 2);
  assert.equal(boundedCapSweep.scanCapReached, true);

  // Transient failure + metadata write failure explicit reporting, followed by successful recovery
  let failOnce = true;
  const metaFailSweep = await expireOverduePendingOrders({
    limit: 5,
    maxScan: 10,
    expireOrderFn: async (opts) => {
      if (opts.orderId.toString() === validBehindCap._id.toString() && failOnce) {
        failOnce = false;
        const err = new Error("Simulated transient lock error with $literal");
        err.code = "CONCURRENT_STOCK_MODIFICATION";
        throw err;
      }
      return expireOrderById(opts);
    },
    recordFailureFn: async (opts) =>
      recordExpiryFailureMetadata({
        ...opts,
        overrideUpdateFn:
          opts.orderId.toString() === validBehindCap._id.toString()
            ? () => {
                throw new Error("Meta write error");
              }
            : null,
      }),
  });
  assert.ok(metaFailSweep.metadataFailureCount >= 1);
  const failedMetaEntry = metaFailSweep.failedOrders.find(
    (f) => f.orderId === validBehindCap._id.toString()
  );
  assert.ok(failedMetaEntry);
  assert.equal(failedMetaEntry.metadataPersisted, false);

  // Retry succeeds cleanly once transient fault is gone (and releases stock ONCE)
  const retrySweep = await expireOverduePendingOrders({ limit: 5, maxScan: 10 });
  assert.ok(retrySweep.expiredOrderIds.includes(validBehindCap._id.toString()));
  const recoveredDoc = await Order.findById(validBehindCap._id).lean();
  assert.equal(recoveredDoc.orderStatus, ORDER_STATUSES.EXPIRED);
  assert.equal(
    recoveredDoc.reservationStatus,
    ORDER_RESERVATION_STATUSES.RELEASED
  );

  // Detail GET: recoverable failure falls back safely with redacted shopkeeper fields vs admin diagnostics
  const shopDetail = await requestJson(
    `/api/shopkeeper/orders/${poisonMissingItem._id.toString()}`,
    { jar: jarA }
  );
  assert.equal(shopDetail.response.status, 200);
  const shopOrd = shopDetail.data.data.order;
  assert.equal(shopOrd.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(shopOrd.effectiveStatus, OVERDUE_PENDING_EXPIRY_STATUS);
  assert.equal(shopOrd.isOverduePending, true);
  assert.equal(shopOrd.isActionablePending, false);
  assert.equal(shopOrd.canCancel, false);
  assert.equal("expiryMetadata" in shopOrd, false);
  assert.equal("adminNotes" in shopOrd, false);

  const adminDetail = await requestJson(
    `/api/admin/orders/${poisonMissingItem._id.toString()}`,
    { jar: jarAdmin }
  );
  assert.equal(adminDetail.response.status, 200);
  const admOrd = adminDetail.data.data.order;
  assert.equal(admOrd.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(admOrd.effectiveStatus, OVERDUE_PENDING_EXPIRY_STATUS);
  assert.equal(admOrd.isOverduePending, true);
  assert.equal(admOrd.isActionablePending, false);
  assert.ok(admOrd.expiryMetadata.attemptCount >= 1);
  assert.equal(admOrd.expiryMetadata.lastErrorCode, "INVENTORY_ITEM_NOT_FOUND");

  // All overdue mutations remain strictly blocked (cannot cancel/approve/reject poison or expired orders)
  const lateCancelRes = await requestJson(
    `/api/shopkeeper/orders/${poisonMissingItem._id.toString()}/cancel`,
    { method: "POST", body: { reason: "Late cancel" }, jar: jarA }
  );
  assert.ok(lateCancelRes.response.status >= 400);
  const lateApproveRes = await requestJson(
    `/api/admin/orders/${poisonMissingItem._id.toString()}/approve`,
    { method: "PATCH", body: {}, jar: jarAdmin }
  );
  assert.ok(lateApproveRes.response.status >= 400);
  const lateRejectRes = await requestJson(
    `/api/admin/orders/${capOrder._id.toString()}/reject`,
    { method: "PATCH", body: { rejectionReason: "Too late" }, jar: jarAdmin }
  );
  assert.ok(lateRejectRes.response.status >= 400);

  // Infrastructure DB errors are classified non-recoverable (never hidden on GET)
  const dbErr = new Error("Topology closed");
  dbErr.name = "MongoNetworkError";
  assert.equal(isRecoverableExpiryError(dbErr), false);
});

test("Part C: Listings with >sweep-limit overdue backlog present consistent OVERDUE_PENDING_EXPIRY semantics, filters, pagination & total counts", async () => {
  await Order.deleteMany({});
  await InventoryMovement.deleteMany({});
  await InventoryItem.updateOne(
    { _id: eggsItem._id },
    { $set: { totalBaseEggs: 1500, availableBaseEggs: 1500, reservedBaseEggs: 0 } }
  );

  // Create 18 overdue orders (exceeds shopkeeper lazy limit of 15) + 2 fresh actionable pending orders
  const overdueOrders = [];
  for (let i = 0; i < 18; i++) {
    overdueOrders.push(
      await createPendingOrderFixture({
        trays: 1,
        deadlineOffsetMs: -(20 - i) * 60_000, // #0 oldest .. #17 newest overdue
      })
    );
  }
  const fresh1 = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: 12 * 60 * 60 * 1000,
  });
  const fresh2 = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: 18 * 60 * 60 * 1000,
  });

  // 1. Shopkeeper unfiltered list expires oldest 15; remaining 3 newest overdue MUST show effectiveStatus=OVERDUE_PENDING_EXPIRY, canCancel=false
  const listAll = await requestJson("/api/shopkeeper/orders?page=1&limit=10", {
    jar: jarA,
  });
  assert.equal(listAll.response.status, 200);
  assert.equal(listAll.data.meta.pagination.totalItems, 20);
  assert.equal(listAll.data.data.length, 10);

  const freshItemsOnPage1 = listAll.data.data.filter(
    (o) => o.id === fresh1._id.toString() || o.id === fresh2._id.toString()
  );
  assert.equal(freshItemsOnPage1.length, 2);
  for (const fo of freshItemsOnPage1) {
    assert.equal(fo.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
    assert.equal(fo.effectiveStatus, ORDER_STATUSES.PENDING_REVIEW);
    assert.equal(fo.isOverduePending, false);
    assert.equal(fo.isActionablePending, true);
    assert.equal(fo.canCancel, true);
  }

  const unSweptOverdueRows = listAll.data.data.filter((o) => o.isOverduePending);
  assert.equal(unSweptOverdueRows.length, 3);
  for (const uo of unSweptOverdueRows) {
    assert.equal(uo.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
    assert.equal(uo.effectiveStatus, OVERDUE_PENDING_EXPIRY_STATUS);
    assert.equal(uo.isActionablePending, false);
    assert.equal(uo.canCancel, false);
  }

  // 2. status=PENDING_REVIEW strictly returns ONLY the 2 non-overdue actionable orders & accurate pagination
  const shopActionable = await requestJson(
    "/api/shopkeeper/orders?status=PENDING_REVIEW",
    { jar: jarA }
  );
  assert.equal(shopActionable.response.status, 200);
  assert.equal(shopActionable.data.meta.pagination.totalItems, 2);
  assert.equal(shopActionable.data.data.length, 2);
  assert.ok(
    shopActionable.data.data.every(
      (o) => o.effectiveStatus === ORDER_STATUSES.PENDING_REVIEW && o.canCancel
    )
  );

  // 3. status=OVERDUE_PENDING_EXPIRY on Admin returns remaining 3 un-swept overdue (before admin sweep hits them? Note admin list also runs 25 sweep!)
  // Wait: calling admin list will sweep those remaining 3 to EXPIRED! Verify after admin list runs, all 18 are EXPIRED & actionable=2
  const adminPending = await requestJson(
    "/api/admin/orders?status=PENDING_REVIEW",
    { jar: jarAdmin }
  );
  assert.equal(adminPending.response.status, 200);
  assert.equal(adminPending.data.meta.pagination.totalItems, 2);
  assert.equal(adminPending.data.data.length, 2);
  assert.ok(
    adminPending.data.data.every(
      (o) =>
        o.effectiveStatus === ORDER_STATUSES.PENDING_REVIEW &&
        o.isActionablePending === true &&
        o.isOverduePending === false
    )
  );

  // Verify OVERDUE_PENDING_EXPIRY filter works explicitly on a freshly created poison-pill overdue order (never falsified as EXPIRED)
  const poisonForFilter = await createPendingOrderFixture({
    trays: 1,
    deadlineOffsetMs: -5 * 60_000,
    inventoryItemId: new mongoose.Types.ObjectId(),
    skipStockReserve: true,
  });

  const shopOverdueOnly = await requestJson(
    `/api/shopkeeper/orders?status=${OVERDUE_PENDING_EXPIRY_STATUS}`,
    { jar: jarA }
  );
  assert.equal(shopOverdueOnly.response.status, 200);
  assert.equal(shopOverdueOnly.data.meta.pagination.totalItems, 1);
  assert.equal(shopOverdueOnly.data.data[0].id, poisonForFilter._id.toString());
  assert.equal(shopOverdueOnly.data.data[0].orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(
    shopOverdueOnly.data.data[0].effectiveStatus,
    OVERDUE_PENDING_EXPIRY_STATUS
  );
  assert.equal(shopOverdueOnly.data.data[0].canCancel, false);

  const adminOverdueOnly = await requestJson(
    `/api/admin/orders?status=${OVERDUE_PENDING_EXPIRY_STATUS}`,
    { jar: jarAdmin }
  );
  assert.equal(adminOverdueOnly.response.status, 200);
  assert.equal(adminOverdueOnly.data.meta.pagination.totalItems, 1);
  assert.equal(adminOverdueOnly.data.data[0].id, poisonForFilter._id.toString());
  assert.equal(
    adminOverdueOnly.data.data[0].effectiveStatus,
    OVERDUE_PENDING_EXPIRY_STATUS
  );

  // status=EXPIRED excludes poisonForFilter (ONLY includes the 18 committed EXPIRED records!)
  const adminExpired = await requestJson("/api/admin/orders?status=EXPIRED", {
    jar: jarAdmin,
  });
  assert.equal(adminExpired.response.status, 200);
  assert.equal(adminExpired.data.meta.pagination.totalItems, 18);
  assert.ok(
    !adminExpired.data.data.some((o) => o.id === poisonForFilter._id.toString())
  );

  // Verify stock invariant holds across all 18 expired + 2 fresh pending orders
  const invAfterAll = await InventoryItem.findById(eggsItem._id).lean();
  assert.equal(invAfterAll.availableBaseEggs, 1440);
  assert.equal(invAfterAll.reservedBaseEggs, 60);
  assert.equal(
    invAfterAll.availableBaseEggs + invAfterAll.reservedBaseEggs,
    invAfterAll.totalBaseEggs
  );
});
