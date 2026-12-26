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
  "green_valley_eggs_test_s4_o2d"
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
const { createDeliveryFromOrder } = await import(
  "../src/services/orderDeliveryService.js"
);
const { expireOrderById } = await import("../src/services/orderExpiryService.js");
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
  ASSIGNMENT_STATUSES,
  DELIVERY_STATUSES,
  PRICE_SOURCES,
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

const PASSWORD = "Stage4TestPass!123";
let seq = 0;
const nextSeq = () => ++seq;
const nextPhone = () => `+9198400${String(nextSeq()).padStart(5, "0")}`;

let server;
let baseUrl;
let superAdminUser;
let adminUser;
let secondAdminUser;
let shopA;
let shopB;
let shopToDeactivate;
let shopkeeperA;
let shopkeeperB;
let shopkeeperToDeactivate;
let baseDriverUser;
let jarSuperAdmin = {};
let jarAdmin = {};
let jarSecondAdmin = {};
let jarShopA = {};
let jarShopB = {};
let jarShopDeact = {};
let jarDriver = {};

let category;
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

const loginUser = async (email, password = PASSWORD) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
  return res.jar;
};

const assertStockInvariant = async (
  itemId,
  { totalBaseEggs, availableBaseEggs, reservedBaseEggs } = {}
) => {
  const item = await InventoryItem.findById(itemId).lean();
  assert.ok(item, `Missing InventoryItem ${itemId}`);
  assert.equal(
    item.availableBaseEggs + item.reservedBaseEggs,
    item.totalBaseEggs,
    "Inventory conservation invariant violated"
  );
  if (totalBaseEggs !== undefined) {
    assert.equal(item.totalBaseEggs, totalBaseEggs);
  }
  if (availableBaseEggs !== undefined) {
    assert.equal(item.availableBaseEggs, availableBaseEggs);
  }
  if (reservedBaseEggs !== undefined) {
    assert.equal(item.reservedBaseEggs, reservedBaseEggs);
  }
  return item;
};

const createShopAndKeeper = async ({
  shopName,
  email,
  status = "ACTIVE",
  latitude = 12.9716,
  longitude = 77.5946,
}) => {
  const shop = await Shop.create({
    shopName,
    ownerName: `${shopName} Owner`,
    phone: nextPhone(),
    address: "42 Farm Road",
    area: "Indiranagar",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560038",
    latitude,
    longitude,
    status,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const user = await User.create({
    fullName: `${shopName} Manager`,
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
  shop.ownerUser = user._id;
  return { shop, user };
};

const createDriver = async ({
  fullName = `Driver ${nextSeq()}`,
  accountStatus = ACCOUNT_STATUSES.ACTIVE,
  approvalStatus = APPROVAL_STATUSES.APPROVED,
  availabilityStatus = DELIVERY_AVAILABILITY.AVAILABLE,
} = {}) => {
  const n = nextSeq();
  return User.create({
    fullName,
    email: `s4.driver.${n}@example.com`,
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus,
    approvalStatus,
    availabilityStatus,
    mustChangePassword: false,
  });
};

const submitOrderViaApi = async ({
  shopJar,
  lines = [
    {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
  ],
  notes = "Deliver before noon",
  approve = true,
  approveJar = jarAdmin,
} = {}) => {
  await requestJson("/api/shopkeeper/cart", {
    method: "DELETE",
    jar: shopJar,
  });

  let latestCart;
  for (const line of lines) {
    const res = await requestJson("/api/shopkeeper/cart/items", {
      method: "POST",
      body: line,
      jar: shopJar,
    });
    assert.equal(res.response.status, 200);
    latestCart = res.data.data.cart;
  }

  const checkoutRes = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: latestCart.totalPaise,
      priceChecksum: latestCart.priceChecksum,
      notes,
      idempotencyKey: `chk-${crypto.randomUUID()}`,
    },
    jar: shopJar,
  });
  assert.equal(checkoutRes.response.status, 201);
  const order = checkoutRes.data.data.order;

  if (!approve) {
    return order;
  }

  const approveRes = await requestJson(`/api/admin/orders/${order.id}/approve`, {
    method: "PATCH",
    body: { adminNotes: "Approved for delivery creation" },
    jar: approveJar,
  });
  assert.equal(approveRes.response.status, 200);
  return approveRes.data.data.order;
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

  superAdminUser = await User.create({
    fullName: "Stage4 Super Admin",
    email: "s4.superadmin@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  adminUser = await User.create({
    fullName: "Stage4 Admin One",
    email: "s4.admin1@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  secondAdminUser = await User.create({
    fullName: "Stage4 Admin Two",
    email: "s4.admin2@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  baseDriverUser = await User.create({
    fullName: "Stage4 Base Driver",
    email: "s4.base.driver@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  ({ shop: shopA, user: shopkeeperA } = await createShopAndKeeper({
    shopName: "Stage4 Alpha Shop",
    email: "s4.shop.a@example.com",
    latitude: 12.9784,
    longitude: 77.6408,
  }));

  ({ shop: shopB, user: shopkeeperB } = await createShopAndKeeper({
    shopName: "Stage4 Beta Shop",
    email: "s4.shop.b@example.com",
    latitude: 12.9352,
    longitude: 77.6245,
  }));

  ({ shop: shopToDeactivate, user: shopkeeperToDeactivate } =
    await createShopAndKeeper({
      shopName: "Stage4 Deactivate Shop",
      email: "s4.shop.deact@example.com",
      latitude: 12.9141,
      longitude: 77.6101,
    }));

  category = await ProductCategory.create({
    name: "Stage4 Table Eggs",
    eggTypeKey: "stage4_table_eggs",
    description: "Stage 4 test category",
    isActive: true,
    displayOrder: 1,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };

  itemWhite = await InventoryItem.create({
    itemName: "Stage4 White Grade A",
    normalizedName: "stage4 white grade a",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "S4-WH-A",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.INDIVIDUAL_EGGS, INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 20000,
    reservedBaseEggs: 0,
    availableBaseEggs: 20000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  itemBrown = await InventoryItem.create({
    itemName: "Stage4 Brown Grade XL",
    normalizedName: "stage4 brown grade xl",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "S4-BR-XL",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 20000,
    reservedBaseEggs: 0,
    availableBaseEggs: 20000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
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

  jarSuperAdmin = await loginUser("s4.superadmin@example.com");
  jarAdmin = await loginUser("s4.admin1@example.com");
  jarSecondAdmin = await loginUser("s4.admin2@example.com");
  jarShopA = await loginUser("s4.shop.a@example.com");
  jarShopB = await loginUser("s4.shop.b@example.com");
  jarShopDeact = await loginUser("s4.shop.deact@example.com");
  jarDriver = await loginUser("s4.base.driver@example.com");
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

test("14.1 Authorization enforces ADMIN/SUPER_ADMIN RBAC and rejects delivery personnel, shopkeepers, and unauthenticated callers", async () => {
  const orderForSuper = await submitOrderViaApi({ shopJar: jarShopA });
  const orderForAdmin = await submitOrderViaApi({ shopJar: jarShopB });

  const unauthRes = await requestJson(
    `/api/admin/orders/${orderForSuper.id}/create-delivery`,
    { method: "POST", body: {} }
  );
  assert.equal(unauthRes.response.status, 401);

  const driverForbidden = await requestJson(
    `/api/admin/orders/${orderForSuper.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarDriver }
  );
  assert.equal(driverForbidden.response.status, 403);

  const shopForbidden = await requestJson(
    `/api/admin/orders/${orderForSuper.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarShopA }
  );
  assert.equal(shopForbidden.response.status, 403);

  const driver1 = await createDriver();
  const superRes = await requestJson(
    `/api/admin/orders/${orderForSuper.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: driver1._id.toString() },
      jar: jarSuperAdmin,
    }
  );
  assert.equal(superRes.response.status, 201);
  assert.equal(superRes.data.data.order.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    superRes.data.data.delivery.assignedDeliveryPersonnel.id,
    driver1._id.toString()
  );

  const driver2 = await createDriver();
  const adminRes = await requestJson(
    `/api/admin/orders/${orderForAdmin.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: driver2._id.toString() },
      jar: jarAdmin,
    }
  );
  assert.equal(adminRes.response.status, 201);
  assert.equal(adminRes.data.data.order.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    adminRes.data.data.delivery.assignedDeliveryPersonnel.id,
    driver2._id.toString()
  );
});

test("14.2 Order eligibility rejects invalid statuses, missing orders, released/expired reservations, inactive shops, and prior cancelled deliveries", async () => {
  const invalidIdRes = await requestJson(
    "/api/admin/orders/not-a-valid-id/create-delivery",
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(invalidIdRes.response.status, 400);

  const missingId = new mongoose.Types.ObjectId().toString();
  const notFoundRes = await requestJson(
    `/api/admin/orders/${missingId}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(notFoundRes.response.status, 404);
  assert.equal(notFoundRes.data.error?.code, "ORDER_NOT_FOUND");

  const pendingOrder = await submitOrderViaApi({
    shopJar: jarShopA,
    approve: false,
  });
  const pendingRes = await requestJson(
    `/api/admin/orders/${pendingOrder.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(pendingRes.response.status, 409);
  assert.equal(pendingRes.data.error?.code, "ORDER_NOT_ELIGIBLE");

  const rejectTarget = await submitOrderViaApi({
    shopJar: jarShopA,
    approve: false,
  });
  await requestJson(`/api/admin/orders/${rejectTarget.id}/reject`, {
    method: "PATCH",
    body: { rejectionReason: "Rejected in eligibility test" },
    jar: jarAdmin,
  });
  const rejectedRes = await requestJson(
    `/api/admin/orders/${rejectTarget.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(rejectedRes.response.status, 409);

  const cancelTarget = await submitOrderViaApi({
    shopJar: jarShopA,
    approve: false,
  });
  await requestJson(`/api/shopkeeper/orders/${cancelTarget.id}/cancel`, {
    method: "POST",
    body: { reason: "Cancelled by shopkeeper" },
    jar: jarShopA,
  });
  const cancelledRes = await requestJson(
    `/api/admin/orders/${cancelTarget.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(cancelledRes.response.status, 409);

  const expireTarget = await submitOrderViaApi({
    shopJar: jarShopA,
    approve: false,
  });
  await Order.updateOne(
    { _id: expireTarget.id },
    { $set: { reviewDeadline: new Date(Date.now() - 60_000) } }
  );
  await expireOrderById({
    orderId: expireTarget.id,
    actingUserId: adminUser._id,
    source: ORDER_MUTATION_SOURCES.EXPIRY_SWEEP,
  });
  const expiredRes = await requestJson(
    `/api/admin/orders/${expireTarget.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(expiredRes.response.status, 409);

  // Order approved while shop was active, then shop becomes INACTIVE before delivery creation
  const inactiveShopOrder = await submitOrderViaApi({ shopJar: jarShopDeact });
  await Shop.updateOne(
    { _id: shopToDeactivate._id },
    { $set: { status: "INACTIVE" } }
  );
  const inactiveShopRes = await requestJson(
    `/api/admin/orders/${inactiveShopOrder.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(inactiveShopRes.response.status, 409);
  assert.equal(inactiveShopRes.data.error?.code, "INACTIVE_SHOP");
  await Shop.updateOne(
    { _id: shopToDeactivate._id },
    { $set: { status: "ACTIVE" } }
  );

  // Corrupted/released reservation status or invalid metadata rejected
  const corruptResOrder = await submitOrderViaApi({ shopJar: jarShopB });
  await Order.updateOne(
    { _id: corruptResOrder.id },
    { $set: { reservationStatus: ORDER_RESERVATION_STATUSES.RELEASED } }
  );
  const releasedRes = await requestJson(
    `/api/admin/orders/${corruptResOrder.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(releasedRes.response.status, 409);
  assert.equal(releasedRes.data.error?.code, "INVALID_ORDER_RESERVATION");

  // Missing reservation metadata operationKeyPrefix rejected
  const badMetaOrder = await submitOrderViaApi({ shopJar: jarShopB });
  await Order.updateOne(
    { _id: badMetaOrder.id },
    { $set: { "reservationMetadata.operationKeyPrefix": "corrupted-prefix" } }
  );
  const badMetaRes = await requestJson(
    `/api/admin/orders/${badMetaOrder.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(badMetaRes.response.status, 409);
  assert.equal(badMetaRes.data.error?.code, "INVALID_ORDER_RESERVATION");

  // Release movement in ledger blocks delivery creation even if order doc tampered
  const releaseLedgerOrder = await submitOrderViaApi({ shopJar: jarShopB });
  await InventoryMovement.create({
    inventoryItem: itemWhite._id,
    movementType: INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
    adjustmentDirection: "INCREASE",
    enteredQuantity: 1,
    enteredUnit: INVENTORY_UNITS.TRAYS,
    conversionFactorUsed: 30,
    packagingSnapshot: itemWhite.packagingConfig,
    baseQuantityDelta: 30,
    previousBaseQuantity: 0,
    newBaseQuantity: 30,
    reasonCategory: "OTHER",
    reason: "Synthetic release movement test",
    referenceType: "ORDER",
    referenceId: releaseLedgerOrder.id,
    orderReference: releaseLedgerOrder.orderReference,
    operationKey: `synthetic-rel-${releaseLedgerOrder.id}`,
    performedBy: adminUser._id,
  });
  const releaseLedgerRes = await requestJson(
    `/api/admin/orders/${releaseLedgerOrder.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(releaseLedgerRes.response.status, 409);
  assert.equal(releaseLedgerRes.data.error?.code, "INVALID_ORDER_RESERVATION");

  // Cancelled delivery referencing sourceOrder blocks recreation (Q5)
  const q5Order = await submitOrderViaApi({ shopJar: jarShopB });
  const q5OrderDoc = await Order.findById(q5Order.id).lean();
  await Delivery.create({
    deliveryReference: `DEL-Q5-${nextSeq()}`,
    shop: shopB._id,
    shopSnapshot: {
      ...q5OrderDoc.shopSnapshot,
      latitude: shopB.latitude,
      longitude: shopB.longitude,
    },
    assignedDeliveryPersonnel: null,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
    items: [
      {
        inventoryItem: itemWhite._id,
        itemNameSnapshot: itemWhite.itemName,
        eggTypeSnapshot: itemWhite.eggType,
        gradeSnapshot: itemWhite.grade,
        requestedQuantity: 1,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        conversionFactorUsed: 30,
        packagingSnapshot: itemWhite.packagingConfig,
        neededEggs: 30,
        dispatchedEggs: 0,
        pricePerEggPaise: 600,
        priceSource: PRICE_SOURCES.CATALOG,
      },
    ],
    totalRequestedBaseEggs: 30,
    deliveryStatus: DELIVERY_STATUSES.CANCELLED,
    assignmentStatus: ASSIGNMENT_STATUSES.CANCELLED,
    reservationStatus: RESERVATION_STATUSES.RELEASED,
    sourceOrder: q5OrderDoc._id,
    sourceOrderReference: q5OrderDoc.orderReference,
    cancelledAt: new Date(),
    cancelledBy: adminUser._id,
    cancellationReason: "Prior delivery cancelled",
  });
  const q5Res = await requestJson(
    `/api/admin/orders/${q5Order.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(q5Res.response.status, 409);
  assert.equal(q5Res.data.error?.code, "ORDER_DELIVERY_RECREATION_FORBIDDEN");
});

test("14.3 & 14.4 Snapshot immutability, SHOP_CONTRACT pricing preservation, strict body rejection, and inventory conservation", async () => {
  // 2 TRAYS white (60 * 600 = 36000 CATALOG) + 1 BOX brown (300 * 750 = 225000 SHOP_CONTRACT) => 261000 paise
  const approvedOrder = await submitOrderViaApi({
    shopJar: jarShopA,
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

  // Strict validator rejects client attempts to control shop, items, prices, stock, status, or sourceOrder
  for (const forbiddenBody of [
    { shopId: shopB._id.toString() },
    { items: [] },
    { pricePerEggPaise: 10 },
    { priceSource: PRICE_SOURCES.CATALOG },
    { totalPaise: 1 },
    { sourceOrder: new mongoose.Types.ObjectId().toString() },
    { reservationStatus: RESERVATION_STATUSES.NONE },
    { deliveryStatus: DELIVERY_STATUSES.DISPATCHED },
    { totalRequestedBaseEggs: 1 },
  ]) {
    const rejectRes = await requestJson(
      `/api/admin/orders/${approvedOrder.id}/create-delivery`,
      { method: "POST", body: forbiddenBody, jar: jarAdmin }
    );
    assert.equal(rejectRes.response.status, 400);
  }

  // Change live catalog & contract prices after approval; Delivery must ignore live prices and preserve Order snapshots
  await InventoryItem.updateOne(
    { _id: itemWhite._id },
    { $set: { pricePerEggPaise: 999 } }
  );
  await ShopCatalogOverride.updateOne(
    { shop: shopA._id, inventoryItem: itemBrown._id },
    { $set: { contractPricePerEggPaise: 1234 } }
  );

  const whiteBefore = await assertStockInvariant(itemWhite._id);
  const brownBefore = await assertStockInvariant(itemBrown._id);
  const movementCountBefore = await InventoryMovement.countDocuments({});

  const driver = await createDriver();
  const res = await requestJson(
    `/api/admin/orders/${approvedOrder.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver._id.toString(),
        deliveryInstructions: "Call shop manager on arrival",
        adminNotes: "Priority morning drop",
      },
      extraHeaders: { "Idempotency-Key": `snap-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }
  );
  assert.equal(res.response.status, 201);
  assert.equal(res.data.data.idempotentReplay, false);

  const { order, delivery } = res.data.data;

  // Verify immutable Order -> Delivery snapshot mapping and integer paise preservation
  assert.equal(order.totalPaise, 261000);
  assert.equal(order.subtotalPaise, 261000);
  assert.equal(order.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
  assert.equal(
    order.reservationStatus,
    ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
  );
  assert.equal(order.linkedDelivery, delivery.id);
  assert.equal(order.linkedDeliveryReference, delivery.deliveryReference);
  assert.ok(order.deliveryCreatedAt);
  assert.ok(order.reservationMetadata.transferredAt);
  assert.equal(
    order.reservationMetadata.transferredToDelivery.toString(),
    delivery.id
  );

  assert.equal(delivery.sourceOrder, order.id);
  assert.equal(delivery.sourceOrderReference, order.orderReference);
  assert.equal(delivery.shop.id, shopA._id.toString());
  assert.equal(delivery.shopSnapshot.latitude, shopA.latitude);
  assert.equal(delivery.shopSnapshot.longitude, shopA.longitude);
  assert.equal(delivery.totalRequestedBaseEggs, 360);
  assert.equal(delivery.totalDispatchedBaseEggs, 0);
  assert.equal(delivery.reservationStatus, RESERVATION_STATUSES.RESERVED);
  assert.equal(delivery.deliveryStatus, DELIVERY_STATUSES.ASSIGNED);
  assert.equal(
    delivery.assignmentStatus,
    ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
  );

  const whiteDelItem = delivery.items.find(
    (i) => i.inventoryItem === itemWhite._id.toString()
  );
  const brownDelItem = delivery.items.find(
    (i) => i.inventoryItem === itemBrown._id.toString()
  );
  assert.equal(whiteDelItem.requestedUnit, INVENTORY_UNITS.TRAYS);
  assert.equal(whiteDelItem.requestedQuantity, 2);
  assert.equal(whiteDelItem.conversionFactorUsed, 30);
  assert.equal(whiteDelItem.neededEggs, 60);
  assert.equal(whiteDelItem.pricePerEggPaise, 600);
  assert.equal(whiteDelItem.priceSource, PRICE_SOURCES.CATALOG);

  assert.equal(brownDelItem.requestedUnit, INVENTORY_UNITS.BOXES);
  assert.equal(brownDelItem.requestedQuantity, 1);
  assert.equal(brownDelItem.conversionFactorUsed, 300);
  assert.equal(brownDelItem.neededEggs, 300);
  assert.equal(brownDelItem.pricePerEggPaise, 750);
  assert.equal(brownDelItem.priceSource, PRICE_SOURCES.SHOP_CONTRACT);

  // Zero inventory mutations and zero new InventoryMovements created during custody transfer
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: whiteBefore.totalBaseEggs,
    availableBaseEggs: whiteBefore.availableBaseEggs,
    reservedBaseEggs: whiteBefore.reservedBaseEggs,
  });
  await assertStockInvariant(itemBrown._id, {
    totalBaseEggs: brownBefore.totalBaseEggs,
    availableBaseEggs: brownBefore.availableBaseEggs,
    reservedBaseEggs: brownBefore.reservedBaseEggs,
  });
  assert.equal(await InventoryMovement.countDocuments({}), movementCountBefore);

  // Restore catalog prices
  await InventoryItem.updateOne(
    { _id: itemWhite._id },
    { $set: { pricePerEggPaise: 600 } }
  );
  await ShopCatalogOverride.updateOne(
    { shop: shopA._id, inventoryItem: itemBrown._id },
    { $set: { contractPricePerEggPaise: 750 } }
  );
});

test("14.5 Driver assignment validates eligibility, supports unassigned state, rolls back failed assignment, and prevents concurrent double-booking", async () => {
  const order = await submitOrderViaApi({ shopJar: jarShopB });

  const suspendedDriver = await createDriver({
    accountStatus: ACCOUNT_STATUSES.SUSPENDED,
  });
  const pendingDriver = await createDriver({
    approvalStatus: APPROVAL_STATUSES.PENDING,
  });
  const offlineDriver = await createDriver({
    availabilityStatus: DELIVERY_AVAILABILITY.ON_DELIVERY,
  });
  const busyDriver = await createDriver();

  // Create an active delivery claiming busyDriver
  const priorOrder = await submitOrderViaApi({ shopJar: jarShopB });
  const priorRes = await requestJson(
    `/api/admin/orders/${priorOrder.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: busyDriver._id.toString() },
      jar: jarAdmin,
    }
  );
  assert.equal(priorRes.response.status, 201);

  for (const [badDriverId, expectedStatus] of [
    [suspendedDriver._id.toString(), 400],
    [pendingDriver._id.toString(), 400],
    [shopkeeperA._id.toString(), 400],
    [offlineDriver._id.toString(), 409],
    [busyDriver._id.toString(), 409],
    [new mongoose.Types.ObjectId().toString(), 404],
  ]) {
    const res = await requestJson(
      `/api/admin/orders/${order.id}/create-delivery`,
      {
        method: "POST",
        body: { deliveryPersonnelId: badDriverId },
        jar: jarAdmin,
      }
    );
    assert.equal(res.response.status, expectedStatus);
    const unchangedOrder = await Order.findById(order.id).lean();
    assert.equal(unchangedOrder.orderStatus, ORDER_STATUSES.APPROVED);
    assert.equal(unchangedOrder.linkedDelivery, null);
    assert.equal(await Delivery.countDocuments({ sourceOrder: order.id }), 0);
  }

  // Unassigned delivery creation succeeds cleanly in valid RESERVED/UNASSIGNED state
  const unassignedRes = await requestJson(
    `/api/admin/orders/${order.id}/create-delivery`,
    { method: "POST", body: {}, jar: jarAdmin }
  );
  assert.equal(unassignedRes.response.status, 201);
  assert.equal(
    unassignedRes.data.data.order.orderStatus,
    ORDER_STATUSES.DELIVERY_CREATED
  );
  assert.equal(
    unassignedRes.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.RESERVED
  );
  assert.equal(
    unassignedRes.data.data.delivery.assignmentStatus,
    ASSIGNMENT_STATUSES.UNASSIGNED
  );
  assert.equal(unassignedRes.data.data.delivery.assignedDeliveryPersonnel, null);
  assert.equal(unassignedRes.data.data.delivery.assignmentExpiresAt, null);
  assert.deepEqual(unassignedRes.data.data.delivery.assignmentHistory, []);

  // Concurrent requests targeting the SAME available driver across two DIFFERENT approved orders
  const raceOrder1 = await submitOrderViaApi({ shopJar: jarShopA });
  const raceOrder2 = await submitOrderViaApi({ shopJar: jarShopB });
  const sharedDriver = await createDriver();

  const [race1, race2] = await Promise.all([
    requestJson(`/api/admin/orders/${raceOrder1.id}/create-delivery`, {
      method: "POST",
      body: { deliveryPersonnelId: sharedDriver._id.toString() },
      jar: jarAdmin,
    }),
    requestJson(`/api/admin/orders/${raceOrder2.id}/create-delivery`, {
      method: "POST",
      body: { deliveryPersonnelId: sharedDriver._id.toString() },
      jar: jarAdmin,
    }),
  ]);

  const statuses = [race1.response.status, race2.response.status].sort();
  assert.deepEqual(statuses, [201, 409]);

  const winnerOrderId =
    race1.response.status === 201 ? raceOrder1.id : raceOrder2.id;
  const loserOrderId =
    race1.response.status === 201 ? raceOrder2.id : raceOrder1.id;

  assert.equal(
    await Delivery.countDocuments({
      assignedDeliveryPersonnel: sharedDriver._id,
    }),
    1
  );
  const loserDoc = await Order.findById(loserOrderId).lean();
  assert.equal(loserDoc.orderStatus, ORDER_STATUSES.APPROVED);
  assert.equal(loserDoc.linkedDelivery, null);
  const winnerDoc = await Order.findById(winnerOrderId).lean();
  assert.equal(winnerDoc.orderStatus, ORDER_STATUSES.DELIVERY_CREATED);
});

test("14.6 Idempotency, audit/notification deduplication, concurrency safety, and partial unique indexes", async () => {
  const order1 = await submitOrderViaApi({ shopJar: jarShopA });
  const order2 = await submitOrderViaApi({ shopJar: jarShopB });
  const driver1 = await createDriver();
  const driver2 = await createDriver();
  const sharedRawKey = `same-key-diff-orders-${crypto.randomUUID()}`;

  // Blank or oversized Idempotency-Key header rejected
  const blankKeyRes = await requestJson(
    `/api/admin/orders/${order1.id}/create-delivery`,
    {
      method: "POST",
      body: {},
      extraHeaders: { "Idempotency-Key": "   " },
      jar: jarAdmin,
    }
  );
  assert.equal(blankKeyRes.response.status, 400);

  // Initial creation + AuditLog + Notifications verification
  const createRes = await requestJson(
    `/api/admin/orders/${order1.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver1._id.toString(),
        adminNotes: "Keyed creation",
      },
      extraHeaders: { "Idempotency-Key": sharedRawKey },
      jar: jarAdmin,
    }
  );
  assert.equal(createRes.response.status, 201);
  assert.equal(createRes.data.data.idempotentReplay, false);
  const createdDeliveryId = createRes.data.data.delivery.id;

  const auditCountBefore = await AuditLog.countDocuments({
    action: "ORDER_DELIVERY_CREATED",
    entityId: order1.id,
  });
  assert.equal(auditCountBefore, 1);

  const adminNotifBefore = await Notification.countDocuments({
    type: NOTIFICATION_TYPES.ORDER_DELIVERY_CREATED,
    relatedEntityId: order1.id,
  });
  assert.ok(adminNotifBefore >= 1);

  const driverNotifBefore = await Notification.countDocuments({
    type: NOTIFICATION_TYPES.DELIVERY_ASSIGNED,
    relatedEntityId: createdDeliveryId,
    recipient: driver1._id,
  });
  assert.equal(driverNotifBefore, 1);

  // Zero dispatch notifications sent during Stage 4.2
  const dispatchNotifs = await Notification.countDocuments({
    type: NOTIFICATION_TYPES.ORDER_DISPATCHED,
    relatedEntityId: order1.id,
  });
  assert.equal(dispatchNotifs, 0);

  // Replay with same admin, same key, same payload -> 200 and zero duplicate logs/notifications
  const replayRes = await requestJson(
    `/api/admin/orders/${order1.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver1._id.toString(),
        adminNotes: "Keyed creation",
      },
      extraHeaders: { "Idempotency-Key": sharedRawKey },
      jar: jarAdmin,
    }
  );
  assert.equal(replayRes.response.status, 200);
  assert.equal(replayRes.data.data.idempotentReplay, true);
  assert.equal(replayRes.data.data.delivery.id, createdDeliveryId);
  assert.equal(
    await AuditLog.countDocuments({
      action: "ORDER_DELIVERY_CREATED",
      entityId: order1.id,
    }),
    auditCountBefore
  );
  assert.equal(
    await Notification.countDocuments({
      type: NOTIFICATION_TYPES.ORDER_DELIVERY_CREATED,
      relatedEntityId: order1.id,
    }),
    adminNotifBefore
  );
  assert.equal(
    await Notification.countDocuments({
      type: NOTIFICATION_TYPES.DELIVERY_ASSIGNED,
      relatedEntityId: createdDeliveryId,
    }),
    driverNotifBefore
  );

  // Same raw key reused by same admin on DIFFERENT order is scoped cleanly and succeeds
  const otherOrderSameKeyRes = await requestJson(
    `/api/admin/orders/${order2.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver2._id.toString(),
        adminNotes: "Keyed creation",
      },
      extraHeaders: { "Idempotency-Key": sharedRawKey },
      jar: jarAdmin,
    }
  );
  assert.equal(otherOrderSameKeyRes.response.status, 201);

  // Same admin + same key + changed payload returns 409 IDEMPOTENCY_KEY_REUSED
  const mismatchRes = await requestJson(
    `/api/admin/orders/${order1.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver1._id.toString(),
        adminNotes: "Tampered payload",
      },
      extraHeaders: { "Idempotency-Key": sharedRawKey },
      jar: jarAdmin,
    }
  );
  assert.equal(mismatchRes.response.status, 409);
  assert.equal(mismatchRes.data.error?.code, "IDEMPOTENCY_KEY_REUSED");

  // Different key or different admin on already-linked order returns 409 DELIVERY_ALREADY_CREATED_FOR_ORDER
  const diffKeyRes = await requestJson(
    `/api/admin/orders/${order1.id}/create-delivery`,
    {
      method: "POST",
      body: {},
      extraHeaders: { "Idempotency-Key": `different-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }
  );
  assert.equal(diffKeyRes.response.status, 409);
  assert.equal(diffKeyRes.data.error?.code, "DELIVERY_ALREADY_CREATED_FOR_ORDER");

  const diffAdminSameKeyRes = await requestJson(
    `/api/admin/orders/${order1.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver1._id.toString(),
        adminNotes: "Keyed creation",
      },
      extraHeaders: { "Idempotency-Key": sharedRawKey },
      jar: jarSecondAdmin,
    }
  );
  assert.equal(diffAdminSameKeyRes.response.status, 409);
  assert.equal(
    diffAdminSameKeyRes.data.error?.code,
    "DELIVERY_ALREADY_CREATED_FOR_ORDER"
  );

  // Concurrent same-Order requests with SAME key + SAME payload -> 1 creates (201), others replay (200), no E11000
  const raceSameKeyOrder = await submitOrderViaApi({ shopJar: jarShopA });
  const raceKey = `race-same-${crypto.randomUUID()}`;
  const raceResponses = await Promise.all([
    requestJson(`/api/admin/orders/${raceSameKeyOrder.id}/create-delivery`, {
      method: "POST",
      body: { deliveryInstructions: "Same instructions" },
      extraHeaders: { "Idempotency-Key": raceKey },
      jar: jarAdmin,
    }),
    requestJson(`/api/admin/orders/${raceSameKeyOrder.id}/create-delivery`, {
      method: "POST",
      body: { deliveryInstructions: "Same instructions" },
      extraHeaders: { "Idempotency-Key": raceKey },
      jar: jarAdmin,
    }),
  ]);
  const raceStatuses = raceResponses.map((r) => r.response.status).sort();
  assert.deepEqual(raceStatuses, [200, 201]);
  assert.equal(
    await Delivery.countDocuments({ sourceOrder: raceSameKeyOrder.id }),
    1
  );
  assert.equal(
    await AuditLog.countDocuments({
      action: "ORDER_DELIVERY_CREATED",
      entityId: raceSameKeyOrder.id,
    }),
    1
  );

  // Concurrent same-Order requests WITHOUT same key -> 1 succeeds (201), 1 conflicts (409), no E11000
  const raceDiffKeyOrder = await submitOrderViaApi({ shopJar: jarShopB });
  const diffRace = await Promise.all([
    requestJson(`/api/admin/orders/${raceDiffKeyOrder.id}/create-delivery`, {
      method: "POST",
      body: {},
      extraHeaders: { "Idempotency-Key": `rk1-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }),
    requestJson(`/api/admin/orders/${raceDiffKeyOrder.id}/create-delivery`, {
      method: "POST",
      body: {},
      extraHeaders: { "Idempotency-Key": `rk2-${crypto.randomUUID()}` },
      jar: jarAdmin,
    }),
  ]);
  assert.deepEqual(diffRace.map((r) => r.response.status).sort(), [201, 409]);
  assert.equal(
    await Delivery.countDocuments({ sourceOrder: raceDiffKeyOrder.id }),
    1
  );

  // Direct unique partial index checks on Delivery.sourceOrder and Order.linkedDelivery
  const existingDelivery = await Delivery.findOne({
    sourceOrder: raceDiffKeyOrder.id,
  }).lean();
  await assert.rejects(
    Delivery.create({
      deliveryReference: `DEL-DUP-${nextSeq()}`,
      shop: shopB._id,
      shopSnapshot: existingDelivery.shopSnapshot,
      assignedDeliveryPersonnel: null,
      createdBy: adminUser._id,
      lastUpdatedBy: adminUser._id,
      items: existingDelivery.items,
      totalRequestedBaseEggs: existingDelivery.totalRequestedBaseEggs,
      sourceOrder: raceDiffKeyOrder.id,
    }),
    (err) => err?.code === 11000
  );

  await assert.rejects(
    Order.updateOne(
      { _id: order2.id },
      { $set: { linkedDelivery: existingDelivery._id } }
    ),
    (err) => err?.code === 11000
  );
});

test("14.7 Failure injection at every transaction checkpoint rolls back Delivery, Order, Driver, Audit, Notification, and Inventory cleanly", async () => {
  const targetOrder = await submitOrderViaApi({ shopJar: jarShopA });
  const driver = await createDriver();

  const whiteBefore = await assertStockInvariant(itemWhite._id);

  for (const hookName of [
    "afterDriverClaim",
    "afterDeliveryCreate",
    "afterOrderUpdate",
    "afterAuditLog",
    "afterNotifications",
    "beforeCommitHook",
  ]) {
    const hooks = {};
    let beforeCommitHook = null;
    const simulatedError = new Error(`Simulated failure at ${hookName}`);

    if (hookName === "beforeCommitHook") {
      beforeCommitHook = async () => {
        throw simulatedError;
      };
    } else {
      hooks[hookName] = async () => {
        throw simulatedError;
      };
    }

    await assert.rejects(
      createDeliveryFromOrder({
        orderId: targetOrder.id,
        actingUser: adminUser,
        payload: {
          deliveryPersonnelId: driver._id.toString(),
          adminNotes: `Failure injection ${hookName}`,
        },
        idempotencyKey: `fail-${hookName}-${crypto.randomUUID()}`,
        hooks,
        beforeCommitHook,
      }),
      (err) => err.message === `Simulated failure at ${hookName}`
    );

    assert.equal(await Delivery.countDocuments({ sourceOrder: targetOrder.id }), 0);

    const freshOrder = await Order.findById(targetOrder.id).lean();
    assert.equal(freshOrder.orderStatus, ORDER_STATUSES.APPROVED);
    assert.equal(
      freshOrder.reservationStatus,
      ORDER_RESERVATION_STATUSES.RESERVED
    );
    assert.equal(freshOrder.linkedDelivery, null);
    assert.equal(freshOrder.linkedDeliveryReference, null);
    assert.equal(freshOrder.deliveryCreatedAt, null);
    assert.equal(freshOrder.reservationMetadata.transferredAt, null);
    assert.equal(freshOrder.reservationMetadata.transferredToDelivery, null);

    const freshDriver = await User.findById(driver._id).lean();
    assert.equal(freshDriver.availabilityStatus, DELIVERY_AVAILABILITY.AVAILABLE);

    assert.equal(
      await AuditLog.countDocuments({
        action: "ORDER_DELIVERY_CREATED",
        entityId: targetOrder.id,
      }),
      0
    );
    assert.equal(
      await Notification.countDocuments({
        type: NOTIFICATION_TYPES.ORDER_DELIVERY_CREATED,
        relatedEntityId: targetOrder.id,
      }),
      0
    );

    await assertStockInvariant(itemWhite._id, {
      totalBaseEggs: whiteBefore.totalBaseEggs,
      availableBaseEggs: whiteBefore.availableBaseEggs,
      reservedBaseEggs: whiteBefore.reservedBaseEggs,
    });
  }

  // Subsequent clean attempt with same Order & Driver still succeeds
  const recoveryRes = await requestJson(
    `/api/admin/orders/${targetOrder.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: driver._id.toString() },
      jar: jarAdmin,
    }
  );
  assert.equal(recoveryRes.response.status, 201);
});

test("14.8 Legacy non-order manual deliveries continue working with sourceOrder === null and separate stock reservation", async () => {
  const legacyDriver1 = await createDriver();
  const legacyDriver2 = await createDriver();
  const whiteBefore = await assertStockInvariant(itemWhite._id);

  const leg1 = await requestJson("/api/deliveries", {
    method: "POST",
    body: {
      shopId: shopB._id.toString(),
      deliveryPersonnelId: legacyDriver1._id.toString(),
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          requestedUnit: INVENTORY_UNITS.TRAYS,
          requestedQuantity: 1,
        },
      ],
      deliveryInstructions: "Legacy delivery 1",
    },
    extraHeaders: { "Idempotency-Key": `leg1-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  assert.equal(leg1.response.status, 201);
  assert.equal(leg1.data.data.delivery.sourceOrder, null);
  assert.equal(leg1.data.data.delivery.sourceOrderReference, null);

  const leg2 = await requestJson("/api/deliveries", {
    method: "POST",
    body: {
      shopId: shopB._id.toString(),
      deliveryPersonnelId: legacyDriver2._id.toString(),
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          requestedUnit: INVENTORY_UNITS.TRAYS,
          requestedQuantity: 1,
        },
      ],
      deliveryInstructions: "Legacy delivery 2",
    },
    extraHeaders: { "Idempotency-Key": `leg2-${crypto.randomUUID()}` },
    jar: jarAdmin,
  });
  assert.equal(leg2.response.status, 201);
  assert.equal(leg2.data.data.delivery.sourceOrder, null);

  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: whiteBefore.totalBaseEggs,
    availableBaseEggs: whiteBefore.availableBaseEggs - 60,
    reservedBaseEggs: whiteBefore.reservedBaseEggs + 60,
  });
});
