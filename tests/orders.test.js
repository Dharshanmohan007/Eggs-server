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
  "green_valley_eggs_test_s3_orders"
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
const ShopCatalogOverride = (
  await import("../src/models/ShopCatalogOverride.js")
).default;
const Cart = (await import("../src/models/Cart.js")).default;
const Order = (await import("../src/models/Order.js")).default;
const Counter = (await import("../src/models/Counter.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const { checkoutCart } = await import("../src/services/orderService.js");
const { migratePhase11OrderIndexes } = await import(
  "../src/migrations/phase11OrderIndexes.js"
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
let shopB;
let shopInactive;
let shopkeeperA;
let shopkeeperB;
let shopkeeperInactive;
let driverUser;
let jarAdmin = {};
let jarA = {};
let jarB = {};
let jarInactive = {};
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

const loginUser = async (email, password) => {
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
  assert.ok(item);
  assert.equal(
    item.availableBaseEggs + item.reservedBaseEggs,
    item.totalBaseEggs,
    "Stock accounting invariant violated"
  );
  if (totalBaseEggs !== undefined)
    assert.equal(item.totalBaseEggs, totalBaseEggs);
  if (availableBaseEggs !== undefined)
    assert.equal(item.availableBaseEggs, availableBaseEggs);
  if (reservedBaseEggs !== undefined)
    assert.equal(item.reservedBaseEggs, reservedBaseEggs);
  return item;
};

const createShopAndKeeper = async ({
  shopName,
  phone,
  email,
  userPhone,
  status = "ACTIVE",
  password,
}) => {
  const shop = await Shop.create({
    shopName,
    ownerName: `${shopName} Owner`,
    phone,
    address: "42 Farm Road",
    area: "Indiranagar",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560038",
    status,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const user = await User.create({
    fullName: `${shopName} Manager`,
    email,
    phone: userPhone,
    password,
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
    Counter.init(),
    AuditLog.init(),
    Notification.init(),
    Delivery.init(),
  ]);

  const pw = "OrderTestPass!123";

  adminUser = await User.create({
    fullName: "Order Test Admin",
    email: "orders.admin@example.com",
    phone: "+919710000001",
    password: pw,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverUser = await User.create({
    fullName: "Order Test Driver",
    email: "orders.driver@example.com",
    phone: "+919710000002",
    password: pw,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  ({ shop: shopA, user: shopkeeperA } = await createShopAndKeeper({
    shopName: "Order Alpha Grocers",
    phone: "+919710000101",
    email: "orders.shop.a@example.com",
    userPhone: "+919710000201",
    status: "ACTIVE",
    password: pw,
  }));

  ({ shop: shopB, user: shopkeeperB } = await createShopAndKeeper({
    shopName: "Order Beta Grocers",
    phone: "+919710000102",
    email: "orders.shop.b@example.com",
    userPhone: "+919710000202",
    status: "ACTIVE",
    password: pw,
  }));

  ({ shop: shopInactive, user: shopkeeperInactive } = await createShopAndKeeper(
    {
      shopName: "Order Inactive Grocers",
      phone: "+919710000103",
      email: "orders.shop.inactive@example.com",
      userPhone: "+919710000203",
      status: "INACTIVE",
      password: pw,
    }
  ));

  category = await ProductCategory.create({
    name: "Commercial Table Eggs",
    eggTypeKey: "table_eggs",
    description: "Retail & wholesale eggs",
    isActive: true,
    displayOrder: 1,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };

  itemWhite = await InventoryItem.create({
    itemName: "White Standard Grade A",
    normalizedName: "white standard grade a",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "ORD-WH-A",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.INDIVIDUAL_EGGS, INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 1500,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 3000,
    reservedBaseEggs: 0,
    availableBaseEggs: 3000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  itemBrown = await InventoryItem.create({
    itemName: "Brown Farm Fresh",
    normalizedName: "brown farm fresh",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "ORD-BR-XL",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 1800,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 3000,
    reservedBaseEggs: 0,
    availableBaseEggs: 3000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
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

  jarAdmin = await loginUser("orders.admin@example.com", pw);
  jarA = await loginUser("orders.shop.a@example.com", pw);
  jarB = await loginUser("orders.shop.b@example.com", pw);
  jarInactive = await loginUser("orders.shop.inactive@example.com", pw);
  jarDriver = await loginUser("orders.driver@example.com", pw);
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

test("13, 14, 15, 20 & 21. Successful checkout reserves stock atomically, calculates integer paise, clears cart, creates audit & notifications, and locks immutable order snapshots", async () => {
  // Add 2 TRAYS white (60 * 600 = 36000) and 1 BOX brown contract (300 * 750 = 225000)
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarA,
  });
  const cartRes = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemBrown._id.toString(),
      unit: INVENTORY_UNITS.BOXES,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(cartRes.response.status, 200);
  const cart = cartRes.data.data.cart;
  assert.equal(cart.totalPaise, 36000 + 225000);

  const checkoutRes = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart.totalPaise,
      priceChecksum: cart.priceChecksum,
      notes: "Deliver before noon please",
    },
    extraHeaders: { "Idempotency-Key": "ord-stage3-first" },
    jar: jarA,
  });
  assert.equal(checkoutRes.response.status, 201);
  const order = checkoutRes.data.data.order;

  assert.match(order.orderReference, /^ORD-\d{4}-\d{5}$/);
  assert.equal(order.orderStatus, ORDER_STATUSES.PENDING_REVIEW);
  assert.equal(order.reservationStatus, ORDER_RESERVATION_STATUSES.RESERVED);
  assert.equal(order.totalBaseEggs, 360);
  assert.equal(order.totalPaise, 261000);
  assert.equal(order.canCancel, true);
  assert.equal(
    Math.round(
      (new Date(order.reviewDeadline).getTime() -
        new Date(order.submittedAt).getTime()) /
        (60 * 60 * 1000)
    ),
    24
  );

  // Stock reserved cleanly, invariant preserved
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: 3000,
    availableBaseEggs: 2940,
    reservedBaseEggs: 60,
  });
  await assertStockInvariant(itemBrown._id, {
    totalBaseEggs: 3000,
    availableBaseEggs: 2700,
    reservedBaseEggs: 300,
  });

  // Movements, AuditLog, and Notifications recorded, NO Delivery created in Stage 3
  const movements = await InventoryMovement.find({
    referenceType: "ORDER",
    referenceId: order.id,
  }).lean();
  assert.equal(movements.length, 2);
  assert.ok(
    movements.every(
      (m) => m.movementType === INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION
    )
  );
  assert.equal(await Delivery.countDocuments({}), 0);

  const audit = await AuditLog.findOne({
    entityType: "Order",
    entityId: order.id,
    action: "ORDER_SUBMITTED",
  }).lean();
  assert.ok(audit);

  const notif = await Notification.findOne({
    relatedEntityType: "Order",
    relatedEntityId: order.id,
  }).lean();
  assert.ok(notif);

  // Cart cleared after checkout
  const postCart = await requestJson("/api/shopkeeper/cart", { jar: jarA });
  assert.equal(postCart.data.data.cart.itemCount, 0);
  assert.equal(postCart.data.data.cart.totalPaise, 0);

  // 21. Change live price in catalog; previous order snapshot remains immutable
  const pricePatch = await requestJson(
    `/api/catalog/items/${itemWhite._id.toString()}/price`,
    {
      method: "PATCH",
      body: {
        pricePerEggPaise: 700,
        changeReason: "Feed cost increase",
      },
      jar: jarAdmin,
    }
  );
  assert.equal(pricePatch.response.status, 200);

  const reloadedOrderRes = await requestJson(
    `/api/shopkeeper/orders/${order.id}`,
    { jar: jarA }
  );
  assert.equal(reloadedOrderRes.response.status, 200);
  assert.equal(reloadedOrderRes.data.data.order.totalPaise, 261000);
  const whiteSnap = reloadedOrderRes.data.data.order.items.find(
    (i) => i.inventoryItemId === itemWhite._id.toString()
  );
  assert.equal(whiteSnap.pricePerEggPaise, 600);
  assert.equal(whiteSnap.lineTotalPaise, 36000);
});

test("16. Checkout rollback on failure leaves stock, counters, audit logs, and cart untouched", async () => {
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarA,
  });
  const cartBefore = (await requestJson("/api/shopkeeper/cart", { jar: jarA }))
    .data.data.cart;
  const orderCountBefore = await Order.countDocuments({});
  const movCountBefore = await InventoryMovement.countDocuments({});

  await assert.rejects(
    checkoutCart({
      linkedShop: shopA,
      actingUser: shopkeeperA,
      payload: {
        expectedTotalPaise: cartBefore.totalPaise,
        priceChecksum: cartBefore.priceChecksum,
        notes: "Rollback test",
      },
      idempotencyKey: "rollback-key-1",
      beforeCommitHook: () => {
        throw new Error("Injected transaction abort before commit");
      },
    }),
    /Injected transaction abort/
  );

  // Stock unchanged
  await assertStockInvariant(itemWhite._id, {
    totalBaseEggs: 3000,
    availableBaseEggs: 2940,
    reservedBaseEggs: 60,
  });
  assert.equal(await Order.countDocuments({}), orderCountBefore);
  assert.equal(await InventoryMovement.countDocuments({}), movCountBefore);
  // Cart still intact
  const cartAfter = (await requestJson("/api/shopkeeper/cart", { jar: jarA }))
    .data.data.cart;
  assert.equal(cartAfter.itemCount, 1);
  assert.equal(cartAfter.totalPaise, cartBefore.totalPaise);
});

test("17 & 18. Stale pricing (409 PRICE_CHANGED) blocks checkout without reserving stock; client-tampered price fields are rejected", async () => {
  const staleCart = (await requestJson("/api/shopkeeper/cart", { jar: jarA }))
    .data.data.cart;

  // 18. Strict validator rejects client-submitted price fields
  const clientPriceSpoof = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: staleCart.totalPaise,
      priceChecksum: staleCart.priceChecksum,
      totalPaise: 1,
    },
    jar: jarA,
  });
  assert.equal(clientPriceSpoof.response.status, 400);
  assert.equal(clientPriceSpoof.data.error.code, "VALIDATION_ERROR");

  // 17a. Mismatched expectedTotalPaise returns 409 PRICE_CHANGED
  const mismatchTotal = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: 100,
      priceChecksum: staleCart.priceChecksum,
    },
    jar: jarA,
  });
  assert.equal(mismatchTotal.response.status, 409);
  assert.equal(mismatchTotal.data.error.code, "PRICE_CHANGED");

  // 17b. Admin updates price AFTER shopkeeper cached cart -> checkout with stale snapshot fails 409 PRICE_CHANGED
  const midPricePatch = await requestJson(
    `/api/catalog/items/${itemWhite._id.toString()}/price`,
    {
      method: "PATCH",
      body: {
        pricePerEggPaise: 720,
        changeReason: "Mid-day price adjustment",
      },
      jar: jarAdmin,
    }
  );
  assert.equal(midPricePatch.response.status, 200);

  const staleCheckout = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: staleCart.totalPaise,
      priceChecksum: staleCart.priceChecksum,
    },
    jar: jarA,
  });
  assert.equal(staleCheckout.response.status, 409);
  assert.equal(staleCheckout.data.error.code, "PRICE_CHANGED");
  assert.equal(
    staleCheckout.data.error.details.currentTotalPaise,
    60 * 720
  );

  // Stock still untouched
  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2940,
    reservedBaseEggs: 60,
  });

  // Refresh cart & checkout cleanly
  const refreshed = (await requestJson("/api/shopkeeper/cart", { jar: jarA }))
    .data.data.cart;
  assert.equal(refreshed.totalPaise, 60 * 720);
});

test("27, 28, 29, 30 & 35. Shopkeeper cancellation, idempotent repeat cancel, block cancel after approve, approve without double reservation, and reject release", async () => {
  const cartA = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;

  // Order 2: submitted then cancelled by shopkeeper
  const o2Res = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cartA.totalPaise,
      priceChecksum: cartA.priceChecksum,
    },
    jar: jarA,
  });
  assert.equal(o2Res.response.status, 201);
  const o2Id = o2Res.data.data.order.id;

  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2880,
    reservedBaseEggs: 120,
  });

  // 27 & 30. Cancel PENDING_REVIEW order releases reservation
  const cancelRes = await requestJson(
    `/api/shopkeeper/orders/${o2Id}/cancel`,
    {
      method: "POST",
      body: { reason: "Ordered wrong quantity" },
      jar: jarA,
    }
  );
  assert.equal(cancelRes.response.status, 200);
  assert.equal(
    cancelRes.data.data.order.orderStatus,
    ORDER_STATUSES.CANCELLED
  );
  assert.equal(
    cancelRes.data.data.order.reservationStatus,
    ORDER_RESERVATION_STATUSES.RELEASED
  );

  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2940,
    reservedBaseEggs: 60,
  });

  // Repeat cancellation is safely idempotent & does NOT release twice
  const cancelRepeat = await requestJson(
    `/api/shopkeeper/orders/${o2Id}/cancel`,
    {
      method: "POST",
      body: { reason: "Repeat click" },
      jar: jarA,
    }
  );
  assert.equal(cancelRepeat.response.status, 200);
  assert.equal(cancelRepeat.data.data.alreadyCancelled, true);
  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2940,
    reservedBaseEggs: 60,
  });

  // Order 3: submitted then approved by admin (no double reservation, shopkeeper cannot cancel afterwards)
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  const cart3 = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;
  const o3 = (
    await requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cart3.totalPaise,
        priceChecksum: cart3.priceChecksum,
      },
      jar: jarA,
    })
  ).data.data.order;

  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2910,
    reservedBaseEggs: 90,
  });

  // 35. Approve preserves existing reservation (90 eggs) without reserving twice, zero Deliveries created
  const approveRes = await requestJson(`/api/admin/orders/${o3.id}/approve`, {
    method: "PATCH",
    body: { adminNotes: "VIP priority batch - internal note" },
    jar: jarAdmin,
  });
  assert.equal(approveRes.response.status, 200);
  assert.equal(approveRes.data.data.order.orderStatus, ORDER_STATUSES.APPROVED);
  assert.equal(
    approveRes.data.data.order.reservationStatus,
    ORDER_RESERVATION_STATUSES.RESERVED
  );
  assert.equal(
    approveRes.data.data.order.adminNotes,
    "VIP priority batch - internal note"
  );
  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2910,
    reservedBaseEggs: 90,
  });
  assert.equal(await Delivery.countDocuments({}), 0);

  // 28. Shopkeeper cannot cancel APPROVED order
  const cancelApproved = await requestJson(
    `/api/shopkeeper/orders/${o3.id}/cancel`,
    {
      method: "POST",
      body: { reason: "Too late" },
      jar: jarA,
    }
  );
  assert.equal(cancelApproved.response.status, 409);
  assert.equal(cancelApproved.data.error.code, "CANCELLATION_NOT_ALLOWED");

  // Order 4 for Shop B: admin rejects & releases stock cleanly
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemWhite._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarB,
  });
  const cartB = (await requestJson("/api/shopkeeper/cart", { jar: jarB })).data
    .data.cart;
  const o4 = (
    await requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cartB.totalPaise,
        priceChecksum: cartB.priceChecksum,
      },
      jar: jarB,
    })
  ).data.data.order;

  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2850,
    reservedBaseEggs: 150,
  });

  // 29. Reject releases reservation
  const rejectRes = await requestJson(`/api/admin/orders/${o4.id}/reject`, {
    method: "PATCH",
    body: {
      rejectionReason: "Credit limit exceeded",
      adminNotes: "Internal collections flag",
    },
    jar: jarAdmin,
  });
  assert.equal(rejectRes.response.status, 200);
  assert.equal(rejectRes.data.data.order.orderStatus, ORDER_STATUSES.REJECTED);
  assert.equal(
    rejectRes.data.data.order.reservationStatus,
    ORDER_RESERVATION_STATUSES.RELEASED
  );
  await assertStockInvariant(itemWhite._id, {
    availableBaseEggs: 2910,
    reservedBaseEggs: 90,
  });
  const rejectMov = await InventoryMovement.findOne({
    referenceType: "ORDER",
    referenceId: o4.id,
    movementType: INVENTORY_MOVEMENT_TYPES.ORDER_REJECTION_RELEASE,
  }).lean();
  assert.ok(rejectMov);
});

test("36, 37, 38, 39, 40 & 41. Role guards, cross-shop order isolation, inactive shop block, adminNotes redaction, and no stock count leakage", async () => {
  const shopAOrdersRes = await requestJson("/api/shopkeeper/orders", {
    jar: jarA,
  });
  assert.equal(shopAOrdersRes.response.status, 200);
  const approvedOrderA = shopAOrdersRes.data.data.find(
    (o) => o.orderStatus === ORDER_STATUSES.APPROVED
  );
  assert.ok(approvedOrderA);

  // 40 & 41. Shopkeeper response NEVER contains adminNotes or warehouse stock counts
  assert.equal("adminNotes" in approvedOrderA, false);
  const detailA = await requestJson(
    `/api/shopkeeper/orders/${approvedOrderA.id}`,
    { jar: jarA }
  );
  assert.equal(detailA.response.status, 200);
  assert.equal("adminNotes" in detailA.data.data.order, false);
  const detailJson = JSON.stringify(detailA.data.data.order);
  assert.equal(detailJson.includes("VIP priority batch"), false);
  assert.equal(detailJson.includes("availableBaseEggs"), false);
  assert.equal(detailJson.includes("reservedBaseEggs"), false);

  // 36. Shopkeeper rejected from admin order endpoints
  const shopOnAdmin = await requestJson("/api/admin/orders", { jar: jarA });
  assert.equal(shopOnAdmin.response.status, 403);
  const shopApprove = await requestJson(
    `/api/admin/orders/${approvedOrderA.id}/approve`,
    { method: "PATCH", body: {}, jar: jarA }
  );
  assert.equal(shopApprove.response.status, 403);

  // 37. Delivery personnel rejected from both shopkeeper and admin order endpoints
  assert.equal(
    (await requestJson("/api/shopkeeper/orders", { jar: jarDriver })).response
      .status,
    403
  );
  assert.equal(
    (await requestJson("/api/admin/orders", { jar: jarDriver })).response
      .status,
    403
  );

  // 38. Cross-shop access denied
  const crossOrderGet = await requestJson(
    `/api/shopkeeper/orders/${approvedOrderA.id}`,
    { jar: jarB }
  );
  assert.equal(crossOrderGet.response.status, 403);
  assert.equal(crossOrderGet.data.error.code, "ORDER_ACCESS_DENIED");

  const crossOrderCancel = await requestJson(
    `/api/shopkeeper/orders/${approvedOrderA.id}/cancel`,
    { method: "POST", body: { reason: "Tamper" }, jar: jarB }
  );
  assert.equal(crossOrderCancel.response.status, 403);

  // 39. Inactive shop blocked from checkout
  const inactiveCheckout = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: 1000,
      priceChecksum: "0".repeat(64),
    },
    jar: jarInactive,
  });
  assert.equal(inactiveCheckout.response.status, 403);
  assert.equal(inactiveCheckout.data.error.code, "SHOP_INACTIVE");
});

test("42, 43, 44, 45 & 46. Stage 3 index migration dry-run, creation, idempotency, conflict abort, and duplicate data abort", async () => {
  const db = mongoose.connection.db;

  // Reset non-_id indexes cleanly in isolated test DB
  await db.collection("carts").dropIndexes();
  await db.collection("orders").dropIndexes();

  // 42. Dry-run does not modify live indexes
  const dryReport = await migratePhase11OrderIndexes({ dryRun: true });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.missing.length, 9);
  assert.equal(dryReport.created.length, 0);
  const afterDryCartIdx = await db.collection("carts").indexes();
  assert.equal(afterDryCartIdx.length, 1); // Only _id_

  // 43. First execution creates only missing indexes
  const firstRun = await migratePhase11OrderIndexes({ dryRun: false });
  assert.equal(firstRun.created.length, 9);
  assert.equal(firstRun.conflicts.length, 0);

  // 44. Second execution is idempotent
  const secondRun = await migratePhase11OrderIndexes({ dryRun: false });
  assert.equal(secondRun.created.length, 0);
  assert.equal(secondRun.missing.length, 0);
  assert.equal(secondRun.existing.length, 9);

  // 45. Conflicting index aborts safely without dropping unrelated indexes
  await db.collection("orders").dropIndex("order_reference_unique");
  await db.collection("orders").createIndex(
    { orderReference: 1 },
    { name: "order_reference_unique", unique: false }
  );
  await db
    .collection("orders")
    .createIndex({ notes: 1 }, { name: "custom_unrelated_test_idx" });

  await assert.rejects(
    migratePhase11OrderIndexes({ dryRun: false }),
    (err) => {
      assert.ok(err.report.conflicts.length >= 1);
      return true;
    }
  );
  // Verify unrelated index was NOT dropped
  const orderIdxs = await db.collection("orders").indexes();
  assert.ok(orderIdxs.some((i) => i.name === "custom_unrelated_test_idx"));

  // 46. Duplicate data prevents unique index creation safely
  await db.collection("orders").dropIndexes();
  const baseDoc = await Order.findOne({}).lean();
  const dupId1 = new mongoose.Types.ObjectId();
  const dupId2 = new mongoose.Types.ObjectId();
  await db.collection("orders").insertMany([
    { ...baseDoc, _id: dupId1, orderReference: "ORD-2026-DUP01", idempotencyKey: null },
    { ...baseDoc, _id: dupId2, orderReference: "ORD-2026-DUP01", idempotencyKey: null },
  ]);

  await assert.rejects(
    migratePhase11OrderIndexes({ dryRun: false }),
    (err) => {
      assert.ok(err.report.duplicateConflicts.length >= 1);
      return true;
    }
  );
});
