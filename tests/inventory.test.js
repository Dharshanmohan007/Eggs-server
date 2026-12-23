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
  "green_valley_eggs_test_inventory"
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
const InventoryItem = (await import("../src/models/InventoryItem.js")).default;
const InventoryMovement = (await import("../src/models/InventoryMovement.js"))
  .default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { applyStockMutation } = await import("../src/services/inventoryService.js");
const { ACCOUNT_STATUSES, APPROVAL_STATUSES, ROLES } = await import(
  "../src/constants/auth.js"
);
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
let driverJar = {};
let whiteEggsId = "";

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

const requestJson = async (path, { method = "GET", body, jar = {} } = {}) => {
  const headers = { Origin: "http://localhost:5173" };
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

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    InventoryItem.init(),
    InventoryMovement.init(),
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const [admin] = await User.create([
    {
      fullName: "Inventory Admin",
      email: "inv.admin@example.com",
      phone: "+919730000001",
      password: "Admin!Password2026",
      role: ROLES.SUPER_ADMIN,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
    {
      fullName: "Inventory Driver",
      email: "inv.driver@example.com",
      phone: "+919730000002",
      password: "Driver!Password2026",
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      mustChangePassword: false,
    },
  ]);

  adminUser = admin;

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: { email: "inv.admin@example.com", password: "Admin!Password2026" },
    })
  ).jar;

  driverJar = (
    await requestJson("/api/auth/login", {
      method: "POST",
      body: {
        email: "inv.driver@example.com",
        password: "Driver!Password2026",
      },
    })
  ).jar;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
});

test("1. Product creation with configurable ratios and opening stock converts to canonical base eggs", async () => {
  const res = await requestJson("/api/inventory", {
    method: "POST",
    jar: adminJar,
    body: {
      itemName: "White Eggs (Large)",
      eggType: "White",
      grade: "Large",
      packagingConfig: {
        eggsPerTray: 30,
        traysPerBox: 7,
        traysPerRack: 10,
      },
      minimumStockInputQuantity: 5,
      minimumStockInputUnit: "TRAYS",
      openingStock: {
        quantity: 2,
        unit: "BOXES",
        reason: "Morning warehouse opening stock",
      },
      idempotencyKey: "opening-white-eggs-01",
    },
  });

  assert.equal(res.response.status, 201);
  const { item } = res.data.data;
  whiteEggsId = item.id;

  // 2 boxes * (30 * 7 = 210 eggs/box) = 420 eggs
  assert.equal(item.totalBaseEggs, 420);
  assert.equal(item.availableBaseEggs, 420);
  assert.equal(item.reservedBaseEggs, 0);
  // 5 trays * 30 = 150 eggs minimum threshold
  assert.equal(item.minimumStockBaseEggs, 150);
  assert.equal(item.isLowStock, false);

  // Create second independent product with different custom packaging ratios
  const countryRes = await requestJson("/api/inventory", {
    method: "POST",
    jar: adminJar,
    body: {
      itemName: "Country Eggs (Medium)",
      eggType: "Country",
      grade: "Medium",
      packagingConfig: {
        eggsPerTray: 12,
        traysPerBox: 4,
        traysPerRack: 5,
      },
      minimumStockInputQuantity: 1,
      minimumStockInputUnit: "RACKS",
      openingStock: {
        quantity: 1,
        unit: "RACKS",
        reason: "Initial country egg intake",
      },
    },
  });
  assert.equal(countryRes.response.status, 201);
  // 1 rack * (12 * 5 = 60 eggs/rack) = 60 eggs
  assert.equal(countryRes.data.data.item.totalBaseEggs, 60);
  assert.equal(countryRes.data.data.item.minimumStockBaseEggs, 60);
  assert.equal(countryRes.data.data.item.isLowStock, true);
});

test("2. Stock-in and adjustment across racks/trays/individual eggs maintain exact movement snapshots and trigger low-stock alert", async () => {
  // Add 1 rack = 300 eggs -> 420 + 300 = 720
  const stockInRes = await requestJson(`/api/inventory/${whiteEggsId}/stock-in`, {
    method: "POST",
    jar: adminJar,
    body: {
      quantity: 1,
      unit: "RACKS",
      reasonCategory: "SUPPLIER_RECEIPT",
      reason: "Farm delivery batch #101",
      idempotencyKey: "stockin-rack-001",
    },
  });
  assert.equal(stockInRes.response.status, 200);
  assert.equal(stockInRes.data.data.item.totalBaseEggs, 720);
  assert.equal(stockInRes.data.data.movement.conversionFactorUsed, 300);

  // Duplicate idempotencyKey rejected cleanly
  const dupRes = await requestJson(`/api/inventory/${whiteEggsId}/stock-in`, {
    method: "POST",
    jar: adminJar,
    body: {
      quantity: 1,
      unit: "RACKS",
      reasonCategory: "SUPPLIER_RECEIPT",
      reason: "Farm delivery batch #101",
      idempotencyKey: "stockin-rack-001",
    },
  });
  assert.equal(dupRes.response.status, 409);
  assert.equal(dupRes.data.error.code, "DUPLICATE_REQUEST");

  // Deduct 20 trays = 600 eggs -> 720 - 600 = 120 eggs (below 150 minimum threshold)
  const adjustDown = await requestJson(`/api/inventory/${whiteEggsId}/adjust`, {
    method: "POST",
    jar: adminJar,
    body: {
      direction: "DECREASE",
      quantity: 20,
      unit: "TRAYS",
      reasonCategory: "BREAKAGE_DAMAGE",
      reason: "Handling damage audit",
      idempotencyKey: "adjust-down-001",
    },
  });
  assert.equal(adjustDown.response.status, 200);
  assert.equal(adjustDown.data.data.item.availableBaseEggs, 120);
  assert.equal(adjustDown.data.data.item.isLowStock, true);

  // Confirm LOW_STOCK notification was created
  const lowNotifs = await Notification.find({
    type: "LOW_STOCK",
    relatedEntityId: whiteEggsId,
  });
  assert.ok(lowNotifs.length >= 1);
});

test("3. Negative stock and direct stock quantity PATCH overwrites are strictly blocked", async () => {
  // Attempt to deduct 5 trays (150 eggs) when only 120 eggs available
  const negRes = await requestJson(`/api/inventory/${whiteEggsId}/adjust`, {
    method: "POST",
    jar: adminJar,
    body: {
      direction: "DECREASE",
      quantity: 5,
      unit: "TRAYS",
      reasonCategory: "COUNT_CORRECTION",
      reason: "Invalid over-deduction test",
    },
  });
  assert.equal(negRes.response.status, 400);
  assert.equal(negRes.data.error.code, "NEGATIVE_STOCK_NOT_ALLOWED");

  // Attempt direct stock overwrite via PATCH
  const directPatch = await requestJson(`/api/inventory/${whiteEggsId}`, {
    method: "PATCH",
    jar: adminJar,
    body: {
      totalBaseEggs: 9999,
    },
  });
  assert.equal(directPatch.response.status, 400);
  assert.equal(directPatch.data.error.code, "VALIDATION_ERROR");

  // Confirm balance unchanged at 120 eggs
  const detail = await requestJson(`/api/inventory/${whiteEggsId}`, {
    jar: adminJar,
  });
  assert.equal(detail.data.data.item.totalBaseEggs, 120);
});

test("4. Updating packaging ratios never retroactively alters existing stock or historical movement snapshots", async () => {
  // Change eggsPerTray from 30 -> 24
  const patchRes = await requestJson(`/api/inventory/${whiteEggsId}`, {
    method: "PATCH",
    jar: adminJar,
    body: {
      packagingConfig: {
        eggsPerTray: 24,
        traysPerBox: 7,
        traysPerRack: 10,
      },
    },
  });
  assert.equal(patchRes.response.status, 200);
  assert.equal(patchRes.data.data.item.totalBaseEggs, 120);
  assert.equal(patchRes.data.data.item.packagingConfig.eggsPerTray, 24);

  // Add 1 tray using NEW ratio (24 eggs) -> 120 + 24 = 144
  const newStockIn = await requestJson(
    `/api/inventory/${whiteEggsId}/stock-in`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        quantity: 1,
        unit: "TRAYS",
        reasonCategory: "PRODUCTION_INFLOW",
        reason: "New 24-egg tray intake",
      },
    }
  );
  assert.equal(newStockIn.response.status, 200);
  assert.equal(newStockIn.data.data.item.totalBaseEggs, 144);
  assert.equal(newStockIn.data.data.movement.conversionFactorUsed, 24);

  // Historical movements still retain their original conversion snapshots (30, 210, 300)
  const movementsRes = await requestJson(
    `/api/inventory/${whiteEggsId}/movements`,
    { jar: adminJar }
  );
  assert.equal(movementsRes.response.status, 200);
  const factors = movementsRes.data.data.map((m) => m.conversionFactorUsed);
  assert.ok(factors.includes(24));
  assert.ok(factors.includes(30));
  assert.ok(factors.includes(300));
  assert.ok(factors.includes(210));
});

test("5. Failed MongoDB transaction rolls back both inventory balance and movement records atomically", async () => {
  const beforeItem = await InventoryItem.findById(whiteEggsId).lean();
  const beforeMovementCount = await InventoryMovement.countDocuments({
    inventoryItem: whiteEggsId,
  });

  await assert.rejects(
    () =>
      applyStockMutation({
        itemId: whiteEggsId,
        movementType: INVENTORY_MOVEMENT_TYPES.STOCK_IN,
        direction: ADJUSTMENT_DIRECTIONS.INCREASE,
        quantity: 5,
        unit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        reasonCategory: REASON_CATEGORIES.OTHER,
        reason: "Simulated mid-transaction failure",
        actingUser: adminUser,
        beforeCommitHook: async () => {
          throw new Error("Simulated failure before commit");
        },
      }),
    /Simulated failure before commit/
  );

  const afterItem = await InventoryItem.findById(whiteEggsId).lean();
  const afterMovementCount = await InventoryMovement.countDocuments({
    inventoryItem: whiteEggsId,
  });

  assert.equal(afterItem.totalBaseEggs, beforeItem.totalBaseEggs);
  assert.equal(afterItem.availableBaseEggs, beforeItem.availableBaseEggs);
  assert.equal(afterMovementCount, beforeMovementCount);
});

test("6. DELIVERY_PERSONNEL cannot access warehouse inventory endpoints", async () => {
  const listBlocked = await requestJson("/api/inventory", { jar: driverJar });
  assert.equal(listBlocked.response.status, 403);

  const stockInBlocked = await requestJson(
    `/api/inventory/${whiteEggsId}/stock-in`,
    {
      method: "POST",
      jar: driverJar,
      body: {
        quantity: 1,
        unit: "TRAYS",
        reason: "Unauthorized attempt",
      },
    }
  );
  assert.equal(stockInBlocked.response.status, 403);
});

test("7. Concurrent stock updates preserve totalBaseEggs invariant and bidirectional pack equivalents", async () => {
  const beforeRes = await requestJson(`/api/inventory/${whiteEggsId}`, {
    jar: adminJar,
  });
  const startingEggs = beforeRes.data.data.item.totalBaseEggs;

  // Fire 2 concurrent stock additions with distinct idempotency keys
  const [r1, r2] = await Promise.all([
    requestJson(`/api/inventory/${whiteEggsId}/stock-in`, {
      method: "POST",
      jar: adminJar,
      body: {
        quantity: 1,
        unit: "TRAYS",
        reasonCategory: "SUPPLIER_RECEIPT",
        reason: "Concurrent delivery A",
        idempotencyKey: "concurrent-a-001",
      },
    }),
    requestJson(`/api/inventory/${whiteEggsId}/stock-in`, {
      method: "POST",
      jar: adminJar,
      body: {
        quantity: 10,
        unit: "INDIVIDUAL_EGGS",
        reasonCategory: "SUPPLIER_RECEIPT",
        reason: "Concurrent delivery B",
        idempotencyKey: "concurrent-b-002",
      },
    }),
  ]);

  // Every response must be either 200 (committed) or 409 (cleanly serialized conflict, never 500)
  for (const res of [r1, r2]) {
    assert.ok(
      res.response.status === 200 || res.response.status === 409,
      `Expected 200 or 409, got ${res.response.status}`
    );
  }

  const afterRes = await requestJson(`/api/inventory/${whiteEggsId}`, {
    jar: adminJar,
  });
  const item = afterRes.data.data.item;

  let expectedDelta = 0;
  if (r1.response.status === 200) expectedDelta += 24;
  if (r2.response.status === 200) expectedDelta += 10;

  assert.equal(item.totalBaseEggs, startingEggs + expectedDelta);
  assert.equal(
    item.availableBaseEggs + item.reservedBaseEggs,
    item.totalBaseEggs
  );

  // Bidirectional equivalent conversion check (current config: 24 eggs/tray, 7 trays/box, 10 trays/rack)
  assert.equal(
    item.equivalents.available.individualEggs,
    item.availableBaseEggs
  );
  assert.equal(
    item.equivalents.available.fullTrays,
    Math.floor(item.availableBaseEggs / 24)
  );
  assert.equal(
    item.equivalents.available.fullBoxes,
    Math.floor(item.availableBaseEggs / (24 * 7))
  );
  assert.equal(
    item.equivalents.available.fullRacks,
    Math.floor(item.availableBaseEggs / (24 * 10))
  );
});
