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
  "green_valley_eggs_test_s3_resv"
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
const { expireOrderById } = await import(
  "../src/services/orderExpiryService.js"
);
const { releaseStockForOrder, runTransaction } = await import(
  "../src/services/inventoryService.js"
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
let shopkeeperA;
let shopkeeperB;
let jarAdmin = {};
let jarA = {};
let jarB = {};
let scarceItem;
let dualRaceItem;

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

const createShopAndKeeper = async ({
  shopName,
  phone,
  email,
  userPhone,
  password,
}) => {
  const shop = await Shop.create({
    shopName,
    ownerName: `${shopName} Owner`,
    phone,
    address: "99 Reserve St",
    city: "Bengaluru",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });
  const user = await User.create({
    fullName: `${shopName} User`,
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
    Cart.init(),
    Order.init(),
    Counter.init(),
  ]);

  const pw = "ResvTestPass!123";

  adminUser = await User.create({
    fullName: "Resv Admin",
    email: "resv.admin@example.com",
    phone: "+919720000001",
    password: pw,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  ({ shop: shopA, user: shopkeeperA } = await createShopAndKeeper({
    shopName: "Resv Alpha Shop",
    phone: "+919720000101",
    email: "resv.shop.a@example.com",
    userPhone: "+919720000201",
    password: pw,
  }));

  ({ shop: shopB, user: shopkeeperB } = await createShopAndKeeper({
    shopName: "Resv Beta Shop",
    phone: "+919720000102",
    email: "resv.shop.b@example.com",
    userPhone: "+919720000202",
    password: pw,
  }));

  const category = await ProductCategory.create({
    name: "Concurrency Eggs",
    eggTypeKey: "conc_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };

  // 180 eggs total (6 trays), cap will be floor((180-1)/30)*30 = 150 eggs (5 trays)
  scarceItem = await InventoryItem.create({
    itemName: "Scarce Duck Eggs",
    normalizedName: "scarce duck eggs",
    eggType: "SCARCE_DUCK",
    grade: "A",
    sku: "RESV-SCARCE-01",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 300,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 180,
    reservedBaseEggs: 0,
    availableBaseEggs: 180,
    minimumStockBaseEggs: 30,
    minimumStockConfig: { inputQuantity: 1, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 900,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  dualRaceItem = await InventoryItem.create({
    itemName: "Race Lifecycle Eggs",
    normalizedName: "race lifecycle eggs",
    eggType: "RACE_WHITE",
    grade: "A",
    sku: "RESV-RACE-01",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 900,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 1000,
    reservedBaseEggs: 0,
    availableBaseEggs: 1000,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  jarAdmin = await loginUser("resv.admin@example.com", pw);
  jarA = await loginUser("resv.shop.a@example.com", pw);
  jarB = await loginUser("resv.shop.b@example.com", pw);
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

test("19. Concurrent checkouts against limited stock cannot oversell and preserve inventory invariants", async () => {
  // Both Shop A and Shop B prepare carts with 4 TRAYS (120 eggs each, 240 total > 180 stock!)
  const cartARes = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: scarceItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 4,
    },
    jar: jarA,
  });
  assert.equal(cartARes.response.status, 200);
  const cartA = cartARes.data.data.cart;

  const cartBRes = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: scarceItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 4,
    },
    jar: jarB,
  });
  assert.equal(cartBRes.response.status, 200);
  const cartB = cartBRes.data.data.cart;

  const [resA, resB] = await Promise.all([
    requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cartA.totalPaise,
        priceChecksum: cartA.priceChecksum,
      },
      extraHeaders: { "Idempotency-Key": "conc-race-a" },
      jar: jarA,
    }),
    requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cartB.totalPaise,
        priceChecksum: cartB.priceChecksum,
      },
      extraHeaders: { "Idempotency-Key": "conc-race-b" },
      jar: jarB,
    }),
  ]);

  const statuses = [resA.response.status, resB.response.status].sort(
    (a, b) => a - b
  );
  assert.equal(statuses[0], 201, "Exactly one concurrent checkout succeeds");
  assert.ok(
    [400, 409].includes(statuses[1]),
    `Losing checkout rejected safely (got ${statuses[1]})`
  );

  const itemAfter = await InventoryItem.findById(scarceItem._id).lean();
  assert.equal(itemAfter.availableBaseEggs, 60);
  assert.equal(itemAfter.reservedBaseEggs, 120);
  assert.equal(
    itemAfter.availableBaseEggs + itemAfter.reservedBaseEggs,
    itemAfter.totalBaseEggs
  );
  assert.equal(await Order.countDocuments({}), 1);
});

test("34. Concurrent admin approve and reject on the same order stay consistent without double reservation or double release", async () => {
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: jarA });
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: jarB });
  const cA = (
    await requestJson("/api/shopkeeper/cart/items", {
      method: "POST",
      body: {
        inventoryItemId: dualRaceItem._id.toString(),
        unit: INVENTORY_UNITS.TRAYS,
        quantity: 2,
      },
      jar: jarA,
    })
  ).data.data.cart;

  const order = (
    await requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cA.totalPaise,
        priceChecksum: cA.priceChecksum,
      },
      jar: jarA,
    })
  ).data.data.order;

  const [appRes, rejRes] = await Promise.all([
    requestJson(`/api/admin/orders/${order.id}/approve`, {
      method: "PATCH",
      body: { adminNotes: "Race approve" },
      jar: jarAdmin,
    }),
    requestJson(`/api/admin/orders/${order.id}/reject`, {
      method: "PATCH",
      body: { rejectionReason: "Race reject", adminNotes: "Concurrent test" },
      jar: jarAdmin,
    }),
  ]);

  const statuses = [appRes.response.status, rejRes.response.status].sort(
    (a, b) => a - b
  );
  assert.equal(statuses[0], 200);
  assert.equal(statuses[1], 409);

  const finalOrder = await Order.findById(order.id).lean();
  const inv = await InventoryItem.findById(dualRaceItem._id).lean();
  assert.equal(inv.availableBaseEggs + inv.reservedBaseEggs, inv.totalBaseEggs);

  if (finalOrder.orderStatus === ORDER_STATUSES.APPROVED) {
    assert.equal(
      finalOrder.reservationStatus,
      ORDER_RESERVATION_STATUSES.RESERVED
    );
    assert.equal(inv.availableBaseEggs, 940);
    assert.equal(inv.reservedBaseEggs, 60);
  } else {
    assert.equal(finalOrder.orderStatus, ORDER_STATUSES.REJECTED);
    assert.equal(
      finalOrder.reservationStatus,
      ORDER_RESERVATION_STATUSES.RELEASED
    );
    assert.equal(inv.availableBaseEggs, 1000);
    assert.equal(inv.reservedBaseEggs, 0);
  }
});

test("33 & defensive double-release prevention. Concurrent expiry vs cancel releases stock at most once, and duplicate direct release throws conflict", async () => {
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: jarB });
  const cB = (
    await requestJson("/api/shopkeeper/cart/items", {
      method: "POST",
      body: {
        inventoryItemId: dualRaceItem._id.toString(),
        unit: INVENTORY_UNITS.TRAYS,
        quantity: 3,
      },
      jar: jarB,
    })
  ).data.data.cart;

  const order = (
    await requestJson("/api/shopkeeper/cart/checkout", {
      method: "POST",
      body: {
        expectedTotalPaise: cB.totalPaise,
        priceChecksum: cB.priceChecksum,
      },
      jar: jarB,
    })
  ).data.data.order;

  const invBeforeRace = await InventoryItem.findById(dualRaceItem._id).lean();

  // Force reviewDeadline into the past to race expiry & cancel simultaneously
  await Order.updateOne(
    { _id: order.id },
    { $set: { reviewDeadline: new Date(Date.now() - 60_000) } }
  );

  const [expResult, cancelHttp] = await Promise.all([
    expireOrderById({ orderId: order.id, source: "EXPIRY_RACE_TEST" }),
    requestJson(`/api/shopkeeper/orders/${order.id}/cancel`, {
      method: "POST",
      body: { reason: "Late cancel race" },
      jar: jarB,
    }),
  ]);

  const reloaded = await Order.findById(order.id).lean();
  assert.equal(reloaded.orderStatus, ORDER_STATUSES.EXPIRED);
  assert.equal(reloaded.reservationStatus, ORDER_RESERVATION_STATUSES.RELEASED);
  assert.equal(cancelHttp.response.status, 409);
  assert.equal(cancelHttp.data.error.code, "ORDER_EXPIRED");
  // Wait: confirm expiry either succeeded in expResult or via cancel's expiry guard (exactly ONCE total!)
  assert.equal(typeof expResult.expired, "boolean");

  const invAfterRace = await InventoryItem.findById(dualRaceItem._id).lean();
  assert.equal(
    invAfterRace.availableBaseEggs,
    invBeforeRace.availableBaseEggs + 90
  );
  assert.equal(
    invAfterRace.reservedBaseEggs,
    invBeforeRace.reservedBaseEggs - 90
  );
  assert.equal(
    invAfterRace.availableBaseEggs + invAfterRace.reservedBaseEggs,
    invAfterRace.totalBaseEggs
  );

  const releaseMovements = await InventoryMovement.find({
    referenceType: "ORDER",
    referenceId: order.id,
    movementType: {
      $in: [
        INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE,
        INVENTORY_MOVEMENT_TYPES.ORDER_REJECTION_RELEASE,
        INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
      ],
    },
  }).lean();
  assert.equal(releaseMovements.length, 1);

  // Defensive direct call to releaseStockForOrder refuses double release
  await assert.rejects(
    runTransaction(async (session) => {
      await releaseStockForOrder({
        orderItems: reloaded.items,
        orderId: reloaded._id,
        orderReference: reloaded.orderReference,
        movementType: INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE,
        reason: "Duplicate release attempt",
        actingUserId: adminUser._id,
        session,
      });
    }),
    (err) => err.code === "DUPLICATE_INVENTORY_MOVEMENT"
  );
});
