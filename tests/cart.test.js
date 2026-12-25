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
  "green_valley_eggs_test_s3_cart"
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
const ShopCatalogOverride = (
  await import("../src/models/ShopCatalogOverride.js")
).default;
const Cart = (await import("../src/models/Cart.js")).default;
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} = await import("../src/constants/auth.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");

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
let jarA = {};
let jarB = {};
let jarInactive = {};
let jarDriver = {};

let activeCategory;
let inactiveCategory;
let eligibleItem;
let unitRestrictedItem;
let hiddenItem;
let inactiveItem;
let unpricedItem;
let categoryInactiveItem;
let shopAHiddenItem;
let contractPricedItem;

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
    address: "10 Market Street",
    area: "Central",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560001",
    status,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const user = await User.create({
    fullName: `${shopName} Shopkeeper`,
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
    ShopCatalogOverride.init(),
    Cart.init(),
  ]);

  const pw = "CartTestPass!123";

  adminUser = await User.create({
    fullName: "Cart Test Admin",
    email: "cart.admin@example.com",
    phone: "+919700000001",
    password: pw,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverUser = await User.create({
    fullName: "Cart Test Driver",
    email: "cart.driver@example.com",
    phone: "+919700000002",
    password: pw,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  ({ shop: shopA, user: shopkeeperA } = await createShopAndKeeper({
    shopName: "Cart Alpha Mart",
    phone: "+919700000101",
    email: "cart.shop.a@example.com",
    userPhone: "+919700000201",
    status: "ACTIVE",
    password: pw,
  }));

  ({ shop: shopB, user: shopkeeperB } = await createShopAndKeeper({
    shopName: "Cart Beta Mart",
    phone: "+919700000102",
    email: "cart.shop.b@example.com",
    userPhone: "+919700000202",
    status: "ACTIVE",
    password: pw,
  }));

  ({ shop: shopInactive, user: shopkeeperInactive } = await createShopAndKeeper(
    {
      shopName: "Cart Inactive Mart",
      phone: "+919700000103",
      email: "cart.shop.inactive@example.com",
      userPhone: "+919700000203",
      status: "INACTIVE",
      password: pw,
    }
  ));

  activeCategory = await ProductCategory.create({
    name: "Fresh Classic Eggs",
    eggTypeKey: "white_classic",
    description: "Classic farm eggs",
    isActive: true,
    displayOrder: 1,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  inactiveCategory = await ProductCategory.create({
    name: "Seasonal Archive Eggs",
    eggTypeKey: "archived_cat",
    description: "Deactivated category",
    isActive: false,
    displayOrder: 2,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const basePack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };

  eligibleItem = await InventoryItem.create({
    itemName: "Classic White Large",
    normalizedName: "classic white large",
    eggType: "WHITE_CLASSIC",
    grade: "LARGE",
    sku: "EGG-WH-LG",
    category: activeCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.INDIVIDUAL_EGGS, INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 2,
    minOrderUnit: INVENTORY_UNITS.TRAYS, // 60 eggs minimum
    maxOrderBaseEggs: 600, // 20 trays max
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 2000,
    reservedBaseEggs: 0,
    availableBaseEggs: 2000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 650,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  unitRestrictedItem = await InventoryItem.create({
    itemName: "Tray Only Organic Eggs",
    normalizedName: "tray only organic eggs",
    eggType: "ORGANIC",
    grade: "MEDIUM",
    sku: "EGG-ORG-MD",
    category: activeCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 300,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 185, // Notice cap logic -> floor((185-1)/30)*30 = 180 eggs (never leaks 185)
    reservedBaseEggs: 0,
    availableBaseEggs: 185,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 900,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  hiddenItem = await InventoryItem.create({
    itemName: "Hidden Warehouse Stock",
    normalizedName: "hidden warehouse stock",
    eggType: "HIDDEN",
    grade: "LARGE",
    sku: "EGG-HID-01",
    category: activeCategory._id,
    catalogVisible: false,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 900,
    reservedBaseEggs: 0,
    availableBaseEggs: 900,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  inactiveItem = await InventoryItem.create({
    itemName: "Discontinued Brown",
    normalizedName: "discontinued brown",
    eggType: "BROWN",
    grade: "MEDIUM",
    sku: "EGG-INACT-01",
    category: activeCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 900,
    reservedBaseEggs: 0,
    availableBaseEggs: 900,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 700,
    isActive: false,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  unpricedItem = await InventoryItem.create({
    itemName: "Unpriced Duck Eggs",
    normalizedName: "unpriced duck eggs",
    eggType: "DUCK",
    grade: "STANDARD",
    sku: "EGG-UNP-01",
    category: activeCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 600,
    reservedBaseEggs: 0,
    availableBaseEggs: 600,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: null,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  categoryInactiveItem = await InventoryItem.create({
    itemName: "Inactive Cat Eggs",
    normalizedName: "inactive cat eggs",
    eggType: "ARCHIVE",
    grade: "LARGE",
    sku: "EGG-CATIN-01",
    category: inactiveCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 600,
    reservedBaseEggs: 0,
    availableBaseEggs: 600,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 750,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  shopAHiddenItem = await InventoryItem.create({
    itemName: "Exclusive Shop B Only",
    normalizedName: "exclusive shop b only",
    eggType: "SPECIAL",
    grade: "LARGE",
    sku: "EGG-EXCL-01",
    category: activeCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 900,
    reservedBaseEggs: 0,
    availableBaseEggs: 900,
    minimumStockBaseEggs: 60,
    minimumStockConfig: { inputQuantity: 2, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 800,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  await ShopCatalogOverride.create({
    shop: shopA._id,
    inventoryItem: shopAHiddenItem._id,
    isVisible: false,
    contractPricePerEggPaise: null,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  contractPricedItem = await InventoryItem.create({
    itemName: "Contract Premium Brown",
    normalizedName: "contract premium brown",
    eggType: "BROWN_PREMIUM",
    grade: "XL",
    sku: "EGG-BR-XL",
    category: activeCategory._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 1200,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: basePack,
    totalBaseEggs: 1500,
    reservedBaseEggs: 0,
    availableBaseEggs: 1500,
    minimumStockBaseEggs: 150,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 850,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  await ShopCatalogOverride.create({
    shop: shopA._id,
    inventoryItem: contractPricedItem._id,
    isVisible: true,
    contractPricePerEggPaise: 780, // Shop A contract price, Shop B uses 850 fallback
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  jarA = await loginUser("cart.shop.a@example.com", pw);
  jarB = await loginUser("cart.shop.b@example.com", pw);
  jarInactive = await loginUser("cart.shop.inactive@example.com", pw);
  jarDriver = await loginUser("cart.driver@example.com", pw);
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

test("1 & 2 & 3. Create persistent shop cart, maintain 1 cart per shop, add eligible items with integer paise & contract pricing, and prevent stock leakage", async () => {
  // Initial empty GET cart
  const initialGet = await requestJson("/api/shopkeeper/cart", { jar: jarA });
  assert.equal(initialGet.response.status, 200);
  assert.equal(initialGet.data.data.cart.itemCount, 0);
  assert.equal(initialGet.data.data.cart.totalPaise, 0);

  // Add eligible global-priced item: 3 TRAYS = 90 eggs @ 650 paise = 58500 paise
  const add1 = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 3,
    },
    jar: jarA,
  });
  assert.equal(add1.response.status, 200);
  const cart1 = add1.data.data.cart;
  assert.ok(cart1.id);
  assert.equal(cart1.itemCount, 1);
  assert.equal(cart1.items[0].baseEggs, 90);
  assert.equal(cart1.items[0].pricing.pricePerEggPaise, 650);
  assert.equal(cart1.items[0].pricing.unitPricePaise, 19500);
  assert.equal(cart1.items[0].pricing.lineTotalPaise, 58500);
  assert.equal(cart1.totalPaise, 58500);
  assert.match(cart1.priceChecksum, /^[0-9a-f]{64}$/);

  // Verify persistent cart stored in DB and no stock reserved in cart
  const dbCarts = await Cart.find({ shop: shopA._id }).lean();
  assert.equal(dbCarts.length, 1);
  const invCheck = await InventoryItem.findById(eligibleItem._id).lean();
  assert.equal(invCheck.reservedBaseEggs, 0);
  assert.equal(invCheck.availableBaseEggs, 2000);

  // Never leak exact warehouse counts in serialized cart
  const rawCartJson = JSON.stringify(cart1);
  assert.equal(rawCartJson.includes("availableBaseEggs"), false);
  assert.equal(rawCartJson.includes("reservedBaseEggs"), false);
  assert.equal(rawCartJson.includes("totalBaseEggs\":2000"), false);
  assert.equal(rawCartJson.includes("minimumStockBaseEggs"), false);

  // Add second item using Shop A contract override price: 2 TRAYS = 60 eggs @ 780 = 46800
  const add2 = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: contractPricedItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarA,
  });
  assert.equal(add2.response.status, 200);
  assert.equal(add2.data.data.cart.itemCount, 2);
  assert.equal(add2.data.data.cart.totalPaise, 58500 + 46800);

  // Verify Shop B uses fallback global price (850 paise/egg) in its own separate cart
  const addShopB = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: contractPricedItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarB,
  });
  assert.equal(addShopB.response.status, 200);
  assert.equal(addShopB.data.data.cart.items[0].pricing.pricePerEggPaise, 850);
  assert.equal(addShopB.data.data.cart.totalPaise, 60 * 850);
  assert.equal(await Cart.countDocuments({ shop: shopA._id }), 1);
  assert.equal(await Cart.countDocuments({ shop: shopB._id }), 1);
});

test("4, 5, 6, 7, 8 & 9. Reject hidden, inactive, category-inactive, shop-override-hidden, unpriced, invalid unit, below-min, above-max, and over-stock quantities", async () => {
  // 4a. catalogVisible: false
  const rHidden = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: hiddenItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(rHidden.response.status, 400);
  assert.equal(rHidden.data.error.code, "PRODUCT_HIDDEN");

  // 4b. category isActive: false
  const rCatIn = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: categoryInactiveItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(rCatIn.response.status, 400);
  assert.equal(rCatIn.data.error.code, "CATEGORY_INACTIVE");

  // 4c. shop override isVisible: false
  const rOvHidden = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: shopAHiddenItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(rOvHidden.response.status, 400);
  assert.equal(rOvHidden.data.error.code, "PRODUCT_UNAVAILABLE_FOR_SHOP");

  // 5. inactive item
  const rInact = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: inactiveItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(rInact.response.status, 400);
  assert.equal(rInact.data.error.code, "PRODUCT_INACTIVE");

  // 6. unpriced item
  const rUnp = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: unpricedItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(rUnp.response.status, 400);
  assert.equal(rUnp.data.error.code, "UNPRICED_PRODUCT");

  // 7a. unsupported packaging unit on unitRestrictedItem (only TRAYS allowed)
  const rBadUnit = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: unitRestrictedItem._id.toString(),
      unit: INVENTORY_UNITS.BOXES,
      quantity: 1,
    },
    jar: jarA,
  });
  assert.equal(rBadUnit.response.status, 400);
  assert.equal(rBadUnit.data.error.code, "UNSUPPORTED_ORDER_UNIT");

  // 7b. bogus packaging unit rejected by Zod
  const rBogusUnit = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: "PALLETS",
      quantity: 2,
    },
    jar: jarA,
  });
  assert.equal(rBogusUnit.response.status, 400);
  assert.equal(rBogusUnit.data.error.code, "VALIDATION_ERROR");

  // 8. below-minimum quantity (eligibleItem min is 2 TRAYS = 60 eggs; test on jarB so eligibleItem isn't already in cart)
  const rBelowMin = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      quantity: 45,
    },
    jar: jarB,
  });
  assert.equal(rBelowMin.response.status, 400);
  assert.equal(rBelowMin.data.error.code, "BELOW_MIN_ORDER_QUANTITY");

  // 9a. above configured maxOrderBaseEggs (eligibleItem already has 3 TRAYS=90; adding 18 more TRAYS = 630 > 600)
  const rAboveMax = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 18,
    },
    jar: jarA,
  });
  assert.equal(rAboveMax.response.status, 400);
  assert.equal(rAboveMax.data.error.code, "EXCEEDS_MAX_ORDER_QUANTITY");

  // 9b. within maxOrderBaseEggs (300) but exceeds orderable stock (185 actual, 180 cap = 6 trays): try 7 trays = 210 eggs
  const rOverStock = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: unitRestrictedItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 7,
    },
    jar: jarA,
  });
  assert.equal(rOverStock.response.status, 400);
  assert.equal(rOverStock.data.error.code, "INSUFFICIENT_STOCK");
  assert.equal(rOverStock.data.message.includes("185"), false);
});

test("10, 11 & 12. Update & remove cart items, prevent cross-shop access, reject spoofed shopId/client prices, block inactive shop & driver", async () => {
  // 12a. Reject spoofed shopId via strict validation
  const rSpoofShop = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      shopId: shopB._id.toString(),
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarA,
  });
  assert.equal(rSpoofShop.response.status, 400);
  assert.equal(rSpoofShop.data.error.code, "VALIDATION_ERROR");

  // 12b. Reject client-submitted pricing fields via strict validation
  const rSpoofPrice = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
      unitPricePaise: 1,
    },
    jar: jarA,
  });
  assert.equal(rSpoofPrice.response.status, 400);
  assert.equal(rSpoofPrice.data.error.code, "VALIDATION_ERROR");

  // Inactive shop blocked on cart mutation, allowed read
  const rInactiveRead = await requestJson("/api/shopkeeper/cart", {
    jar: jarInactive,
  });
  assert.equal(rInactiveRead.response.status, 200);
  const rInactiveAdd = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: 2,
    },
    jar: jarInactive,
  });
  assert.equal(rInactiveAdd.response.status, 403);
  assert.equal(rInactiveAdd.data.error.code, "SHOP_INACTIVE");

  // Driver rejected
  const rDriver = await requestJson("/api/shopkeeper/cart", { jar: jarDriver });
  assert.equal(rDriver.response.status, 403);

  // Unit conflict when re-adding eligibleItem with INDIVIDUAL_EGGS while TRAYS is in Shop A cart
  const rUnitConflict = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    body: {
      inventoryItemId: eligibleItem._id.toString(),
      unit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      quantity: 90,
    },
    jar: jarA,
  });
  assert.equal(rUnitConflict.response.status, 409);
  assert.equal(rUnitConflict.data.error.code, "CART_ITEM_UNIT_CONFLICT");

  // 10. Update existing item in Shop A's cart to 4 TRAYS
  const cartBefore = await requestJson("/api/shopkeeper/cart", { jar: jarA });
  const eligibleLine = cartBefore.data.data.cart.items.find(
    (i) => i.inventoryItemId === eligibleItem._id.toString()
  );

  // 11. Cross-shop isolation: Shop B cannot PATCH or DELETE Shop A's cart item
  const crossPatch = await requestJson(
    `/api/shopkeeper/cart/items/${eligibleLine.itemId}`,
    {
      method: "PATCH",
      body: { quantity: 5 },
      jar: jarB,
    }
  );
  assert.equal(crossPatch.response.status, 404);
  assert.equal(crossPatch.data.error.code, "CART_ITEM_NOT_FOUND");

  const crossDel = await requestJson(
    `/api/shopkeeper/cart/items/${eligibleLine.itemId}`,
    {
      method: "DELETE",
      jar: jarB,
    }
  );
  assert.equal(crossDel.response.status, 404);

  // Update quantity cleanly on Shop A
  const patchOk = await requestJson(
    `/api/shopkeeper/cart/items/${eligibleLine.itemId}`,
    {
      method: "PATCH",
      body: { quantity: 4 },
      jar: jarA,
    }
  );
  assert.equal(patchOk.response.status, 200);
  const patchedLine = patchOk.data.data.cart.items.find(
    (i) => i.inventoryItemId === eligibleItem._id.toString()
  );
  assert.equal(patchedLine.requestedQuantity, 4);
  assert.equal(patchedLine.baseEggs, 120);
  assert.equal(patchedLine.pricing.lineTotalPaise, 120 * 650);

  // Remove 1 item using inventoryItemId param
  const delOne = await requestJson(
    `/api/shopkeeper/cart/items/${contractPricedItem._id.toString()}`,
    { method: "DELETE", jar: jarA }
  );
  assert.equal(delOne.response.status, 200);
  assert.equal(delOne.data.data.cart.itemCount, 1);

  // Clear Shop A cart
  const clearRes = await requestJson("/api/shopkeeper/cart", {
    method: "DELETE",
    jar: jarA,
  });
  assert.equal(clearRes.response.status, 200);
  assert.equal(clearRes.data.data.cart.itemCount, 0);
  assert.equal(clearRes.data.data.cart.totalPaise, 0);
});
