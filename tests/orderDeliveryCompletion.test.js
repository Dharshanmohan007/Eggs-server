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
  "green_valley_eggs_test_s43_comp"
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
const ProductCategory = (await import("../src/models/ProductCategory.js"))
  .default;
const InventoryItem = (await import("../src/models/InventoryItem.js")).default;
const InventoryMovement = (await import("../src/models/InventoryMovement.js"))
  .default;
const ShopCatalogOverride = (
  await import("../src/models/ShopCatalogOverride.js")
).default;
const Cart = (await import("../src/models/Cart.js")).default;
const Order = (await import("../src/models/Order.js")).default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const PaymentRecord = (await import("../src/models/PaymentRecord.js")).default;
const DeliveryReconciliation = (
  await import("../src/models/DeliveryReconciliation.js")
).default;
const WarehouseReturn = (await import("../src/models/WarehouseReturn.js"))
  .default;
const Counter = (await import("../src/models/Counter.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { closeDelivery } = await import("../src/services/returnClosureService.js");
const { getSalesReport } = await import("../src/services/reportAnalyticsService.js");
const { migratePhase11OrderIndexes } = await import(
  "../src/migrations/phase11OrderIndexes.js"
);
const { migratePhase11Stage4OrderDeliveryIndexes } = await import(
  "../src/migrations/phase11Stage4OrderDeliveryIndexes.js"
);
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
} = await import("../src/constants/delivery.js");
const {
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
} = await import("../src/constants/inventory.js");
const {
  ORDER_FULFILLMENT_OUTCOMES,
  ORDER_MUTATION_SOURCES,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} = await import("../src/constants/order.js");

const PASSWORD = "Stage43CompPass!123";
let seq = 0;
const nextSeq = () => ++seq;
const nextPhone = () => `+9198700${String(nextSeq()).padStart(5, "0")}`;

let server;
let baseUrl;
let adminUser;
let shopA;
let jarAdmin = {};
let jarShopA = {};
let itemWhite;
let itemBrown;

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
  const headers = { Origin: "http://localhost:5173", ...extraHeaders };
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

const loginUser = async (email) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password: PASSWORD },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
  return res.jar;
};

const assertStockInvariant = async (
  itemId,
  { totalBaseEggs, availableBaseEggs, reservedBaseEggs } = {}
) => {
  const item = await InventoryItem.findById(itemId).lean();
  assert.ok(item);
  assert.equal(item.availableBaseEggs + item.reservedBaseEggs, item.totalBaseEggs);
  if (totalBaseEggs !== undefined) assert.equal(item.totalBaseEggs, totalBaseEggs);
  if (availableBaseEggs !== undefined)
    assert.equal(item.availableBaseEggs, availableBaseEggs);
  if (reservedBaseEggs !== undefined)
    assert.equal(item.reservedBaseEggs, reservedBaseEggs);
  return item;
};

const createDriverWithSession = async () => {
  const n = nextSeq();
  const email = `s43.comp.driver.${n}@example.com`;
  const driver = await User.create({
    fullName: `Comp Driver ${n}`,
    email,
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });
  const jar = await loginUser(email);
  return { driver, jar };
};

const createAndReachShopOrderDelivery = async ({ lines }) => {
  const { driver, jar: driverJar } = await createDriverWithSession();
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: jarShopA });
  let latestCart;
  for (const line of lines) {
    const cRes = await requestJson("/api/shopkeeper/cart/items", {
      method: "POST",
      body: line,
      jar: jarShopA,
    });
    assert.equal(cRes.response.status, 200);
    latestCart = cRes.data.data.cart;
  }

  const checkout = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: latestCart.totalPaise,
      priceChecksum: latestCart.priceChecksum,
      notes: "Completion lifecycle order",
      idempotencyKey: `chk-${crypto.randomUUID()}`,
    },
    jar: jarShopA,
  });
  assert.equal(checkout.response.status, 201);
  const order = checkout.data.data.order;

  const approve = await requestJson(`/api/admin/orders/${order.id}/approve`, {
    method: "PATCH",
    body: {},
    jar: jarAdmin,
  });
  assert.equal(approve.response.status, 200);

  const created = await requestJson(
    `/api/admin/orders/${order.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: driver._id.toString() },
      extraHeaders: { "Idempotency-Key": `o2d-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }
  );
  assert.equal(created.response.status, 201);
  const delivery = created.data.data.delivery;

  await requestJson(`/api/deliveries/${delivery.id}/accept`, {
    method: "POST",
    jar: driverJar,
  });
  await requestJson(`/api/deliveries/${delivery.id}/dispatch`, {
    method: "POST",
    body: {},
    extraHeaders: { "Idempotency-Key": `dsp-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  await requestJson(`/api/deliveries/${delivery.id}/start`, {
    method: "POST",
    body: {},
    jar: driverJar,
  });
  const reached = await requestJson(`/api/deliveries/${delivery.id}/reached-shop`, {
    method: "POST",
    body: {},
    jar: driverJar,
  });
  assert.equal(reached.response.status, 200);
  return {
    order,
    delivery: reached.data.data.delivery,
    driver,
    driverJar,
  };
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
    ShopCatalogOverride.init(),
    Cart.init(),
    Order.init(),
    Delivery.init(),
    PaymentRecord.init(),
    DeliveryReconciliation.init(),
    WarehouseReturn.init(),
    Counter.init(),
    AuditLog.init(),
    Notification.init(),
  ]);
  await migratePhase11OrderIndexes({ silent: true });
  await migratePhase11Stage4OrderDeliveryIndexes({ silent: true });

  adminUser = await User.create({
    fullName: "Stage43 Comp Admin",
    email: "s43.comp.admin@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  shopA = await Shop.create({
    shopName: "Comp Alpha Shop",
    ownerName: "Comp Owner",
    phone: nextPhone(),
    address: "300 Market Rd",
    area: "Jayanagar",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560011",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const keeper = await User.create({
    fullName: "Comp Keeper",
    email: "s43.comp.shop@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.SHOPKEEPER,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
    linkedShop: shopA._id,
  });
  await Shop.updateOne({ _id: shopA._id }, { ownerUser: keeper._id });

  const category = await ProductCategory.create({
    name: "Comp Eggs",
    eggTypeKey: "comp_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };
  itemWhite = await InventoryItem.create({
    itemName: "Comp White Grade A",
    normalizedName: "comp white grade a",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "COMP-WH-A",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 15000,
    reservedBaseEggs: 0,
    availableBaseEggs: 15000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  itemBrown = await InventoryItem.create({
    itemName: "Comp Brown XL",
    normalizedName: "comp brown xl",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "COMP-BR-XL",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 15000,
    reservedBaseEggs: 0,
    availableBaseEggs: 15000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 1, inputUnit: INVENTORY_UNITS.BOXES },
    pricePerEggPaise: 850,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  await ShopCatalogOverride.create({
    shop: shopA._id,
    inventoryItem: itemBrown._id,
    isVisible: true,
    contractPricePerEggPaise: 750,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  jarAdmin = await loginUser("s43.comp.admin@example.com");
  jarShopA = await loginUser("s43.comp.shop@example.com");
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

test("15.6 & 15.7 FULL fulfillment completes Order atomically, links delivery payments once without double sales, enforces idempotency, and blocks reopening", async () => {
  // 2 trays white (60 * 600 = 36000) + 1 box brown contract (300 * 750 = 225000) = 261000
  const { order, delivery, driver, driverJar } =
    await createAndReachShopOrderDelivery({
      lines: [
        {
          inventoryItemId: itemWhite._id.toString(),
          unit: INVENTORY_UNITS.TRAYS,
          quantity: 2,
        },
        {
          inventoryItemId: itemBrown._id.toString(),
          unit: INVENTORY_UNITS.BOXES,
          quantity: 1,
        },
      ],
    });

  // Reconciliation: FULL delivery
  const submitRec = await requestJson(
    `/api/deliveries/${delivery.id}/reconciliation`,
    {
      method: "POST",
      body: {
        items: [
          {
            inventoryItemId: itemWhite._id.toString(),
            deliveredEggs: 60,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
          {
            inventoryItemId: itemBrown._id.toString(),
            deliveredEggs: 300,
            undeliveredEggs: 0,
            damagedEggs: 0,
          },
        ],
        driverNotes: "Delivered all 360 eggs cleanly",
      },
      jar: driverJar,
    }
  );
  assert.equal(submitRec.response.status, 201);

  const appRec = await requestJson(
    `/api/deliveries/${delivery.id}/reconciliation/approve`,
    { method: "POST", body: { notes: "Approved" }, jar: jarAdmin }
  );
  assert.equal(appRec.response.status, 200);
  assert.equal(appRec.data.data.delivery.totalAmountDuePaise, 261000);

  // Payment collected & verified on Delivery (not Order)
  const subPay = await requestJson(`/api/deliveries/${delivery.id}/payments`, {
    method: "POST",
    body: {
      paymentMethod: PAYMENT_METHODS.CASH,
      amountPaise: 261000,
      collectorNotes: "Full cash collected",
    },
    jar: driverJar,
  });
  assert.equal(subPay.response.status, 201);
  const paymentId = subPay.data.data.payment.id;

  const verPay = await requestJson(`/api/deliveries/payments/${paymentId}/verify`, {
    method: "POST",
    body: { notes: "Verified in full" },
    jar: jarAdmin,
  });
  assert.equal(verPay.response.status, 200);

  // Transaction rollback test on closeDelivery before actual closure
  await assert.rejects(
    closeDelivery({
      deliveryId: delivery.id,
      payload: { closureNotes: "Rollback close test" },
      idempotencyKey: `rb-${crypto.randomUUID()}`,
      actingUser: adminUser,
      beforeCommitHook: async () => {
        throw new Error("Simulated close rollback");
      },
    }),
    (err) => err.message === "Simulated close rollback"
  );
  const preRollbackOrder = await Order.findById(order.id).lean();
  const preRollbackDel = await Delivery.findById(delivery.id).lean();
  assert.equal(preRollbackOrder.orderStatus, ORDER_STATUSES.DISPATCHED);
  assert.equal(preRollbackOrder.completedAt, null);
  assert.equal(preRollbackOrder.fulfillmentSummary, null);
  assert.equal(preRollbackDel.deliveryStatus, DELIVERY_STATUSES.RECONCILED);

  // Close delivery cleanly
  const closeKey = `close-full-${crypto.randomUUID()}`;
  const closeRes = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    body: { closureNotes: "Closed FULL order delivery" },
    extraHeaders: { "Idempotency-Key": closeKey },
    jar: jarAdmin,
  });
  assert.equal(closeRes.response.status, 200);
  assert.equal(closeRes.data.data.idempotentReplay, false);
  assert.equal(
    closeRes.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.COMPLETED
  );

  // Verify driver availability restored
  const freshDriver = await User.findById(driver._id).lean();
  assert.equal(freshDriver.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  // Verify Order completed & fulfillmentSummary populated accurately without changing totalPaise or reservationStatus
  const completedOrder = await Order.findById(order.id).lean();
  assert.equal(completedOrder.orderStatus, ORDER_STATUSES.COMPLETED);
  assert.equal(
    completedOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.DISPATCHED
  );
  assert.ok(completedOrder.completedAt);
  assert.equal(completedOrder.totalPaise, 261000);
  assert.deepEqual(completedOrder.fulfillmentSummary, {
    outcome: ORDER_FULFILLMENT_OUTCOMES.FULL,
    dispatchedEggs: 360,
    deliveredEggs: 360,
    undeliveredEggs: 0,
    damagedEggs: 0,
    billablePaise: 261000,
  });

  // Admin API serializer reflects completion fields
  const adminOrderRes = await requestJson(`/api/admin/orders/${order.id}`, {
    jar: jarAdmin,
  });
  assert.equal(adminOrderRes.response.status, 200);
  assert.equal(
    adminOrderRes.data.data.order.fulfillmentSummary.outcome,
    ORDER_FULFILLMENT_OUTCOMES.FULL
  );

  // Sales report (Asia/Kolkata TODAY) counts delivery revenue once (261000 paise, not doubled by Order + Delivery)
  const salesReport = await getSalesReport({
    datePreset: "TODAY",
  });
  assert.equal(salesReport.summary.totalBillablePaise, 261000);
  assert.equal(salesReport.summary.totalApprovedDeliveredEggs, 360);

  // Idempotent close replay returns 200 without duplicating audit/notifications
  const auditCount = await AuditLog.countDocuments({
    action: "ORDER_COMPLETED",
    entityId: order.id,
  });
  const notifCount = await Notification.countDocuments({
    type: NOTIFICATION_TYPES.ORDER_COMPLETED,
    relatedEntityId: order.id,
  });
  assert.equal(auditCount, 1);
  assert.ok(notifCount >= 2);

  const replayClose = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    body: { closureNotes: "Closed FULL order delivery" },
    extraHeaders: { "Idempotency-Key": closeKey },
    jar: jarAdmin,
  });
  assert.equal(replayClose.response.status, 200);
  assert.equal(replayClose.data.data.idempotentReplay, true);
  assert.equal(
    await AuditLog.countDocuments({
      action: "ORDER_COMPLETED",
      entityId: order.id,
    }),
    auditCount
  );
  assert.equal(
    await Notification.countDocuments({
      type: NOTIFICATION_TYPES.ORDER_COMPLETED,
      relatedEntityId: order.id,
    }),
    notifCount
  );

  // Non-idempotent repeat close & reopening actions all return 409
  const dupClose = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    body: {},
    jar: jarAdmin,
  });
  assert.equal(dupClose.response.status, 409);

  const reopenCancel = await requestJson(`/api/deliveries/${delivery.id}/cancel`, {
    method: "POST",
    body: { reason: "Try reopen" },
    jar: jarAdmin,
  });
  assert.equal(reopenCancel.response.status, 409);
});

test("15.6 & 15.7 PARTIAL fulfillment handles warehouse returns, single RETURN_IN stock restoration, single damage write-off, credit closure, and post-closure payments", async () => {
  // 1 BOX brown contract = 300 eggs * 750 = 225000 checkout totalPaise
  const { order, delivery, driverJar } = await createAndReachShopOrderDelivery({
    lines: [
      {
        inventoryItemId: itemBrown._id.toString(),
        unit: INVENTORY_UNITS.BOXES,
        quantity: 1,
      },
    ],
  });

  // Deliver 180, Undelivered 90, Damaged 30 => billable = 180 * 750 = 135000 paise
  await requestJson(`/api/deliveries/${delivery.id}/reconciliation`, {
    method: "POST",
    body: {
      items: [
        {
          inventoryItemId: itemBrown._id.toString(),
          deliveredEggs: 180,
          undeliveredEggs: 90,
          damagedEggs: 30,
          undeliveredReason: "Shop capacity full",
          damagedReason: "Transit breakage in upper crate",
        },
      ],
    },
    jar: driverJar,
  });
  const appRec = await requestJson(
    `/api/deliveries/${delivery.id}/reconciliation/approve`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(appRec.response.status, 200);
  assert.equal(appRec.data.data.delivery.totalAmountDuePaise, 135000);

  // Partial payment 50000 verified (85000 remaining credit)
  const pay1 = await requestJson(`/api/deliveries/${delivery.id}/payments`, {
    method: "POST",
    body: {
      paymentMethod: PAYMENT_METHODS.CASH,
      amountPaise: 50000,
      collectorNotes: "Partial payment at shop",
    },
    jar: driverJar,
  });
  assert.equal(pay1.response.status, 201);
  await requestJson(
    `/api/deliveries/payments/${pay1.data.data.payment.id}/verify`,
    { method: "POST", body: {}, jar: jarAdmin }
  );

  // Driver returns 90 undelivered; warehouse accepts 80 sound + rejects 10 dock-damaged
  const brownBeforeInspect = await assertStockInvariant(itemBrown._id);
  await requestJson(`/api/deliveries/${delivery.id}/return`, {
    method: "POST",
    body: {
      items: [
        {
          inventoryItemId: itemBrown._id.toString(),
          driverReturnedEggs: 90,
          driverShortageEggs: 0,
        },
      ],
    },
    jar: driverJar,
  });
  const inspRes = await requestJson(
    `/api/deliveries/${delivery.id}/return/inspect`,
    {
      method: "POST",
      body: {
        items: [
          {
            inventoryItemId: itemBrown._id.toString(),
            warehouseReceivedEggs: 90,
            acceptedSoundEggs: 80,
            rejectedDamagedEggs: 10,
            damageInspectionReason: "Cracked shells detected on dock",
          },
        ],
      },
      jar: jarAdmin,
    }
  );
  assert.equal(inspRes.response.status, 200);

  // Only +80 sound eggs restored via RETURN_IN
  await assertStockInvariant(itemBrown._id, {
    totalBaseEggs: brownBeforeInspect.totalBaseEggs + 80,
    availableBaseEggs: brownBeforeInspect.availableBaseEggs + 80,
    reservedBaseEggs: brownBeforeInspect.reservedBaseEggs,
  });

  // Close with credit closure authorized for remaining 85000
  const closePartial = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    body: {
      authorizeCreditClosure: true,
      creditClosureReason: "Approved 7-day shop credit balance",
      closureNotes: "Partial order delivery closed",
    },
    extraHeaders: { "Idempotency-Key": `close-part-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  assert.equal(closePartial.response.status, 200);

  // Damage write-offs: 1 dock write-off (10 rejected) + 1 shop closure write-off (30 damaged), all 0 stock delta
  const writeOffs = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: delivery.id,
    movementType: INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
  })
    .sort({ affectedBaseEggs: 1 })
    .lean();
  assert.equal(writeOffs.length, 2);
  for (const wo of writeOffs) {
    assert.equal(wo.baseQuantityDelta, 0);
  }
  const reconciledWriteOff = writeOffs.find((w) =>
    w.operationKey.includes(":RECONCILED:")
  );
  const warehouseWriteOff = writeOffs.find((w) =>
    w.operationKey.includes(":WAREHOUSE:")
  );
  assert.equal(reconciledWriteOff.affectedBaseEggs, 30);
  assert.equal(warehouseWriteOff.affectedBaseEggs, 10);

  await assertStockInvariant(itemBrown._id, {
    totalBaseEggs: brownBeforeInspect.totalBaseEggs + 80,
    availableBaseEggs: brownBeforeInspect.availableBaseEggs + 80,
  });

  const partialOrder = await Order.findById(order.id).lean();
  assert.equal(partialOrder.orderStatus, ORDER_STATUSES.COMPLETED);
  assert.equal(
    partialOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.DISPATCHED
  );
  assert.equal(partialOrder.totalPaise, 225000);
  assert.deepEqual(partialOrder.fulfillmentSummary, {
    outcome: ORDER_FULFILLMENT_OUTCOMES.PARTIAL,
    dispatchedEggs: 300,
    deliveredEggs: 180,
    undeliveredEggs: 90,
    damagedEggs: 30,
    billablePaise: 135000,
  });

  // Post-closure credit payment verification settles Delivery without mutating Order fulfillmentSummary
  const pay2 = await requestJson(`/api/deliveries/${delivery.id}/payments`, {
    method: "POST",
    body: {
      paymentMethod: PAYMENT_METHODS.UPI,
      amountPaise: 85000,
      transactionReference: "UTR99887766",
      adminDirectReason: "Settled credit balance at office",
    },
    jar: jarAdmin,
  });
  assert.equal(pay2.response.status, 201);
  const ver2 = await requestJson(
    `/api/deliveries/payments/${pay2.data.data.payment.id}/verify`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(ver2.response.status, 200);
  assert.equal(
    ver2.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PAID
  );
  assert.equal(ver2.data.data.delivery.outstandingPaise, 0);

  const afterPayOrder = await Order.findById(order.id).lean();
  assert.equal(afterPayOrder.orderStatus, ORDER_STATUSES.COMPLETED);
  assert.deepEqual(
    afterPayOrder.fulfillmentSummary,
    partialOrder.fulfillmentSummary
  );
});

test("15.6 FAILED_DELIVERY produces outcome FAILED_DELIVERY with billablePaise 0, restores sound return stock, and keeps Order.totalPaise immutable", async () => {
  // 2 trays white = 60 eggs * 600 = 36000 checkout totalPaise
  const { order, delivery, driverJar } = await createAndReachShopOrderDelivery({
    lines: [
      {
        inventoryItemId: itemWhite._id.toString(),
        unit: INVENTORY_UNITS.TRAYS,
        quantity: 2,
      },
    ],
  });

  await requestJson(`/api/deliveries/${delivery.id}/reconciliation`, {
    method: "POST",
    body: {
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          deliveredEggs: 0,
          undeliveredEggs: 60,
          damagedEggs: 0,
          undeliveredReason: "Shop closed during delivery window",
        },
      ],
    },
    jar: driverJar,
  });
  const appRec = await requestJson(
    `/api/deliveries/${delivery.id}/reconciliation/approve`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(appRec.response.status, 200);
  assert.equal(appRec.data.data.delivery.totalAmountDuePaise, 0);
  assert.equal(
    appRec.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PAID
  );

  const whiteBeforeInspect = await assertStockInvariant(itemWhite._id);
  await requestJson(`/api/deliveries/${delivery.id}/return`, {
    method: "POST",
    body: {
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          driverReturnedEggs: 60,
          driverShortageEggs: 0,
        },
      ],
    },
    jar: driverJar,
  });
  await requestJson(`/api/deliveries/${delivery.id}/return/inspect`, {
    method: "POST",
    body: {
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          warehouseReceivedEggs: 60,
          acceptedSoundEggs: 60,
          rejectedDamagedEggs: 0,
        },
      ],
    },
    jar: jarAdmin,
  });

  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: whiteBeforeInspect.totalBaseEggs + 60,
    availableBaseEggs: whiteBeforeInspect.availableBaseEggs + 60,
  });

  const closeFail = await requestJson(`/api/deliveries/${delivery.id}/close`, {
    method: "POST",
    body: { closureNotes: "Failed delivery returned in full" },
    jar: jarAdmin,
  });
  assert.equal(closeFail.response.status, 200);

  const failedOrder = await Order.findById(order.id).lean();
  assert.equal(failedOrder.orderStatus, ORDER_STATUSES.COMPLETED);
  assert.equal(
    failedOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.DISPATCHED
  );
  assert.equal(failedOrder.totalPaise, 36000);
  assert.deepEqual(failedOrder.fulfillmentSummary, {
    outcome: ORDER_FULFILLMENT_OUTCOMES.FAILED_DELIVERY,
    dispatchedEggs: 60,
    deliveredEggs: 0,
    undeliveredEggs: 60,
    damagedEggs: 0,
    billablePaise: 0,
  });
});

test("15.8 Legacy non-order delivery completion (sourceOrder === null) preserves full closure & return behavior", async () => {
  const { driver: legDriver, jar: legJar } = await createDriverWithSession();
  const whiteBefore = await assertStockInvariant(itemWhite._id);

  const legCreate = await requestJson("/api/deliveries", {
    method: "POST",
    body: {
      shopId: shopA._id.toString(),
      deliveryPersonnelId: legDriver._id.toString(),
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
    extraHeaders: { "Idempotency-Key": `leg-comp-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  assert.equal(legCreate.response.status, 201);
  const legId = legCreate.data.data.delivery.id;

  await requestJson(`/api/deliveries/${legId}/accept`, {
    method: "POST",
    jar: legJar,
  });
  await requestJson(`/api/deliveries/${legId}/dispatch`, {
    method: "POST",
    body: {},
    jar: jarAdmin,
  });
  await requestJson(`/api/deliveries/${legId}/start`, {
    method: "POST",
    body: {},
    jar: legJar,
  });
  await requestJson(`/api/deliveries/${legId}/reached-shop`, {
    method: "POST",
    body: {},
    jar: legJar,
  });
  await requestJson(`/api/deliveries/${legId}/reconciliation`, {
    method: "POST",
    body: {
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          deliveredEggs: 30,
          undeliveredEggs: 0,
          damagedEggs: 0,
        },
      ],
    },
    jar: legJar,
  });
  await requestJson(`/api/deliveries/${legId}/reconciliation/approve`, {
    method: "POST",
    body: {},
    jar: jarAdmin,
  });
  const legPay = await requestJson(`/api/deliveries/${legId}/payments`, {
    method: "POST",
    body: {
      paymentMethod: PAYMENT_METHODS.CASH,
      amountPaise: 30 * 600,
    },
    jar: legJar,
  });
  await requestJson(
    `/api/deliveries/payments/${legPay.data.data.payment.id}/verify`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  const legClose = await requestJson(`/api/deliveries/${legId}/close`, {
    method: "POST",
    body: { closureNotes: "Legacy completion ok" },
    jar: jarAdmin,
  });
  assert.equal(legClose.response.status, 200);
  assert.equal(
    legClose.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.COMPLETED
  );
  assert.equal(legClose.data.data.delivery.sourceOrder, null);

  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: whiteBefore.totalBaseEggs - 30,
    availableBaseEggs: whiteBefore.availableBaseEggs - 30,
    reservedBaseEggs: whiteBefore.reservedBaseEggs,
  });
});
