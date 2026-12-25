import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { PassThrough } from "node:stream";
import dotenv from "dotenv";
import pino from "pino";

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
  "green_valley_eggs_test_phase11_catalog"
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
const ProductCategory = (await import("../src/models/ProductCategory.js")).default;
const InventoryItem = (await import("../src/models/InventoryItem.js")).default;
const ProductPriceHistory = (
  await import("../src/models/ProductPriceHistory.js")
).default;
const ShopCatalogOverride = (
  await import("../src/models/ShopCatalogOverride.js")
).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const { updateCatalogItemPrice } = await import("../src/services/catalogService.js");
const { migratePhase11CatalogIndexes } = await import(
  "../src/migrations/phase11OrderCatalogIndexes.js"
);
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  CATALOG_PRICE_SOURCES,
  STOCK_AVAILABILITY_STATUSES,
} = await import("../src/constants/catalog.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");
const { SHOP_STATUSES } = await import("../src/models/Shop.js");

let server;
let baseUrl;

let adminUser;
let driverUser;
let shopA;
let shopB;
let shopInactive;

let adminJar = {};
let driverJar = {};
let shopAJar = {};
let shopBJar = {};
let shopInactiveJar = {};

let catWhiteId;
let catBrownId;
let whiteLargeId;
let brownMediumId;
let unpricedCountryId;
let inactiveDuckId;

const parseSetCookies = (response, existingJar = {}) => {
  const jar = { ...existingJar };
  const rawList =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const cookieStr of rawList) {
    const [pair] = cookieStr.split(";");
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) {
      jar[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
    }
  }
  return jar;
};

const requestJson = async (path, { method = "GET", body, jar = {} } = {}) => {
  const headers = { Origin: "http://localhost:5173" };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const cookieHeader = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }
  if (method !== "GET" && jar.gve_csrf) {
    headers["X-CSRF-Token"] = jar.gve_csrf;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  return { response, data, jar: parseSetCookies(response, jar) };
};

const loginAs = async (email, password) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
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
    ProductPriceHistory.init(),
    ShopCatalogOverride.init(),
    AuditLog.init(),
    RefreshToken.init(),
  ]);

  const adminPass = "P11Admin!2026#";
  const driverPass = "P11Driver!2026#";
  const shopPass = "P11Shop!2026#";

  adminUser = await User.create({
    fullName: "Phase11 Catalog Admin",
    email: "p11.admin@example.com",
    phone: "+919810000001",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverUser = await User.create({
    fullName: "Phase11 Driver",
    email: "p11.driver@example.com",
    phone: "+919810000002",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  [shopA, shopB, shopInactive] = await Shop.create([
    {
      shopName: "Fresh Mart Phase11",
      ownerName: "Owner A",
      phone: "+919810000011",
      address: "100 Main Road",
      city: "Bengaluru",
      status: SHOP_STATUSES.ACTIVE,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
    {
      shopName: "Sunrise Grocers Phase11",
      ownerName: "Owner B",
      phone: "+919810000012",
      address: "200 Park Avenue",
      city: "Bengaluru",
      status: SHOP_STATUSES.ACTIVE,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
    {
      shopName: "Paused Shop Phase11",
      ownerName: "Owner C",
      phone: "+919810000013",
      address: "300 Side Street",
      city: "Bengaluru",
      status: SHOP_STATUSES.INACTIVE,
      deactivatedAt: new Date(),
      deactivatedBy: adminUser._id,
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    },
  ]);

  const [skA, skB, skInactive] = await User.create([
    {
      fullName: "Shopkeeper A",
      email: "p11.ska@example.com",
      phone: "+919810000021",
      password: shopPass,
      role: ROLES.SHOPKEEPER,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      linkedShop: shopA._id,
      activationPending: false,
      activatedAt: new Date(),
      mustChangePassword: false,
    },
    {
      fullName: "Shopkeeper B",
      email: "p11.skb@example.com",
      phone: "+919810000022",
      password: shopPass,
      role: ROLES.SHOPKEEPER,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      linkedShop: shopB._id,
      activationPending: false,
      activatedAt: new Date(),
      mustChangePassword: false,
    },
    {
      fullName: "Shopkeeper Inactive",
      email: "p11.skinactive@example.com",
      phone: "+919810000023",
      password: shopPass,
      role: ROLES.SHOPKEEPER,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      linkedShop: shopInactive._id,
      activationPending: false,
      activatedAt: new Date(),
      mustChangePassword: false,
    },
  ]);

  await Promise.all([
    Shop.updateOne({ _id: shopA._id }, { $set: { ownerUser: skA._id } }),
    Shop.updateOne({ _id: shopB._id }, { $set: { ownerUser: skB._id } }),
    Shop.updateOne({ _id: shopInactive._id }, { $set: { ownerUser: skInactive._id } }),
  ]);

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = await loginAs(adminUser.email, adminPass);
  driverJar = await loginAs(driverUser.email, driverPass);
  shopAJar = await loginAs(skA.email, shopPass);
  shopBJar = await loginAs(skB.email, shopPass);
  shopInactiveJar = await loginAs(skInactive.email, shopPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await disconnectDatabase();
});

test("1-3. Category creation, validation, duplicate eggTypeKey rejection, and activation/deactivation", async () => {
  const createWhite = await requestJson("/api/catalog/categories", {
    method: "POST",
    jar: adminJar,
    body: {
      name: "White Eggs",
      eggTypeKey: "WHITE",
      description: "Classic farm white eggs",
      displayOrder: 1,
    },
  });
  assert.equal(createWhite.response.status, 201);
  assert.equal(createWhite.data.data.category.eggTypeKey, "white");
  catWhiteId = createWhite.data.data.category.id;

  const createBrown = await requestJson("/api/catalog/categories", {
    method: "POST",
    jar: adminJar,
    body: {
      name: "Brown Eggs",
      eggTypeKey: "brown",
      description: "Organic brown shell eggs",
      displayOrder: 2,
    },
  });
  assert.equal(createBrown.response.status, 201);
  catBrownId = createBrown.data.data.category.id;

  // Invalid short name rejected
  const invalidCat = await requestJson("/api/catalog/categories", {
    method: "POST",
    jar: adminJar,
    body: {
      name: "A",
      eggTypeKey: "x",
    },
  });
  assert.equal(invalidCat.response.status, 400);
  assert.equal(invalidCat.data.error.code, "VALIDATION_ERROR");

  // Duplicate eggTypeKey rejected (case-insensitive)
  const dupKey = await requestJson("/api/catalog/categories", {
    method: "POST",
    jar: adminJar,
    body: {
      name: "Different Category Name",
      eggTypeKey: "White",
    },
  });
  assert.equal(dupKey.response.status, 409);
  assert.equal(dupKey.data.error.code, "DUPLICATE_CATEGORY");

  // Create products via /api/inventory (testing initial price history & catalog fields)
  const createP1 = await requestJson("/api/inventory", {
    method: "POST",
    jar: adminJar,
    body: {
      itemName: "Farm White Large",
      eggType: "White",
      grade: "Large",
      packagingConfig: { eggsPerTray: 30, traysPerBox: 6, traysPerRack: 10 },
      minimumStockInputQuantity: 11,
      minimumStockInputUnit: INVENTORY_UNITS.TRAYS, // 330 base eggs (+33 non-round -> 333 tested below)
      pricePerEggPaise: 650,
      openingStock: {
        quantity: 1473, // distinctive non-round totalBaseEggs
        unit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        reason: "Opening stock white",
      },
    },
  });
  assert.equal(createP1.response.status, 201);
  whiteLargeId = createP1.data.data.item.id;

  // Set distinctive reservedBaseEggs (186) & minimumStockBaseEggs (333) for leakage tests
  await InventoryItem.updateOne(
    { _id: whiteLargeId },
    {
      $set: {
        reservedBaseEggs: 186,
        availableBaseEggs: 1287, // 1473 - 186 = 1287
        minimumStockBaseEggs: 333,
      },
    }
  );

  const createP2 = await requestJson("/api/inventory", {
    method: "POST",
    jar: adminJar,
    body: {
      itemName: "Organic Brown Medium",
      eggType: "Brown",
      grade: "Medium",
      packagingConfig: { eggsPerTray: 30, traysPerBox: 6, traysPerRack: 10 },
      minimumStockInputQuantity: 10,
      minimumStockInputUnit: INVENTORY_UNITS.TRAYS, // 300 eggs
      pricePerEggPaise: 850,
      openingStock: {
        quantity: 9, // 270 eggs <= 300 minimum -> LOW_STOCK
        unit: INVENTORY_UNITS.TRAYS,
        reason: "Opening stock brown",
      },
    },
  });
  assert.equal(createP2.response.status, 201);
  brownMediumId = createP2.data.data.item.id;

  const createUnpriced = await requestJson("/api/inventory", {
    method: "POST",
    jar: adminJar,
    body: {
      itemName: "Country Eggs Unpriced",
      eggType: "Country",
      packagingConfig: { eggsPerTray: 12, traysPerBox: 5, traysPerRack: 10 },
      minimumStockInputQuantity: 5,
      minimumStockInputUnit: INVENTORY_UNITS.TRAYS,
      pricePerEggPaise: null,
      openingStock: {
        quantity: 20,
        unit: INVENTORY_UNITS.TRAYS,
        reason: "Opening stock unpriced",
      },
    },
  });
  assert.equal(createUnpriced.response.status, 201);
  unpricedCountryId = createUnpriced.data.data.item.id;

  const createInactive = await requestJson("/api/inventory", {
    method: "POST",
    jar: adminJar,
    body: {
      itemName: "Duck Eggs Inactive",
      eggType: "Duck",
      packagingConfig: { eggsPerTray: 30, traysPerBox: 6, traysPerRack: 10 },
      minimumStockInputQuantity: 2,
      minimumStockInputUnit: INVENTORY_UNITS.TRAYS,
      pricePerEggPaise: 1000,
      openingStock: {
        quantity: 10,
        unit: INVENTORY_UNITS.TRAYS,
        reason: "Opening stock duck",
      },
    },
  });
  assert.equal(createInactive.response.status, 201);
  inactiveDuckId = createInactive.data.data.item.id;

  // Link categories & set SKUs
  assert.equal(
    (
      await requestJson(`/api/catalog/items/${whiteLargeId}/config`, {
        method: "PATCH",
        jar: adminJar,
        body: {
          category: catWhiteId,
          sku: "GVE-WHT-L",
          catalogDescription: "Fresh white large eggs",
          allowedOrderUnits: [
            INVENTORY_UNITS.INDIVIDUAL_EGGS,
            INVENTORY_UNITS.TRAYS,
            INVENTORY_UNITS.BOXES,
            INVENTORY_UNITS.RACKS,
          ],
          minOrderQuantity: 1,
          minOrderUnit: INVENTORY_UNITS.TRAYS,
          maxOrderBaseEggs: 900,
          displayOrder: 1,
        },
      })
    ).response.status,
    200
  );

  assert.equal(
    (
      await requestJson(`/api/catalog/items/${brownMediumId}/config`, {
        method: "PATCH",
        jar: adminJar,
        body: {
          category: catBrownId,
          sku: "GVE-BRN-M",
          catalogDescription: "Nutrient-rich brown eggs",
          allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
          minOrderQuantity: 1,
          minOrderUnit: INVENTORY_UNITS.TRAYS,
          displayOrder: 2,
        },
      })
    ).response.status,
    200
  );

  assert.equal(
    (
      await requestJson(`/api/catalog/items/${inactiveDuckId}/config`, {
        method: "PATCH",
        jar: adminJar,
        body: { isActive: false },
      })
    ).response.status,
    200
  );

  // Deactivating Brown category hides Brown Medium from shopkeeper catalog
  const deactCat = await requestJson(`/api/catalog/categories/${catBrownId}`, {
    method: "PATCH",
    jar: adminJar,
    body: { isActive: false },
  });
  assert.equal(deactCat.response.status, 200);
  assert.equal(deactCat.data.data.category.isActive, false);

  const catalogDuringDeact = await requestJson("/api/shopkeeper/catalog", {
    jar: shopAJar,
  });
  assert.equal(catalogDuringDeact.response.status, 200);
  const idsDuringDeact = catalogDuringDeact.data.data.items.map((i) => i.id);
  assert.equal(idsDuringDeact.includes(brownMediumId), false);
  assert.equal(idsDuringDeact.includes(whiteLargeId), true);

  // Reactivate Brown category -> returns cleanly
  const reactCat = await requestJson(`/api/catalog/categories/${catBrownId}`, {
    method: "PATCH",
    jar: adminJar,
    body: { isActive: true },
  });
  assert.equal(reactCat.response.status, 200);

  const catalogAfterReact = await requestJson("/api/shopkeeper/catalog", {
    jar: shopAJar,
  });
  assert.equal(
    catalogAfterReact.data.data.items.some((i) => i.id === brownMediumId),
    true
  );
});

test("4-6. Catalog visibility, unpriced exclusion, and inactive inventory exclusion", async () => {
  // Unpriced and inactive inventory items are excluded from shop catalog list and detail
  const listRes = await requestJson("/api/shopkeeper/catalog", { jar: shopAJar });
  assert.equal(listRes.response.status, 200);
  const ids = listRes.data.data.items.map((i) => i.id);
  assert.equal(ids.includes(unpricedCountryId), false);
  assert.equal(ids.includes(inactiveDuckId), false);

  const unpricedDetail = await requestJson(
    `/api/shopkeeper/catalog/${unpricedCountryId}`,
    { jar: shopAJar }
  );
  assert.equal(unpricedDetail.response.status, 404);

  const inactiveDetail = await requestJson(
    `/api/shopkeeper/catalog/${inactiveDuckId}`,
    { jar: shopAJar }
  );
  assert.equal(inactiveDetail.response.status, 404);

  // Hide whiteLarge via catalogVisible: false -> excluded from shopkeeper catalog
  const hideRes = await requestJson(`/api/catalog/items/${whiteLargeId}/config`, {
    method: "PATCH",
    jar: adminJar,
    body: { catalogVisible: false },
  });
  assert.equal(hideRes.response.status, 200);

  const listHidden = await requestJson("/api/shopkeeper/catalog", {
    jar: shopAJar,
  });
  assert.equal(
    listHidden.data.data.items.some((i) => i.id === whiteLargeId),
    false
  );
  const hiddenDetail = await requestJson(
    `/api/shopkeeper/catalog/${whiteLargeId}`,
    { jar: shopAJar }
  );
  assert.equal(hiddenDetail.response.status, 404);

  // Restore catalogVisible: true
  const showRes = await requestJson(`/api/catalog/items/${whiteLargeId}/config`, {
    method: "PATCH",
    jar: adminJar,
    body: { catalogVisible: true },
  });
  assert.equal(showRes.response.status, 200);
});

test("7-8. Allowed packaging unit validation and minimum/maximum quantity bounds validation", async () => {
  // Duplicate units rejected
  const dupUnits = await requestJson(
    `/api/catalog/items/${whiteLargeId}/config`,
    {
      method: "PATCH",
      jar: adminJar,
      body: {
        allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.TRAYS],
      },
    }
  );
  assert.equal(dupUnits.response.status, 400);

  // minOrderUnit not in allowedOrderUnits rejected
  const badMinUnit = await requestJson(
    `/api/catalog/items/${brownMediumId}/config`,
    {
      method: "PATCH",
      jar: adminJar,
      body: {
        allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
        minOrderUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      },
    }
  );
  assert.equal(badMinUnit.response.status, 400);
  assert.equal(badMinUnit.data.error.code, "INVALID_ORDER_UNIT_CONFIG");

  // maxOrderBaseEggs < minOrderBaseEggs rejected (1 tray = 30 eggs, max = 20)
  const badMaxBound = await requestJson(
    `/api/catalog/items/${whiteLargeId}/config`,
    {
      method: "PATCH",
      jar: adminJar,
      body: {
        minOrderQuantity: 1,
        minOrderUnit: INVENTORY_UNITS.TRAYS,
        maxOrderBaseEggs: 20,
      },
    }
  );
  assert.equal(badMaxBound.response.status, 400);
  assert.equal(badMaxBound.data.error.code, "INVALID_ORDER_QUANTITY_BOUNDS");

  // Non-integer price rejected
  const floatPrice = await requestJson(
    `/api/catalog/items/${whiteLargeId}/price`,
    {
      method: "PATCH",
      jar: adminJar,
      body: {
        pricePerEggPaise: 650.5,
        changeReason: "Invalid fractional paise",
      },
    }
  );
  assert.equal(floatPrice.response.status, 400);
});

test("9-11. Price history creation, append-only immutability, and transactional atomicity", async () => {
  // Missing changeReason rejected
  const noReason = await requestJson(
    `/api/catalog/items/${whiteLargeId}/price`,
    {
      method: "PATCH",
      jar: adminJar,
      body: { pricePerEggPaise: 700, changeReason: "ab" },
    }
  );
  assert.equal(noReason.response.status, 400);

  // Valid price update via /api/catalog/items/:id/price
  const update1 = await requestJson(
    `/api/catalog/items/${whiteLargeId}/price`,
    {
      method: "PATCH",
      jar: adminJar,
      body: {
        pricePerEggPaise: 700,
        changeReason: "Seasonal farm feed cost revision",
      },
    }
  );
  assert.equal(update1.response.status, 200);
  assert.equal(update1.data.data.item.pricePerEggPaise, 700);
  assert.equal(update1.data.data.priceHistory.previousPricePerEggPaise, 650);
  assert.equal(update1.data.data.priceHistory.newPricePerEggPaise, 700);
  assert.equal(update1.data.data.priceHistory.effectiveTo, null);

  // Update again -> previous entry effectiveTo is closed cleanly
  const update2 = await requestJson(
    `/api/catalog/items/${whiteLargeId}/price`,
    {
      method: "PATCH",
      jar: adminJar,
      body: {
        pricePerEggPaise: 720,
        changeReason: "Wholesale market rate update",
      },
    }
  );
  assert.equal(update2.response.status, 200);

  const histRes = await requestJson(
    `/api/inventory/${whiteLargeId}/price-history?globalOnly=true`,
    { jar: adminJar }
  );
  assert.equal(histRes.response.status, 200);
  assert.equal(histRes.data.data.length, 3); // Initial 650, then 700, then 720
  assert.equal(histRes.data.data[0].newPricePerEggPaise, 720);
  assert.equal(histRes.data.data[0].effectiveTo, null);
  assert.ok(histRes.data.data[1].effectiveTo);
  assert.ok(histRes.data.data[2].effectiveTo);

  // 10. Price history immutability guards
  const targetHistoryId = histRes.data.data[0].id;
  const histDoc = await ProductPriceHistory.findById(targetHistoryId);
  histDoc.newPricePerEggPaise = 9999;
  await assert.rejects(() => histDoc.save(), /append-only/);

  await assert.rejects(
    () =>
      ProductPriceHistory.updateOne(
        { _id: targetHistoryId },
        { $set: { changeReason: "Tampered reason" } }
      ),
    /append-only/
  );
  await assert.rejects(
    () =>
      ProductPriceHistory.findByIdAndUpdate(targetHistoryId, {
        $set: { newPricePerEggPaise: 1 },
      }),
    /append-only/
  );
  await assert.rejects(
    () => ProductPriceHistory.deleteOne({ _id: targetHistoryId }),
    /append-only/
  );
  await assert.rejects(
    () => ProductPriceHistory.findByIdAndDelete(targetHistoryId),
    /append-only/
  );

  // 11. Price update + history transactional rollback on failure
  const priceBeforeRollback = (
    await InventoryItem.findById(whiteLargeId).lean()
  ).pricePerEggPaise;
  const histCountBefore = await ProductPriceHistory.countDocuments({
    inventoryItem: whiteLargeId,
  });

  await assert.rejects(
    () =>
      updateCatalogItemPrice({
        itemId: whiteLargeId,
        pricePerEggPaise: 999,
        changeReason: "Simulated pre-commit rollback",
        actingUser: adminUser,
        beforeCommitHook: async () => {
          throw new Error("Simulated failure before commit");
        },
      }),
    /Simulated failure before commit/
  );

  const priceAfterRollback = (
    await InventoryItem.findById(whiteLargeId).lean()
  ).pricePerEggPaise;
  const histCountAfter = await ProductPriceHistory.countDocuments({
    inventoryItem: whiteLargeId,
  });
  assert.equal(priceAfterRollback, priceBeforeRollback);
  assert.equal(histCountAfter, histCountBefore);
});

test("12-14 & 18. Shop-specific visibility overrides, contract pricing, global fallback, and cross-shop isolation", async () => {
  // Set contract price 680 for Shop A on whiteLarge (global is 720) & hide brownMedium for Shop A
  const setContractA = await requestJson(
    `/api/catalog/shops/${shopA._id}/overrides/${whiteLargeId}`,
    {
      method: "PUT",
      jar: adminJar,
      body: {
        isVisible: true,
        contractPricePerEggPaise: 680,
        changeReason: "Shop A quarterly volume contract",
        notes: "Preferred partner rate",
      },
    }
  );
  assert.equal(
    setContractA.response.status,
    200,
    JSON.stringify(setContractA.data)
  );
  assert.equal(
    setContractA.data.data.override.contractPricePerEggPaise,
    680
  );
  assert.equal(
    setContractA.data.data.priceHistory.newPricePerEggPaise,
    680
  );

  const hideBrownForA = await requestJson(
    `/api/catalog/shops/${shopA._id}/overrides/${brownMediumId}`,
    {
      method: "PUT",
      jar: adminJar,
      body: { isVisible: false },
    }
  );
  assert.equal(hideBrownForA.response.status, 200);

  // Verify Shop A sees contract rate (680) + unit prices (tray = 680*30 = 20400) and does NOT see brownMedium
  const catA = await requestJson("/api/shopkeeper/catalog", { jar: shopAJar });
  assert.equal(catA.response.status, 200);
  assert.equal(catA.data.data.items.length, 1);
  const whiteForA = catA.data.data.items[0];
  assert.equal(whiteForA.id, whiteLargeId);
  assert.equal(whiteForA.pricing.pricePerEggPaise, 680);
  assert.equal(
    whiteForA.pricing.priceSource,
    CATALOG_PRICE_SOURCES.SHOP_CONTRACT
  );
  assert.equal(whiteForA.pricing.unitPricesPaise.TRAYS, 680 * 30);
  assert.equal(whiteForA.pricing.unitPricesPaise.BOXES, 680 * 30 * 6);

  // Hidden item returns 404 on Shop A detail
  const brownDetailA = await requestJson(
    `/api/shopkeeper/catalog/${brownMediumId}`,
    { jar: shopAJar }
  );
  assert.equal(brownDetailA.response.status, 404);

  // Cross-shop isolation: Shop B still sees global price (720) & sees brownMedium, never Shop A's 680
  const catB = await requestJson("/api/shopkeeper/catalog", { jar: shopBJar });
  assert.equal(catB.response.status, 200);
  assert.equal(catB.data.data.items.length, 2);
  const whiteForB = catB.data.data.items.find((i) => i.id === whiteLargeId);
  assert.equal(whiteForB.pricing.pricePerEggPaise, 720);
  assert.equal(whiteForB.pricing.priceSource, CATALOG_PRICE_SOURCES.CATALOG);
  assert.equal(JSON.stringify(catB.data).includes("680"), false);

  // Clear contract price on Shop A -> falls back to global catalog price 720
  const clearContractA = await requestJson(
    `/api/catalog/shops/${shopA._id}/overrides/${whiteLargeId}`,
    {
      method: "PUT",
      jar: adminJar,
      body: {
        isVisible: true,
        contractPricePerEggPaise: null,
        changeReason: "Contract term ended, revert to global rate",
      },
    }
  );
  assert.equal(clearContractA.response.status, 200);

  const whiteDetailA = await requestJson(
    `/api/shopkeeper/catalog/${whiteLargeId}`,
    { jar: shopAJar }
  );
  assert.equal(whiteDetailA.response.status, 200);
  assert.equal(whiteDetailA.data.data.item.pricing.pricePerEggPaise, 720);
  assert.equal(
    whiteDetailA.data.data.item.pricing.priceSource,
    CATALOG_PRICE_SOURCES.CATALOG
  );

  // Remove brownMedium hide override for Shop A
  const delOverride = await requestJson(
    `/api/catalog/shops/${shopA._id}/overrides/${brownMediumId}`,
    {
      method: "DELETE",
      jar: adminJar,
      body: { reason: "Restoring standard visibility" },
    }
  );
  assert.equal(delOverride.response.status, 200);
});

test("15-17. Authorization matrix: Shopkeeper, Admin, Driver, inactive shop read-only mode, and spoofed shopId rejection", async () => {
  // Inactive shopkeeper can read catalog, but receives readOnlyMode: true and isOrderable: false
  const inactiveCat = await requestJson("/api/shopkeeper/catalog", {
    jar: shopInactiveJar,
  });
  assert.equal(inactiveCat.response.status, 200);
  assert.equal(inactiveCat.data.data.shopStatusInfo.isInactive, true);
  assert.equal(inactiveCat.data.data.shopStatusInfo.readOnlyMode, true);
  assert.equal(inactiveCat.data.data.shopStatusInfo.orderingEnabled, false);
  for (const item of inactiveCat.data.data.items) {
    assert.equal(item.availability.isOrderable, false);
  }

  // Spoofed shopId in query rejected with 400
  const spoofShop = await requestJson(
    `/api/shopkeeper/catalog?shopId=${shopB._id}`,
    { jar: shopAJar }
  );
  assert.equal(spoofShop.response.status, 400);

  // Shopkeeper cannot access admin catalog routes
  for (const [method, path, body] of [
    ["GET", "/api/catalog/categories"],
    ["POST", "/api/catalog/categories", { name: "Hack", eggTypeKey: "hack" }],
    ["GET", "/api/catalog/items"],
    ["PATCH", `/api/catalog/items/${whiteLargeId}/price`, { pricePerEggPaise: 1, changeReason: "hack" }],
    ["GET", `/api/catalog/items/${whiteLargeId}/price-history`],
    ["PUT", `/api/catalog/shops/${shopA._id}/overrides/${whiteLargeId}`, { isVisible: true }],
  ]) {
    const res = await requestJson(path, { method, body, jar: shopAJar });
    assert.equal(
      res.response.status,
      403,
      `Expected 403 for SHOPKEEPER on ${method} ${path}`
    );
  }

  // Admin cannot access shopkeeper-only catalog route
  const adminSkCat = await requestJson("/api/shopkeeper/catalog", {
    jar: adminJar,
  });
  assert.equal(adminSkCat.response.status, 403);

  // Driver rejected everywhere in catalog (admin and shopkeeper)
  for (const [method, path] of [
    ["GET", "/api/catalog/categories"],
    ["GET", "/api/catalog/items"],
    ["GET", `/api/inventory/${whiteLargeId}/price-history`],
    ["GET", "/api/shopkeeper/catalog"],
    ["GET", `/api/shopkeeper/catalog/${whiteLargeId}`],
  ]) {
    const res = await requestJson(path, { method, jar: driverJar });
    assert.equal(
      res.response.status,
      403,
      `Expected 403 for DRIVER on ${method} ${path}`
    );
  }
});

test("19-20. Stock availability badges (IN_STOCK, LOW_STOCK, OUT_OF_STOCK) and prevention of exact stock count leakage", async () => {
  // Currently whiteLarge: available=1287, minThreshold=333, maxOrderBaseEggs=900 -> IN_STOCK & capped at 900
  // Currently brownMedium: available=270, minThreshold=300, maxOrderBaseEggs=null -> LOW_STOCK & quantized (<270)
  const res = await requestJson("/api/shopkeeper/catalog", { jar: shopAJar });
  assert.equal(res.response.status, 200);

  const white = res.data.data.items.find((i) => i.id === whiteLargeId);
  const brown = res.data.data.items.find((i) => i.id === brownMediumId);

  assert.equal(
    white.availability.status,
    STOCK_AVAILABILITY_STATUSES.IN_STOCK
  );
  assert.equal(white.availability.isOrderable, true);
  assert.equal(white.availability.maxOrderBaseEggs, 900);
  assert.equal(white.availability.maxOrderByUnit.TRAYS, 30); // 900 / 30

  assert.equal(
    brown.availability.status,
    STOCK_AVAILABILITY_STATUSES.LOW_STOCK
  );
  assert.equal(brown.availability.isOrderable, true);
  assert.ok(brown.availability.maxOrderBaseEggs < 270);
  assert.ok(brown.availability.maxOrderBaseEggs >= 30);

  // Zero stock count leakage check across serialized response
  const rawPayload = JSON.stringify(res.data);
  for (const forbiddenField of [
    "totalBaseEggs",
    "reservedBaseEggs",
    "availableBaseEggs",
    "minimumStockBaseEggs",
    "equivalents",
  ]) {
    assert.equal(
      rawPayload.includes(forbiddenField),
      false,
      `Forbidden field ${forbiddenField} leaked in shopkeeper catalog`
    );
  }
  for (const exactNumber of ["1473", "186", "1287", "333", "270"]) {
    assert.equal(
      rawPayload.includes(exactNumber),
      false,
      `Exact warehouse count ${exactNumber} leaked in shopkeeper catalog`
    );
  }

  // Drop brownMedium availableBaseEggs below minOrderBaseEggs (30) -> OUT_OF_STOCK
  await InventoryItem.updateOne(
    { _id: brownMediumId },
    { $set: { totalBaseEggs: 20, availableBaseEggs: 20, reservedBaseEggs: 0 } }
  );

  const oosRes = await requestJson(
    `/api/shopkeeper/catalog/${brownMediumId}`,
    { jar: shopAJar }
  );
  assert.equal(oosRes.response.status, 200);
  assert.equal(
    oosRes.data.data.item.availability.status,
    STOCK_AVAILABILITY_STATUSES.OUT_OF_STOCK
  );
  assert.equal(oosRes.data.data.item.availability.isOrderable, false);
  assert.equal(oosRes.data.data.item.availability.maxOrderBaseEggs, 0);
  assert.equal(JSON.stringify(oosRes.data).includes("20"), false);
});

test("21. Additive Phase 11 catalog index migration supports dry-run, preserves unrelated indexes, is idempotent, and blocks conflicts", async () => {
  const capturedLogs = [];
  const logStream = new PassThrough();
  logStream.on("data", (chunk) => capturedLogs.push(chunk.toString("utf8")));
  const testLogger = pino({ level: "info" }, logStream);

  // Add unrelated custom index to confirm it is preserved
  await InventoryItem.collection.createIndex(
    { createdAt: -1 },
    { name: "unrelated_createdAt_preserve_test" }
  );

  // Drop one Phase 11 index to test dry-run + additive creation
  await InventoryItem.collection.dropIndex("sku_1");

  const dryRunReport = await migratePhase11CatalogIndexes({
    dryRun: true,
    loggerInstance: testLogger,
  });
  assert.equal(dryRunReport.dryRun, true);
  assert.equal(
    dryRunReport.missing.some(
      (m) =>
        m.collection === InventoryItem.collection.name &&
        m.indexName === "sku_1"
    ),
    true
  );
  assert.equal(dryRunReport.created.length, 0);

  // Confirm dry-run did not mutate indexes
  const indexesAfterDryRun = await InventoryItem.collection.indexes();
  assert.equal(
    indexesAfterDryRun.some((idx) => idx.name === "sku_1"),
    false
  );

  // Execute migration -> creates missing sku_1
  const run1 = await migratePhase11CatalogIndexes({
    dryRun: false,
    loggerInstance: testLogger,
  });
  assert.equal(run1.created.length, 1);
  assert.equal(run1.created[0].indexName, "sku_1");

  // Second run is idempotent
  const run2 = await migratePhase11CatalogIndexes({
    dryRun: false,
    loggerInstance: testLogger,
  });
  assert.equal(run2.created.length, 0);
  assert.equal(run2.missing.length, 0);

  // Unrelated index preserved
  const indexesAfterExec = await InventoryItem.collection.indexes();
  assert.equal(
    indexesAfterExec.some(
      (idx) => idx.name === "unrelated_createdAt_preserve_test"
    ),
    true
  );

  // Incompatible existing index fails safely without dropping
  await InventoryItem.collection.dropIndex("sku_1");
  await InventoryItem.collection.createIndex(
    { sku: 1 },
    { name: "sku_legacy_non_unique" }
  );

  await assert.rejects(
    () =>
      migratePhase11CatalogIndexes({
        dryRun: false,
        loggerInstance: testLogger,
      }),
    /conflicting existing index/
  );

  // Cleanup test indexes
  await InventoryItem.collection.dropIndex("sku_legacy_non_unique");
  await InventoryItem.collection.dropIndex("unrelated_createdAt_preserve_test");
  await migratePhase11CatalogIndexes({ dryRun: false, loggerInstance: testLogger });
  assert.ok(capturedLogs.length > 0);
});
