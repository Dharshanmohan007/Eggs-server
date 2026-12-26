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
  "green_valley_eggs_test_s43_life"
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
const {
  cancelDelivery,
  dispatchDelivery,
  expireDeliveryAssignmentById,
  rejectDeliveryAssignment,
} = await import("../src/services/deliveryService.js");
const { runAssignmentExpirySweep } = await import(
  "../src/jobs/assignmentExpiryWorker.js"
);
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
  ASSIGNMENT_HISTORY_OUTCOMES,
  ASSIGNMENT_STATUSES,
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

const PASSWORD = "Stage43LifePass!123";
let seq = 0;
const nextSeq = () => ++seq;
const nextPhone = () => `+9198500${String(nextSeq()).padStart(5, "0")}`;

let server;
let baseUrl;
let adminUser;
let shopA;
let shopB;
let shopkeeperA;
let shopkeeperB;
let jarAdmin = {};
let jarShopA = {};
let jarShopB = {};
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

const createDriverWithSession = async ({
  fullName = `Life Driver ${nextSeq()}`,
  accountStatus = ACCOUNT_STATUSES.ACTIVE,
  approvalStatus = APPROVAL_STATUSES.APPROVED,
  availabilityStatus = DELIVERY_AVAILABILITY.AVAILABLE,
} = {}) => {
  const n = nextSeq();
  const email = `s43.life.driver.${n}@example.com`;
  const driver = await User.create({
    fullName,
    email,
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus,
    approvalStatus,
    availabilityStatus,
    mustChangePassword: false,
  });
  const jar =
    accountStatus === ACCOUNT_STATUSES.ACTIVE &&
    approvalStatus === APPROVAL_STATUSES.APPROVED
      ? await loginUser(email)
      : {};
  return { driver, jar };
};

const createApprovedOrderDelivery = async ({
  shopJar = jarShopA,
  driverId = null,
  quantityTrays = 2,
} = {}) => {
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: shopJar });
  const cartRes = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: quantityTrays,
    },
    jar: shopJar,
  });
  assert.equal(cartRes.response.status, 200);
  const cart = cartRes.data.data.cart;

  const checkoutRes = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart.totalPaise,
      priceChecksum: cart.priceChecksum,
      notes: "Stage 4.3 lifecycle order",
      idempotencyKey: `chk-${crypto.randomUUID()}`,
    },
    jar: shopJar,
  });
  assert.equal(checkoutRes.response.status, 201);
  const order = checkoutRes.data.data.order;

  const approveRes = await requestJson(`/api/admin/orders/${order.id}/approve`, {
    method: "PATCH",
    body: { adminNotes: "Approved for lifecycle test" },
    jar: jarAdmin,
  });
  assert.equal(approveRes.response.status, 200);

  const createRes = await requestJson(
    `/api/admin/orders/${order.id}/create-delivery`,
    {
      method: "POST",
      body: driverId ? { deliveryPersonnelId: driverId.toString() } : {},
      extraHeaders: { "Idempotency-Key": `o2d-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }
  );
  assert.equal(createRes.response.status, 201);
  return {
    order: createRes.data.data.order,
    delivery: createRes.data.data.delivery,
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
    Counter.init(),
    AuditLog.init(),
    Notification.init(),
  ]);
  await migratePhase11OrderIndexes({ silent: true });
  await migratePhase11Stage4OrderDeliveryIndexes({ silent: true });

  adminUser = await User.create({
    fullName: "Stage43 Life Admin",
    email: "s43.life.admin@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  const makeShop = async (name, email) => {
    const shop = await Shop.create({
      shopName: name,
      ownerName: `${name} Owner`,
      phone: nextPhone(),
      address: "100 Main St",
      area: "Koramangala",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560034",
      latitude: 12.9352,
      longitude: 77.6245,
      status: "ACTIVE",
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    });
    const user = await User.create({
      fullName: `${name} Keeper`,
      email,
      phone: nextPhone(),
      password: PASSWORD,
      role: ROLES.SHOPKEEPER,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
      mustChangePassword: false,
      linkedShop: shop._id,
    });
    await Shop.updateOne({ _id: shop._id }, { ownerUser: user._id });
    return { shop, user };
  };

  ({ shop: shopA, user: shopkeeperA } = await makeShop(
    "Life Shop Alpha",
    "s43.life.shop.a@example.com"
  ));
  ({ shop: shopB, user: shopkeeperB } = await makeShop(
    "Life Shop Beta",
    "s43.life.shop.b@example.com"
  ));

  const category = await ProductCategory.create({
    name: "Life Eggs",
    eggTypeKey: "life_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };
  itemWhite = await InventoryItem.create({
    itemName: "Life White Grade A",
    normalizedName: "life white grade a",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "LIFE-WH-A",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.INDIVIDUAL_EGGS, INVENTORY_UNITS.TRAYS],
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
    itemName: "Life Brown XL",
    normalizedName: "life brown xl",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "LIFE-BR-XL",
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
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 800,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  jarAdmin = await loginUser("s43.life.admin@example.com");
  jarShopA = await loginUser("s43.life.shop.a@example.com");
  jarShopB = await loginUser("s43.life.shop.b@example.com");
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

test("15.1 Order-originated driver rejection preserves Order & inventory reservation, restores driver, and rejects stale/repeat rejections", async () => {
  const { driver: d1, jar: d1Jar } = await createDriverWithSession();
  const { order, delivery } = await createApprovedOrderDelivery({
    driverId: d1._id,
    quantityTrays: 2,
  });

  const invBefore = await assertStockInvariant(itemWhite._id);
  const movBefore = await InventoryMovement.countDocuments({});

  const rejRes = await requestJson(`/api/deliveries/${delivery.id}/reject`, {
    method: "POST",
    body: { reason: "Vehicle breakdown near hub" },
    jar: d1Jar,
  });
  assert.equal(rejRes.response.status, 200);
  const rejected = rejRes.data.data.delivery;

  assert.equal(rejected.deliveryStatus, DELIVERY_STATUSES.RESERVED);
  assert.equal(rejected.assignmentStatus, ASSIGNMENT_STATUSES.REJECTED);
  assert.equal(rejected.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(rejected.assignedDeliveryPersonnel, null);
  assert.equal(rejected.assignedAt, null);
  assert.equal(rejected.assignmentExpiresAt, null);
  assert.equal(rejected.assignmentHistory[0].outcome, ASSIGNMENT_HISTORY_OUTCOMES.REJECTED);

  const driverDoc = await User.findById(d1._id).lean();
  assert.equal(driverDoc.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  const orderDoc = await Order.findById(order.id).lean();
  assert.equal(orderDoc.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    orderDoc.reservationStatus,
    ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
  );
  assert.equal(
    orderDoc.reservationMetadata.transferredToDelivery.toString(),
    delivery.id
  );
  assert.equal(orderDoc.linkedDelivery.toString(), delivery.id);

  // Stock and movements untouched
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: invBefore.totalBaseEggs,
    availableBaseEggs: invBefore.availableBaseEggs,
    reservedBaseEggs: invBefore.reservedBaseEggs,
  });
  assert.equal(await InventoryMovement.countDocuments({}), movBefore);

  // Audit & admin notification recorded cleanly
  const rejAudit = await AuditLog.findOne({
    action: "DELIVERY_ASSIGNMENT_REJECTED",
    entityId: delivery.id,
  }).lean();
  assert.equal(rejAudit.metadata.preservedReservation, true);
  assert.equal(rejAudit.metadata.orderReference, order.orderReference);

  // Repeated rejection is blocked safely
  const repeatRej = await requestJson(`/api/deliveries/${delivery.id}/reject`, {
    method: "POST",
    body: { reason: "Duplicate reject" },
    jar: d1Jar,
  });
  assert.ok([403, 409].includes(repeatRej.response.status));
  assert.equal(await InventoryMovement.countDocuments({}), movBefore);

  // Stale expectedCycle guard if driver is reassigned on cycle 2
  const { driver: d1Again } = await createDriverWithSession();
  const { driver: d2 } = await createDriverWithSession();
  const { delivery: cycleDel } = await createApprovedOrderDelivery({
    driverId: d1Again._id,
  });
  await rejectDeliveryAssignment({
    deliveryId: cycleDel.id,
    reason: "Cycle 1 reject",
    actingUser: d1Again,
  });
  await requestJson(`/api/deliveries/${cycleDel.id}/reassign`, {
    method: "POST",
    body: { deliveryPersonnelId: d1Again._id.toString() },
    jar: jarAdmin,
  });
  await assert.rejects(
    rejectDeliveryAssignment({
      deliveryId: cycleDel.id,
      reason: "Stale cycle 1",
      actingUser: d1Again,
      expectedCycle: 1,
    }),
    (err) => err?.code === "STALE_ASSIGNMENT_CYCLE"
  );

  // Reassign to d2 and verify d1Again cannot touch cycle 2
  await rejectDeliveryAssignment({
    deliveryId: cycleDel.id,
    reason: "Reject cycle 2",
    actingUser: d1Again,
    expectedCycle: 2,
  });
  await requestJson(`/api/deliveries/${cycleDel.id}/reassign`, {
    method: "POST",
    body: { deliveryPersonnelId: d2._id.toString() },
    jar: jarAdmin,
  });
  const staleDriverHttp = await requestJson(
    `/api/deliveries/${cycleDel.id}/reject`,
    { method: "POST", body: { reason: "Late stale click" }, jar: d1Jar }
  );
  assert.equal(staleDriverHttp.response.status, 403);
});

test("15.2 Order-originated assignment expiry preserves reservation custody, restores driver, is sweep-idempotent, and blocks stale expiry", async () => {
  const { driver: d1, jar: d1Jar } = await createDriverWithSession();
  const { order, delivery } = await createApprovedOrderDelivery({
    driverId: d1._id,
  });

  const invBefore = await assertStockInvariant(itemWhite._id);
  const movBefore = await InventoryMovement.countDocuments({});

  // Rollback test on expireDeliveryAssignmentById
  await Delivery.updateOne(
    { _id: delivery.id },
    { $set: { assignmentExpiresAt: new Date(Date.now() - 60_000) } }
  );
  await assert.rejects(
    expireDeliveryAssignmentById({
      deliveryId: delivery.id,
      actingUserId: adminUser._id,
      source: "ROLLBACK_TEST",
      beforeCommitHook: async () => {
        throw new Error("Simulated expiry rollback");
      },
    }),
    (err) => err.message === "Simulated expiry rollback"
  );
  const preRollbackDel = await Delivery.findById(delivery.id).lean();
  assert.equal(preRollbackDel.deliveryStatus, DELIVERY_STATUSES.ASSIGNED);
  assert.equal(
    preRollbackDel.assignmentStatus,
    ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
  );

  // Bounded expiry worker sweep expires it cleanly
  const sweep1 = await runAssignmentExpirySweep();
  assert.ok(sweep1.processedCount >= 1);

  const expiredDoc = await Delivery.findById(delivery.id).lean();
  assert.equal(expiredDoc.deliveryStatus, DELIVERY_STATUSES.RESERVED);
  assert.equal(expiredDoc.assignmentStatus, ASSIGNMENT_STATUSES.EXPIRED);
  assert.equal(expiredDoc.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(expiredDoc.assignedDeliveryPersonnel, null);
  assert.equal(expiredDoc.assignedAt, null);
  assert.equal(expiredDoc.assignmentExpiresAt, null);
  assert.ok(expiredDoc.expiredNotifiedAt);
  assert.equal(
    expiredDoc.assignmentHistory[0].outcome,
    ASSIGNMENT_HISTORY_OUTCOMES.EXPIRED
  );

  const driverDoc = await User.findById(d1._id).lean();
  assert.equal(driverDoc.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

  const orderDoc = await Order.findById(order.id).lean();
  assert.equal(orderDoc.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    orderDoc.reservationStatus,
    ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
  );

  // Zero inventory movements or stock changes
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: invBefore.totalBaseEggs,
    availableBaseEggs: invBefore.availableBaseEggs,
    reservedBaseEggs: invBefore.reservedBaseEggs,
  });
  assert.equal(await InventoryMovement.countDocuments({}), movBefore);

  // Repeat expiry sweep & direct expiry do nothing
  const notifCountAfterFirst = await Notification.countDocuments({
    type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
    relatedEntityId: delivery.id,
  });
  const sweep2 = await runAssignmentExpirySweep();
  assert.equal(sweep2.processedCount, 0);
  const directRepeat = await expireDeliveryAssignmentById({
    deliveryId: delivery.id,
    actingUserId: adminUser._id,
  });
  assert.equal(directRepeat.expired, false);
  assert.equal(
    await Notification.countDocuments({
      type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
      relatedEntityId: delivery.id,
    }),
    notifCountAfterFirst
  );

  // Stale accept by driver after expiry reflects awaiting reassignment message
  const lateAccept = await requestJson(`/api/deliveries/${delivery.id}/accept`, {
    method: "POST",
    jar: d1Jar,
  });
  assert.ok([403, 409].includes(lateAccept.response.status));

  // Reassign to new driver d2, then confirm expire call cannot clear active non-overdue cycle 2
  const { driver: d2 } = await createDriverWithSession();
  const reassRes = await requestJson(`/api/deliveries/${delivery.id}/reassign`, {
    method: "POST",
    body: { deliveryPersonnelId: d2._id.toString() },
    jar: jarAdmin,
  });
  assert.equal(reassRes.response.status, 200);
  const staleExpire = await expireDeliveryAssignmentById({
    deliveryId: delivery.id,
    actingUserId: adminUser._id,
  });
  assert.equal(staleExpire.expired, false);
  assert.equal(staleExpire.reason, "NOT_OVERDUE");
});

test("15.3 Order-originated manual reassignment reuses existing reservation without stock churn and blocks concurrent driver double-claims", async () => {
  // Unassigned order delivery -> assign manually via reassign
  const { order, delivery } = await createApprovedOrderDelivery({
    driverId: null,
  });
  assert.equal(delivery.deliveryStatus, DELIVERY_STATUSES.RESERVED);
  assert.equal(delivery.assignmentStatus, ASSIGNMENT_STATUSES.UNASSIGNED);

  const { driver: goodDriver, jar: goodJar } = await createDriverWithSession();
  const { driver: suspended } = await createDriverWithSession({
    accountStatus: ACCOUNT_STATUSES.SUSPENDED,
  });
  const { driver: onDelivery } = await createDriverWithSession({
    availabilityStatus: DELIVERY_AVAILABILITY.ON_DELIVERY,
  });

  for (const [badId, code] of [
    [suspended._id.toString(), 400],
    [shopkeeperA._id.toString(), 400],
    [onDelivery._id.toString(), 409],
  ]) {
    const failRes = await requestJson(`/api/deliveries/${delivery.id}/reassign`, {
      method: "POST",
      body: { deliveryPersonnelId: badId },
      jar: jarAdmin,
    });
    assert.equal(failRes.response.status, code);
  }

  const invBefore = await assertStockInvariant(itemWhite._id);
  const movBefore = await InventoryMovement.countDocuments({});

  const reassignRes = await requestJson(
    `/api/deliveries/${delivery.id}/reassign`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: goodDriver._id.toString(),
        deliveryInstructions: "Updated dock gate",
      },
      jar: jarAdmin,
    }
  );
  assert.equal(reassignRes.response.status, 200);
  const reassigned = reassignRes.data.data.delivery;

  assert.equal(reassigned.deliveryStatus, DELIVERY_STATUSES.ASSIGNED);
  assert.equal(reassigned.assignmentStatus, ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE);
  assert.equal(reassigned.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(reassigned.assignmentCycle, 2);
  assert.equal(reassigned.sourceOrder, order.id);
  assert.equal(reassigned.assignedDeliveryPersonnel.id, goodDriver._id.toString());

  // Zero STOCK_RELEASED or STOCK_RESERVED movements created
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: invBefore.totalBaseEggs,
    availableBaseEggs: invBefore.availableBaseEggs,
    reservedBaseEggs: invBefore.reservedBaseEggs,
  });
  assert.equal(await InventoryMovement.countDocuments({}), movBefore);

  // Cannot reassign while PENDING_ACCEPTANCE or ACCEPTED
  const { driver: otherDriver } = await createDriverWithSession();
  const pendingReassign = await requestJson(
    `/api/deliveries/${delivery.id}/reassign`,
    {
      method: "POST",
      body: { deliveryPersonnelId: otherDriver._id.toString() },
      jar: jarAdmin,
    }
  );
  assert.equal(pendingReassign.response.status, 409);

  const acceptRes = await requestJson(`/api/deliveries/${delivery.id}/accept`, {
    method: "POST",
    jar: goodJar,
  });
  assert.equal(acceptRes.response.status, 200);

  const acceptedReassign = await requestJson(
    `/api/deliveries/${delivery.id}/reassign`,
    {
      method: "POST",
      body: { deliveryPersonnelId: otherDriver._id.toString() },
      jar: jarAdmin,
    }
  );
  assert.equal(acceptedReassign.response.status, 409);

  // Concurrent reassignment targeting the SAME driver across two unassigned order deliveries
  const { delivery: delA } = await createApprovedOrderDelivery({ driverId: null });
  const { delivery: delB } = await createApprovedOrderDelivery({ driverId: null });
  const { driver: contestedDriver } = await createDriverWithSession();

  const [rA, rB] = await Promise.all([
    requestJson(`/api/deliveries/${delA.id}/reassign`, {
      method: "POST",
      body: { deliveryPersonnelId: contestedDriver._id.toString() },
      jar: jarAdmin,
    }),
    requestJson(`/api/deliveries/${delB.id}/reassign`, {
      method: "POST",
      body: { deliveryPersonnelId: contestedDriver._id.toString() },
      jar: jarAdmin,
    }),
  ]);
  assert.deepEqual([rA.response.status, rB.response.status].sort(), [200, 409]);
  assert.equal(
    await Delivery.countDocuments({
      assignedDeliveryPersonnel: contestedDriver._id,
    }),
    1
  );
});

test("15.4 Pre-dispatch cancellation cancels Order & Delivery atomically, releases stock once even for ACCEPTED delivery, and blocks recreation", async () => {
  const { driver, jar: driverJar } = await createDriverWithSession();
  const { order, delivery } = await createApprovedOrderDelivery({
    shopJar: jarShopB,
    driverId: driver._id,
    quantityTrays: 2,
  });

  // Driver accepts before admin cancels pre-dispatch
  const accRes = await requestJson(`/api/deliveries/${delivery.id}/accept`, {
    method: "POST",
    jar: driverJar,
  });
  assert.equal(accRes.response.status, 200);

  const invBeforeCancel = await assertStockInvariant(itemWhite._id);

  // Failure-injection rollback verifies zero partial cancellation
  await assert.rejects(
    cancelDelivery({
      deliveryId: delivery.id,
      reason: "Rollback test cancellation",
      actingUser: adminUser,
      beforeCommitHook: async () => {
        throw new Error("Simulated cancel rollback");
      },
    }),
    (err) => err.message === "Simulated cancel rollback"
  );
  const rolledBackOrder = await Order.findById(order.id).lean();
  const rolledBackDelivery = await Delivery.findById(delivery.id).lean();
  assert.equal(rolledBackOrder.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    rolledBackOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
  );
  assert.equal(rolledBackDelivery.deliveryStatus, DELIVERY_STATUSES.ACCEPTED);
  assert.equal(
    rolledBackDelivery.reservationStatus,
    RESERVATION_STATUSES.RESERVED
  );
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: invBeforeCancel.totalBaseEggs,
    availableBaseEggs: invBeforeCancel.availableBaseEggs,
    reservedBaseEggs: invBeforeCancel.reservedBaseEggs,
  });

  // Actual cancellation succeeds cleanly
  const cancelRes = await requestJson(`/api/deliveries/${delivery.id}/cancel`, {
    method: "POST",
    body: { reason: "Shop requested pre-dispatch cancellation" },
    jar: jarAdmin,
  });
  assert.equal(cancelRes.response.status, 200);
  const cancelledDel = cancelRes.data.data.delivery;

  assert.equal(cancelledDel.deliveryStatus, DELIVERY_STATUSES.CANCELLED);
  assert.equal(cancelledDel.reservationStatus, RESERVATION_STATUSES.RELEASED);
  assert.equal(cancelledDel.assignedDeliveryPersonnel, null);
  assert.equal(cancelledDel.assignmentStatus, ASSIGNMENT_STATUSES.UNASSIGNED);
  assert.equal(
    cancelledDel.assignmentHistory[0].outcome,
    ASSIGNMENT_HISTORY_OUTCOMES.CANCELLED
  );

  // Driver availability restored; cannot revive via start-journey
  const freshDriver = await User.findById(driver._id).lean();
  assert.equal(freshDriver.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);
  const lateStart = await requestJson(`/api/deliveries/${delivery.id}/start`, {
    method: "POST",
    body: {},
    jar: driverJar,
  });
  assert.ok([403, 409].includes(lateStart.response.status));

  // Linked Order atomically cancelled & released while keeping linkedDelivery refs for audit
  const cancelledOrder = await Order.findById(order.id).lean();
  assert.equal(cancelledOrder.orderStatus, ORDER_STATUSES.CANCELLED);
  assert.equal(
    cancelledOrder.reservationStatus,
    ORDER_RESERVATION_STATUSES.RELEASED
  );
  assert.ok(cancelledOrder.cancelledAt);
  assert.ok(cancelledOrder.reservationMetadata.releasedAt);
  assert.equal(cancelledOrder.linkedDelivery.toString(), delivery.id);
  assert.equal(
    cancelledOrder.linkedDeliveryReference,
    cancelledDel.deliveryReference
  );

  // Stock released exactly once (2 trays = 60 eggs)
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: invBeforeCancel.totalBaseEggs,
    availableBaseEggs: invBeforeCancel.availableBaseEggs + 60,
    reservedBaseEggs: invBeforeCancel.reservedBaseEggs - 60,
  });

  const relMovements = await InventoryMovement.find({
    referenceType: "DELIVERY",
    referenceId: delivery.id,
    movementType: INVENTORY_MOVEMENT_TYPES.STOCK_RELEASED,
  }).lean();
  assert.equal(relMovements.length, 1);
  assert.equal(relMovements[0].orderReference, order.orderReference);
  assert.ok(
    relMovements[0].operationKey.includes("ORDER_DELIVERY_CANCEL_RELEASE")
  );

  // Audit & notifications recorded for both Delivery & Order
  assert.equal(
    await AuditLog.countDocuments({ action: "ORDER_CANCELLED", entityId: order.id }),
    1
  );
  assert.ok(
    (await Notification.countDocuments({
      type: NOTIFICATION_TYPES.ORDER_CANCELLED,
      relatedEntityId: order.id,
    })) >= 2
  );

  // Repeat cancellation rejected cleanly with zero second release
  const repeatCancel = await requestJson(
    `/api/deliveries/${delivery.id}/cancel`,
    { method: "POST", body: { reason: "Repeat attempt" }, jar: jarAdmin }
  );
  assert.equal(repeatCancel.response.status, 409);
  assert.equal(repeatCancel.data.error.code, "DELIVERY_ALREADY_CANCELLED");
  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: invBeforeCancel.availableBaseEggs + 60,
    reservedBaseEggs: invBeforeCancel.reservedBaseEggs - 60,
  });

  // Q5: Cannot recreate a Delivery for cancelled Order
  const recreateRes = await requestJson(
    `/api/admin/orders/${order.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(recreateRes.response.status, 409);

  // Dispatched delivery cannot be cancelled
  const { driver: dDisp, jar: dDispJar } = await createDriverWithSession();
  const { delivery: dispDel } = await createApprovedOrderDelivery({
    driverId: dDisp._id,
  });
  await requestJson(`/api/deliveries/${dispDel.id}/accept`, {
    method: "POST",
    jar: dDispJar,
  });
  await dispatchDelivery({
    deliveryId: dispDel.id,
    actingUser: adminUser,
  });
  const cancelAfterDispatch = await requestJson(
    `/api/deliveries/${dispDel.id}/cancel`,
    { method: "POST", body: { reason: "Too late" }, jar: jarAdmin }
  );
  assert.equal(cancelAfterDispatch.response.status, 409);
});

test("15.8 Legacy non-order deliveries (sourceOrder === null) preserve original rejection, expiry, reassignment, and cancellation behavior", async () => {
  const { driver: ld1, jar: ld1Jar } = await createDriverWithSession();
  const { driver: ld2 } = await createDriverWithSession();
  const beforeInv = await assertStockInvariant(itemBrown._id);

  // Create legacy delivery (2 trays brown = 48? wait pack=30/tray => 60 eggs)
  const createLeg = await requestJson("/api/deliveries", {
    method: "POST",
    body: {
      shopId: shopA._id.toString(),
      deliveryPersonnelId: ld1._id.toString(),
      items: [
        {
          inventoryItemId: itemBrown._id.toString(),
          requestedQuantity: 2,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
    extraHeaders: { "Idempotency-Key": `leg-life-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  assert.equal(createLeg.response.status, 201);
  const legId = createLeg.data.data.delivery.id;
  assert.equal(createLeg.data.data.delivery.sourceOrder, null);

  // Legacy reject releases stock immediately to CREATED/RELEASED
  const legRej = await requestJson(`/api/deliveries/${legId}/reject`, {
    method: "POST",
    body: { reason: "Legacy reject test" },
    jar: ld1Jar,
  });
  assert.equal(legRej.response.status, 200);
  assert.equal(legRej.data.data.delivery.deliveryStatus, DELIVERY_STATUSES.CREATED);
  assert.equal(
    legRej.data.data.delivery.reservationStatus,
    RESERVATION_STATUSES.RELEASED
  );
  await assertStockInvariant(itemBrown._id, {
    availableBaseEggs: beforeInv.availableBaseEggs,
    reservedBaseEggs: beforeInv.reservedBaseEggs,
  });

  // Legacy reassign re-reserves stock freshly
  const legReassign = await requestJson(`/api/deliveries/${legId}/reassign`, {
    method: "POST",
    body: { deliveryPersonnelId: ld2._id.toString() },
    jar: jarAdmin,
  });
  assert.equal(legReassign.response.status, 200);
  assert.equal(
    legReassign.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.ASSIGNED
  );
  await assertStockInvariant(itemBrown._id, {
    availableBaseEggs: beforeInv.availableBaseEggs - 60,
    reservedBaseEggs: beforeInv.reservedBaseEggs + 60,
  });

  // Legacy cancel releases stock back cleanly
  const legCancel = await requestJson(`/api/deliveries/${legId}/cancel`, {
    method: "POST",
    body: { reason: "Legacy cancel test" },
    jar: jarAdmin,
  });
  assert.equal(legCancel.response.status, 200);
  assert.equal(
    legCancel.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.CANCELLED
  );
  await assertStockInvariant(itemBrown._id, {
    availableBaseEggs: beforeInv.availableBaseEggs,
    reservedBaseEggs: beforeInv.reservedBaseEggs,
  });
});
