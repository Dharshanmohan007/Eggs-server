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
  "green_valley_eggs_test_s3_idemp"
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
const { checkoutCart } = await import("../src/services/orderService.js");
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

let server;
let baseUrl;
let adminUser;
let shopA;
let shopkeeperA;
let jarA = {};
let itemA;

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
  ]);

  const pw = "IdempTestPass!123";

  adminUser = await User.create({
    fullName: "Idemp Admin",
    email: "idemp.admin@example.com",
    phone: "+919740000001",
    password: pw,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  shopA = await Shop.create({
    shopName: "Idemp Store",
    ownerName: "Idemp Owner",
    phone: "+919740000101",
    address: "11 Retry Lane",
    city: "Bengaluru",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  shopkeeperA = await User.create({
    fullName: "Idemp Keeper",
    email: "idemp.shop@example.com",
    phone: "+919740000201",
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
    name: "Idemp Eggs",
    eggTypeKey: "idemp_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  itemA = await InventoryItem.create({
    itemName: "Idemp Classic Eggs",
    normalizedName: "idemp classic eggs",
    eggType: "IDEMP_WHITE",
    grade: "A",
    sku: "IDP-WH-01",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 1500,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 2000,
    reservedBaseEggs: 0,
    availableBaseEggs: 2000,
    minimumStockBaseEggs: 150,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 550,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  jarA = await loginUser("idemp.shop@example.com", pw);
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

test("22 & 23. Same key + same payload replays original order cleanly even after cart cleared; same key + different payload returns 409 IDEMPOTENCY_KEY_REUSED", async () => {
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemA._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarA,
  });
  const cart1 = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;

  const first = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart1.totalPaise,
      priceChecksum: cart1.priceChecksum,
      notes: "Batch #1",
    },
    extraHeaders: { "Idempotency-Key": "idemp-key-single" },
    jar: jarA,
  });
  assert.equal(first.response.status, 201);
  assert.equal(first.data.data.idempotentReplay, false);

  // 22. Replay exact same payload with empty cart -> 200 OK, identical order!
  const replay = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart1.totalPaise,
      priceChecksum: cart1.priceChecksum,
      notes: "Batch #1",
    },
    extraHeaders: { "Idempotency-Key": "idemp-key-single" },
    jar: jarA,
  });
  assert.equal(replay.response.status, 200);
  assert.equal(replay.data.data.idempotentReplay, true);
  assert.equal(replay.data.data.order.id, first.data.data.order.id);
  assert.equal(
    replay.data.data.order.orderReference,
    first.data.data.order.orderReference
  );

  // 23a. Same key with materially different notes -> 409 IDEMPOTENCY_KEY_REUSED
  const mismatchNotes = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart1.totalPaise,
      priceChecksum: cart1.priceChecksum,
      notes: "Different instruction",
    },
    extraHeaders: { "Idempotency-Key": "idemp-key-single" },
    jar: jarA,
  });
  assert.equal(mismatchNotes.response.status, 409);
  assert.equal(mismatchNotes.data.error.code, "IDEMPOTENCY_KEY_REUSED");

  // 23b. Repopulate cart with new quantity and reuse old key -> 409 IDEMPOTENCY_KEY_REUSED
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemA._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 3,
    },
    jar: jarA,
  });
  const cart2 = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;
  const mismatchCart = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart2.totalPaise,
      priceChecksum: cart2.priceChecksum,
      notes: "Batch #1",
    },
    extraHeaders: { "Idempotency-Key": "idemp-key-single" },
    jar: jarA,
  });
  assert.equal(mismatchCart.response.status, 409);
  assert.equal(mismatchCart.data.error.code, "IDEMPOTENCY_KEY_REUSED");

  // Clear cart for next test
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: jarA });
});

test("24 & 25. Concurrent duplicate submissions create only one order and reserve stock once", async () => {
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemA._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 4, // 120 eggs
    },
    jar: jarA,
  });
  const cart = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;

  const ordersBefore = await Order.countDocuments({});
  const invBefore = await InventoryItem.findById(itemA._id).lean();

  const [r1, r2, r3] = await Promise.all([
    requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cart.totalPaise,
        priceChecksum: cart.priceChecksum,
        notes: "Concurrent burst",
      },
      extraHeaders: { "Idempotency-Key": "burst-idemp-key-1" },
      jar: jarA,
    }),
    requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cart.totalPaise,
        priceChecksum: cart.priceChecksum,
        notes: "Concurrent burst",
      },
      extraHeaders: { "Idempotency-Key": "burst-idemp-key-1" },
      jar: jarA,
    }),
    requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cart.totalPaise,
        priceChecksum: cart.priceChecksum,
        notes: "Concurrent burst",
      },
      extraHeaders: { "Idempotency-Key": "burst-idemp-key-1" },
      jar: jarA,
    }),
  ]);

  for (const res of [r1, r2, r3]) {
    assert.ok([200, 201].includes(res.response.status));
  }

  const createdOrdersCount = (await Order.countDocuments({})) - ordersBefore;
  assert.equal(createdOrdersCount, 1);

  assert.equal(r1.data.data.order.id, r2.data.data.order.id);
  assert.equal(r2.data.data.order.id, r3.data.data.order.id);

  // Only ONE reservation (120 eggs) recorded
  const invAfter = await InventoryItem.findById(itemA._id).lean();
  assert.equal(invAfter.availableBaseEggs, invBefore.availableBaseEggs - 120);
  assert.equal(invAfter.reservedBaseEggs, invBefore.reservedBaseEggs + 120);

  const movs = await InventoryMovement.find({
    referenceType: "ORDER",
    referenceId: r1.data.data.order.id,
    movementType: INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION,
  }).lean();
  assert.equal(movs.length, 1);
});

test("26. Failed transaction retry with the same idempotency key recovers cleanly without duplicate side effects", async () => {
  await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: itemA._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  const cart = (await requestJson("/api/shopkeeper/cart", { jar: jarA })).data
    .data.cart;

  const invBefore = await InventoryItem.findById(itemA._id).lean();

  // First attempt aborts inside transaction before commit
  await assert.rejects(
    checkoutCart({
      linkedShop: shopA,
      actingUser: shopkeeperA,
      payload: {
        expectedTotalPaise: cart.totalPaise,
        priceChecksum: cart.priceChecksum,
        notes: "Retry after transient failure",
      },
      idempotencyKey: "tx-retry-key-1",
      beforeCommitHook: () => {
        throw new Error("Simulated network drop before commit");
      },
    }),
    /Simulated network drop/
  );

  // Nothing persisted for tx-retry-key-1
  assert.equal(
    await Order.countDocuments({ idempotencyKey: "tx-retry-key-1" }),
    0
  );

  // Retrying with the EXACT same idempotencyKey via HTTP now succeeds cleanly
  const retryRes = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: cart.totalPaise,
      priceChecksum: cart.priceChecksum,
      notes: "Retry after transient failure",
    },
    extraHeaders: { "Idempotency-Key": "tx-retry-key-1" },
    jar: jarA,
  });
  assert.equal(retryRes.response.status, 201);
  assert.equal(retryRes.data.data.idempotentReplay, false);

  const invAfter = await InventoryItem.findById(itemA._id).lean();
  assert.equal(invAfter.availableBaseEggs, invBefore.availableBaseEggs - 30);
  assert.equal(invAfter.reservedBaseEggs, invBefore.reservedBaseEggs + 30);
});
