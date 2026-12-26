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
  "green_valley_eggs_test_s43_disp"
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
const Counter = (await import("../src/models/Counter.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { dispatchDelivery } = await import("../src/services/deliveryService.js");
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
  DELIVERY_STATUSES,
  RESERVATION_STATUSES,
} = await import("../src/constants/delivery.js");
const {
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
} = await import("../src/constants/inventory.js");
const {
  ORDER_MUTATION_SOURCES,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} = await import("../src/constants/order.js");

const PASSWORD = "Stage43DispPass!123";
let seq = 0;
const nextSeq = () => ++seq;
const nextPhone = () => `+9198600${String(nextSeq()).padStart(5, "0")}`;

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
  const email = `s43.disp.driver.${n}@example.com`;
  const driver = await User.create({
    fullName: `Disp Driver ${n}`,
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

const createApprovedAcceptedOrderDelivery = async ({
  driverId = null,
  driverJar = null,
  accept = true,
} = {}) => {
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: jarShopA });
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarShopA,
  });
  const c2 = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemBrown._id.toString(),
      unit: INVENTORY_UNITS.BOXES,
      quantity: 1,
    },
    jar: jarShopA,
  });
  assert.equal(c2.response.status, 200);
  const cart = c2.data.data.cart;

  const checkout = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart.totalPaise,
      priceChecksum: cart.priceChecksum,
      notes: "Dispatch test order",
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
      body: driverId ? { deliveryPersonnelId: driverId.toString() } : {},
      extraHeaders: { "Idempotency-Key": `o2d-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }
  );
  assert.equal(created.response.status, 201);
  const delivery = created.data.data.delivery;

  if (driverId && driverJar && accept) {
    const acc = await requestJson(`/api/deliveries/${delivery.id}/accept`, {
      method: "POST",
      jar: driverJar,
    });
    assert.equal(acc.response.status, 200);
    return {
      order: created.data.data.order,
      delivery: acc.data.data.delivery,
    };
  }
  return { order: created.data.data.order, delivery };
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
    Counter.init(),
    AuditLog.init(),
    Notification.init(),
  ]);
  await migratePhase11OrderIndexes({ silent: true });
  await migratePhase11Stage4OrderDeliveryIndexes({ silent: true });

  adminUser = await User.create({
    fullName: "Stage43 Disp Admin",
    email: "s43.disp.admin@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  shopA = await Shop.create({
    shopName: "Disp Alpha Shop",
    ownerName: "Disp Owner",
    phone: nextPhone(),
    address: "200 Dispatch Ave",
    area: "HSR",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560102",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const keeper = await User.create({
    fullName: "Disp Keeper",
    email: "s43.disp.shop@example.com",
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
    name: "Disp Eggs",
    eggTypeKey: "disp_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };
  itemWhite = await InventoryItem.create({
    itemName: "Disp White Grade A",
    normalizedName: "disp white grade a",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "DISP-WH-A",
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
    itemName: "Disp Brown XL",
    normalizedName: "disp brown xl",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "DISP-BR-XL",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.BOXES],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.BOXES,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 15000,
    reservedBaseEggs: 0,
    availableBaseEggs: 15000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 1, inputUnit: INVENTORY_UNITS.BOXES },
    pricePerEggPaise: 800,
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

  jarAdmin = await loginUser("s43.disp.admin@example.com");
  jarShopA = await loginUser("s43.disp.shop@example.com");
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

test("15.5 Order-originated dispatch deducts physical stock once, syncs Order to DISPATCHED, supports idempotent replay, and rolls back cleanly", async () => {
  const { driver, jar: driverJar } = await createDriverWithSession();
  // Unaccepted assignment cannot dispatch
  const { delivery: pendingDel } = await createApprovedAcceptedOrderDelivery({
    driverId: driver._id,
    driverJar,
    accept: false,
  });
  const preAcceptDisp = await requestJson(
    `/api/deliveries/${pendingDel.id}/dispatch`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(preAcceptDisp.response.status, 409);

  // Accept now
  await requestJson(`/api/deliveries/${pendingDel.id}/accept`, {
    method: "POST",
    jar: driverJar,
  });

  const whiteBefore = await assertStockInvariant(itemWhite._id);
  const brownBefore = await assertStockInvariant(itemBrown._id);

  // Rollback failure injection leaves Delivery, Order, and Stock untouched
  await assert.rejects(
    dispatchDelivery({
      deliveryId: pendingDel.id,
      actingUser: adminUser,
      idempotencyKey: `fail-${crypto.randomUUID()}`,
      beforeCommitHook: async () => {
        throw new Error("Simulated dispatch rollback");
      },
    }),
    (err) => err.message === "Simulated dispatch rollback"
  );
  const preRollbackOrder = await Order.findById(pendingDel.sourceOrder).lean();
  const preRollbackDel = await Delivery.findById(pendingDel.id).lean();
  assert.equal(preRollbackOrder.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    preRollbackOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
  );
  assert.equal(preRollbackOrder.dispatchedAt, null);
  assert.equal(preRollbackDel.deliveryStatus, DELIVERY_STATUSES.ACCEPTED);
  assert.equal(preRollbackDel.reservationStatus, RESERVATION_STATUSES.RESERVED);
  await assertStockInvariant(itemWhite._id, whiteBefore);
  await assertStockInvariant(itemBrown._id, brownBefore);

  // Successful dispatch
  const dispKey = `disp-key-${crypto.randomUUID()}`;
  const dispRes = await requestJson(`/api/deliveries/${pendingDel.id}/dispatch`, {
    method: "POST",
    body: { dispatchNotes: "Loaded tray stack A" },
    extraHeaders: { "Idempotency-Key": dispKey },
    jar: jarAdmin,
  });
  assert.equal(dispRes.response.status, 200);
  assert.equal(dispRes.data.data.idempotentReplay, false);
  const dispatchedDel = dispRes.data.data.delivery;

  assert.equal(dispatchedDel.deliveryStatus, DELIVERY_STATUSES.DISPATCHED);
  assert.equal(dispatchedDel.reservationStatus, RESERVATION_STATUSES.DISPATCHED);
  assert.equal(dispatchedDel.totalDispatchedBaseEggs, 360);

  // Verify Order synchronized atomically
  const orderDoc = await Order.findById(pendingDel.sourceOrder).lean();
  assert.equal(orderDoc.orderStatus, ORDER_STATUSES.DISPATCHED);
  assert.equal(
    orderDoc.reservationStatus,
    ORDER_RESERVATION_STATUSES.DISPATCHED
  );
  assert.ok(orderDoc.dispatchedAt);
  const lastHistory = orderDoc.statusHistory[orderDoc.statusHistory.length - 1];
  assert.equal(lastHistory.status, ORDER_STATUSES.DISPATCHED);
  assert.equal(lastHistory.source, ORDER_MUTATION_SOURCES.DELIVERY_DISPATCHED);

  // Physical stock deducted ONCE (60 white, 300 brown) from totalBaseEggs and reservedBaseEggs
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: whiteBefore.totalBaseEggs - 60,
    availableBaseEggs: whiteBefore.availableBaseEggs,
    reservedBaseEggs: whiteBefore.reservedBaseEggs - 60,
  });
  await assertStockInvariant(itemBrown._id, {
    totalBaseEggs: brownBefore.totalBaseEggs - 300,
    availableBaseEggs: brownBefore.availableBaseEggs,
    reservedBaseEggs: brownBefore.reservedBaseEggs - 300,
  });

  // InventoryMovements preserve dispatch cycle key + propagate orderReference
  const dispMovements = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: pendingDel.id,
    movementType: INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED,
  }).lean();
  assert.equal(dispMovements.length, 2);
  for (const m of dispMovements) {
    assert.equal(m.orderReference, orderDoc.orderReference);
    assert.ok(
      m.operationKey.startsWith(
        `${pendingDel.id}:cycle-${dispatchedDel.assignmentCycle}:STOCK_DISPATCHED:`
      )
    );
  }

  // Notifications & Audit recorded once
  const orderDispAuditCount = await AuditLog.countDocuments({
    action: "ORDER_DISPATCHED",
    entityId: orderDoc._id,
  });
  assert.equal(orderDispAuditCount, 1);
  const orderDispNotifCount = await Notification.countDocuments({
    type: NOTIFICATION_TYPES.ORDER_DISPATCHED,
    relatedEntityId: orderDoc._id,
  });
  assert.ok(orderDispNotifCount >= 2);

  // Idempotent replay with same key returns 200 without double deduction or duplicate logs
  const replayDisp = await requestJson(
    `/api/deliveries/${pendingDel.id}/dispatch`,
    {
      method: "POST",
      body: { dispatchNotes: "Loaded tray stack A" },
      extraHeaders: { "Idempotency-Key": dispKey },
      jar: jarAdmin,
    }
  );
  assert.equal(replayDisp.response.status, 200);
  assert.equal(replayDisp.data.data.idempotentReplay, true);
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: whiteBefore.totalBaseEggs - 60,
    reservedBaseEggs: whiteBefore.reservedBaseEggs - 60,
  });
  assert.equal(
    await AuditLog.countDocuments({
      action: "ORDER_DISPATCHED",
      entityId: orderDoc._id,
    }),
    orderDispAuditCount
  );
  assert.equal(
    await Notification.countDocuments({
      type: NOTIFICATION_TYPES.ORDER_DISPATCHED,
      relatedEntityId: orderDoc._id,
    }),
    orderDispNotifCount
  );

  // Non-idempotent second dispatch fails with 409 ALREADY_DISPATCHED
  const duplicateDisp = await requestJson(
    `/api/deliveries/${pendingDel.id}/dispatch`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(duplicateDisp.response.status, 409);
  assert.equal(duplicateDisp.data.error.code, "ALREADY_DISPATCHED");
});

test("15.5 Concurrent dispatch vs cancellation race produces a single consistent Order+Delivery+Stock outcome, and legacy dispatch preserves null orderReference", async () => {
  const { driver, jar: driverJar } = await createDriverWithSession();
  const { order, delivery } = await createApprovedAcceptedOrderDelivery({
    driverId: driver._id,
    driverJar,
    accept: true,
  });

  const whiteBefore = await assertStockInvariant(itemWhite._id);
  const brownBefore = await assertStockInvariant(itemBrown._id);

  const [dispRace, cancelRace] = await Promise.all([
    requestJson(`/api/deliveries/${delivery.id}/dispatch`, {
      method: "POST",
      body: { dispatchNotes: "Race dispatch" },
      extraHeaders: { "Idempotency-Key": `race-d-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }),
    requestJson(`/api/deliveries/${delivery.id}/cancel`, {
      method: "POST",
      body: { reason: "Race cancel" },
      jar: jarAdmin,
    }),
  ]);

  assert.deepEqual(
    [dispRace.response.status, cancelRace.response.status].sort(),
    [200, 409]
  );

  const finalDel = await Delivery.findById(delivery.id).lean();
  const finalOrd = await Order.findById(order.id).lean();

  if (dispRace.response.status === 200) {
    assert.equal(finalDel.deliveryStatus, DELIVERY_STATUSES.DISPATCHED);
    assert.equal(finalDel.reservationStatus, RESERVATION_STATUSES.DISPATCHED);
    assert.equal(finalOrd.orderStatus, ORDER_STATUSES.DISPATCHED);
    assert.equal(
      finalOrd.reservationStatus,
      ORDER_RESERVATION_STATUSES.DISPATCHED
    );
    await assertStockInvariant(itemWhite._id, {
      totalBaseEggs: whiteBefore.totalBaseEggs - 60,
      availableBaseEggs: whiteBefore.availableBaseEggs,
      reservedBaseEggs: whiteBefore.reservedBaseEggs - 60,
    });
    await assertStockInvariant(itemBrown._id, {
      totalBaseEggs: brownBefore.totalBaseEggs - 300,
      availableBaseEggs: brownBefore.availableBaseEggs,
      reservedBaseEggs: brownBefore.reservedBaseEggs - 300,
    });
  } else {
    assert.equal(finalDel.deliveryStatus, DELIVERY_STATUSES.CANCELLED);
    assert.equal(finalDel.reservationStatus, RESERVATION_STATUSES.RELEASED);
    assert.equal(finalOrd.orderStatus, ORDER_STATUSES.CANCELLED);
    assert.equal(finalOrd.reservationStatus, ORDER_RESERVATION_STATUSES.RELEASED);
    await assertStockInvariant(itemWhite._id, {
      totalBaseEggs: whiteBefore.totalBaseEggs,
      availableBaseEggs: whiteBefore.availableBaseEggs + 60,
      reservedBaseEggs: whiteBefore.reservedBaseEggs - 60,
    });
    await assertStockInvariant(itemBrown._id, {
      totalBaseEggs: brownBefore.totalBaseEggs,
      availableBaseEggs: brownBefore.availableBaseEggs + 300,
      reservedBaseEggs: brownBefore.reservedBaseEggs - 300,
    });
  }

  // Legacy dispatch preserves orderReference: null
  const { driver: legDriver, jar: legJar } = await createDriverWithSession();
  const legBefore = await assertStockInvariant(itemWhite._id);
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
    extraHeaders: { "Idempotency-Key": `leg-disp-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  assert.equal(legCreate.response.status, 201);
  const legId = legCreate.data.data.delivery.id;

  await requestJson(`/api/deliveries/${legId}/accept`, {
    method: "POST",
    jar: legJar,
  });
  const legDisp = await requestJson(`/api/deliveries/${legId}/dispatch`, {
    method: "POST",
    body: {},
    jar: jarAdmin,
  });
  assert.equal(legDisp.response.status, 200);
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: legBefore.totalBaseEggs - 30,
    availableBaseEggs: legBefore.availableBaseEggs - 30,
    reservedBaseEggs: legBefore.reservedBaseEggs,
  });
  const legDispMov = await InventoryMovement.findOne({
    referenceType: "DELIVERY",
    referenceId: legId,
    movementType: INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED,
  }).lean();
  assert.equal(legDispMov.orderReference, null);
});
