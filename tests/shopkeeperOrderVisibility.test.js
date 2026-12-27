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
  "green_valley_eggs_test_s441_visibility"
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
const { migratePhase11OrderIndexes } = await import(
  "../src/migrations/phase11OrderIndexes.js"
);
const { migratePhase11Stage4OrderDeliveryIndexes } = await import(
  "../src/migrations/phase11Stage4OrderDeliveryIndexes.js"
);
const { listAdminOrders, listShopkeeperOrders } = await import(
  "../src/services/orderService.js"
);
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  ASSIGNMENT_STATUSES,
  DELIVERY_ORIGIN_TYPES,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_VERIFICATION_STATUSES,
  PRICE_SOURCES,
  RECONCILIATION_STATUSES,
  RESERVATION_STATUSES,
} = await import("../src/constants/delivery.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");
const {
  ORDER_FULFILLMENT_OUTCOMES,
  ORDER_STATUSES,
} = await import("../src/constants/order.js");
const { SHOP_STATUSES } = await import("../src/models/Shop.js");

const PASSWORD = "Stage441TestPass!123";
let seq = 0;
const nextSeq = () => ++seq;
const nextPhone = () => `+9198900${String(nextSeq()).padStart(5, "0")}`;

let server;
let baseUrl;
let adminUser;
let shopA;
let shopB;
let shopInactive;
let keeperA;
let keeperB;
let keeperInactive;
let jarAdmin = {};
let jarShopA = {};
let jarShopB = {};
let jarShopInactive = {};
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

const createDriverWithSession = async (label = "Driver") => {
  const n = nextSeq();
  const email = `s441.driver.${n}@example.com`;
  const driver = await User.create({
    fullName: `${label} ${n}`,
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

const createOrderViaApi = async ({
  shopJar,
  lines = [
    {
      inventoryItemId: itemBrown._id.toString(),
      unit: INVENTORY_UNITS.BOXES,
      quantity: 1,
    },
  ],
  notes = "Stage 4.4.1 test order",
  approve = true,
  adminNotes = "INTERNAL_ADMIN_NOTE_SECRET",
} = {}) => {
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar: shopJar });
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

  const checkout = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    body: {
      expectedTotalPaise: latestCart.totalPaise,
      priceChecksum: latestCart.priceChecksum,
      notes,
      idempotencyKey: `chk-${crypto.randomUUID()}`,
    },
    jar: shopJar,
  });
  assert.equal(checkout.response.status, 201);
  const order = checkout.data.data.order;

  if (!approve) return order;

  const approveRes = await requestJson(`/api/admin/orders/${order.id}/approve`, {
    method: "PATCH",
    body: { adminNotes },
    jar: jarAdmin,
  });
  assert.equal(approveRes.response.status, 200);
  return approveRes.data.data.order;
};

const createShopAndKeeper = async ({
  shopName,
  email,
  status = SHOP_STATUSES.ACTIVE,
}) => {
  const shop = await Shop.create({
    shopName,
    ownerName: `${shopName} Owner`,
    phone: nextPhone(),
    address: "100 Dairy Way",
    area: "HSR Layout",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560102",
    status,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const user = await User.create({
    fullName: `${shopName} Keeper`,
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
    fullName: "Stage441 Admin",
    email: "s441.admin@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  ({ shop: shopA, user: keeperA } = await createShopAndKeeper({
    shopName: "Visibility Alpha Mart",
    email: "s441.shop.a@example.com",
  }));

  ({ shop: shopB, user: keeperB } = await createShopAndKeeper({
    shopName: "Visibility Beta Mart",
    email: "s441.shop.b@example.com",
  }));

  ({ shop: shopInactive, user: keeperInactive } = await createShopAndKeeper({
    shopName: "Visibility Historical Dormant Mart",
    email: "s441.shop.inactive@example.com",
    status: SHOP_STATUSES.ACTIVE,
  }));

  const category = await ProductCategory.create({
    name: "Visibility Table Eggs",
    eggTypeKey: "vis_table_eggs",
    isActive: true,
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };
  itemWhite = await InventoryItem.create({
    itemName: "Vis White Grade A",
    normalizedName: "vis white grade a",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "VIS-WH-A",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 6000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 30000,
    reservedBaseEggs: 0,
    availableBaseEggs: 30000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  itemBrown = await InventoryItem.create({
    itemName: "Vis Brown XL",
    normalizedName: "vis brown xl",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "VIS-BR-XL",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.BOXES],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 6000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 30000,
    reservedBaseEggs: 0,
    availableBaseEggs: 30000,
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

  jarAdmin = await loginUser("s441.admin@example.com");
  jarShopA = await loginUser("s441.shop.a@example.com");
  jarShopB = await loginUser("s441.shop.b@example.com");
  jarShopInactive = await loginUser("s441.shop.inactive@example.com");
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

test("1. Shopkeeper Order serialization & privacy: D1 driver gate, D2 billing summary, D5 cancellation sanitization, and strict redactions", async () => {
  const { driver: driver1, jar: driver1Jar } = await createDriverWithSession(
    "Privacy Driver"
  );

  // Create order for Shop A: 1 box Brown @ 750 contract => Order.totalPaise = 225000
  const approvedOrder = await createOrderViaApi({
    shopJar: jarShopA,
    adminNotes: "TOP_SECRET_ADMIN_NOTES_S441",
  });

  // Before delivery creation: linkedDelivery & linkedDeliverySummary are null; privacy exclusions hold
  const beforeDelRes = await requestJson(
    `/api/shopkeeper/orders/${approvedOrder.id}`,
    { jar: jarShopA }
  );
  assert.equal(beforeDelRes.response.status, 200);
  const beforeOrder = beforeDelRes.data.data.order;
  assert.equal(beforeOrder.linkedDelivery, null);
  assert.equal(beforeOrder.linkedDeliveryReference, null);
  assert.equal(beforeOrder.linkedDeliverySummary, null);
  assert.equal(beforeOrder.fulfillmentSummary, null);
  assert.equal("priceChecksum" in beforeOrder, false);
  assert.equal("adminNotes" in beforeOrder, false);
  assert.equal("expiryMetadata" in beforeOrder, false);
  assert.equal("reservationMetadata" in beforeOrder, false);
  assert.equal("requestFingerprint" in beforeOrder, false);
  assert.equal("idempotencyKey" in beforeOrder, false);

  // Create delivery with driver assigned (PENDING_ACCEPTANCE)
  const createDelRes = await requestJson(
    `/api/admin/orders/${approvedOrder.id}/create-delivery`,
    {
      method: "POST",
      body: {
        deliveryPersonnelId: driver1._id.toString(),
        adminNotes: "INTERNAL_DELIVERY_ADMIN_NOTE",
      },
      jar: jarAdmin,
    }
  );
  assert.equal(createDelRes.response.status, 201);
  const delivery = createDelRes.data.data.delivery;

  // Check Shopkeeper Order detail BEFORE driver acceptance -> driver MUST be null and driver name NOT leaked in statusHistory!
  const pendingAcceptOrderRes = await requestJson(
    `/api/shopkeeper/orders/${approvedOrder.id}`,
    { jar: jarShopA }
  );
  assert.equal(pendingAcceptOrderRes.response.status, 200);
  const pendingOrder = pendingAcceptOrderRes.data.data.order;

  assert.equal(pendingOrder.linkedDelivery, delivery.id);
  assert.equal(pendingOrder.linkedDeliveryReference, delivery.deliveryReference);
  assert.ok(pendingOrder.deliveryCreatedAt);
  assert.equal(pendingOrder.linkedDeliverySummary.deliveryReference, delivery.deliveryReference);
  assert.equal(pendingOrder.linkedDeliverySummary.deliveryStatus, DELIVERY_STATUSES.ASSIGNED);
  assert.equal(
    pendingOrder.linkedDeliverySummary.assignmentStatus,
    ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
  );
  assert.equal(pendingOrder.linkedDeliverySummary.driver, null);
  assert.deepEqual(pendingOrder.linkedDeliverySummary.billingSummary, {
    pricingConfigured: false,
    totalAmountDuePaise: null,
    verifiedPaidPaise: 0,
    outstandingPaise: null,
    paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
  });

  const pendingJson = JSON.stringify(pendingOrder);
  for (const forbidden of [
    driver1.fullName,
    driver1.phone,
    "TOP_SECRET_ADMIN_NOTES_S441",
    "INTERNAL_DELIVERY_ADMIN_NOTE",
    "priceChecksum",
    "adminNotes",
    "expiryMetadata",
    "reservationMetadata",
    "requestFingerprint",
    "idempotencyKey",
    "assignmentHistory",
    "availableBaseEggs",
    "reservedBaseEggs",
    "totalBaseEggs_warehouse",
    "changedBy\"",
  ]) {
    assert.equal(
      pendingJson.includes(forbidden),
      false,
      `Forbidden string leaked in pending shopkeeper order: ${forbidden}`
    );
  }
  // Ensure no warehouse inventory counts field is present
  assert.equal(pendingJson.includes("availableBaseEggs"), false);
  assert.equal(pendingJson.includes("reservedBaseEggs"), false);
  assert.equal(pendingJson.includes("minimumStockBaseEggs"), false);

  // Driver accepts -> driver identity & phone now visible via D1 gate
  const accRes = await requestJson(`/api/deliveries/${delivery.id}/accept`, {
    method: "POST",
    jar: driver1Jar,
  });
  assert.equal(accRes.response.status, 200);

  const acceptedOrderRes = await requestJson(
    `/api/shopkeeper/orders/${approvedOrder.id}`,
    { jar: jarShopA }
  );
  assert.equal(acceptedOrderRes.response.status, 200);
  const acceptedOrder = acceptedOrderRes.data.data.order;
  assert.deepEqual(acceptedOrder.linkedDeliverySummary.driver, {
    fullName: driver1.fullName,
    phone: driver1.phone,
  });
  assert.equal("id" in acceptedOrder.linkedDeliverySummary.driver, false);

  // Dispatch, start, reach shop, reconcile PARTIAL (180 delivered * 750 = 135000, Order.totalPaise remains 225000!)
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/dispatch`, {
        method: "POST",
        body: {},
        jar: jarAdmin,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/start`, {
        method: "POST",
        body: {},
        jar: driver1Jar,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reached-shop`, {
        method: "POST",
        body: {},
        jar: driver1Jar,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reconciliation`, {
        method: "POST",
        body: {
          items: [
            {
              inventoryItemId: itemBrown._id.toString(),
              deliveredEggs: 180,
              undeliveredEggs: 90,
              damagedEggs: 30,
              undeliveredReason: "Shop storage limit",
              damagedReason: "Cracked during transit",
            },
          ],
        },
        jar: driver1Jar,
      })
    ).response.status,
    201
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reconciliation/approve`, {
        method: "POST",
        body: {},
        jar: jarAdmin,
      })
    ).response.status,
    200
  );

  // Payment records: 50000 VERIFIED, 25000 PENDING_VERIFICATION, 10000 REJECTED
  const pVer = await requestJson(`/api/deliveries/${delivery.id}/payments`, {
    method: "POST",
    body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 50000 },
    jar: driver1Jar,
  });
  assert.equal(pVer.response.status, 201);
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/payments/${pVer.data.data.payment.id}/verify`,
        { method: "POST", body: {}, jar: jarAdmin }
      )
    ).response.status,
    200
  );
  const pPend = await requestJson(`/api/deliveries/${delivery.id}/payments`, {
    method: "POST",
    body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 25000 },
    jar: driver1Jar,
  });
  assert.equal(pPend.response.status, 201);
  const pRej = await requestJson(`/api/deliveries/${delivery.id}/payments`, {
    method: "POST",
    body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 10000 },
    jar: driver1Jar,
  });
  assert.equal(pRej.response.status, 201);
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/payments/${pRej.data.data.payment.id}/reject`,
        {
          method: "POST",
          body: { reason: "INTERNAL_PAYMENT_REJECTION_DIAGNOSTIC" },
          jar: jarAdmin,
        }
      )
    ).response.status,
    200
  );

  // While 25000 payment is pending verification:
  // Shopkeeper ignores pending/rejected -> PARTIALLY_PAID; Admin sees PENDING_VERIFICATION
  const midShopOrder = await requestJson(
    `/api/shopkeeper/orders/${approvedOrder.id}`,
    { jar: jarShopA }
  );
  assert.equal(midShopOrder.response.status, 200);
  assert.deepEqual(
    midShopOrder.data.data.order.linkedDeliverySummary.billingSummary,
    {
      pricingConfigured: true,
      totalAmountDuePaise: 135000,
      verifiedPaidPaise: 50000,
      outstandingPaise: 85000,
      paymentStatus: DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID,
    }
  );
  const midAdminOrder = await requestJson(
    `/api/admin/orders/${approvedOrder.id}`,
    { jar: jarAdmin }
  );
  assert.equal(midAdminOrder.response.status, 200);
  assert.equal(
    midAdminOrder.data.data.order.linkedDeliverySummary.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION
  );
  assert.equal(
    midAdminOrder.data.data.order.linkedDeliverySummary.totalAmountDuePaise,
    135000
  );
  assert.equal(
    midAdminOrder.data.data.order.linkedDeliverySummary.outstandingPaise,
    85000
  );

  // Resolve pending payment before closure (Decision 2 requires zero pending payments at closure)
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/payments/${pPend.data.data.payment.id}/reject`,
        {
          method: "POST",
          body: { reason: "INTERNAL_PENDING_REJECT_DIAGNOSTIC" },
          jar: jarAdmin,
        }
      )
    ).response.status,
    200
  );

  // Return & Close with credit closure
  assert.equal(
    (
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
        jar: driver1Jar,
      })
    ).response.status,
    201
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/return/inspect`, {
        method: "POST",
        body: {
          items: [
            {
              inventoryItemId: itemBrown._id.toString(),
              warehouseReceivedEggs: 90,
              acceptedSoundEggs: 90,
              rejectedDamagedEggs: 0,
            },
          ],
        },
        jar: jarAdmin,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/close`, {
        method: "POST",
        body: {
          authorizeCreditClosure: true,
          creditClosureReason: "Approved 7 day credit",
          closureNotes: "INTERNAL_CLOSURE_NOTE",
        },
        jar: jarAdmin,
      })
    ).response.status,
    200
  );

  // Verify completed Shopkeeper Order detail & list expose safe billing, fulfillment, timestamps, and zero internal leaks
  const completedRes = await requestJson(
    `/api/shopkeeper/orders/${approvedOrder.id}`,
    { jar: jarShopA }
  );
  assert.equal(completedRes.response.status, 200);
  const compOrder = completedRes.data.data.order;

  assert.equal(compOrder.totalPaise, 225000);
  assert.ok(compOrder.dispatchedAt);
  assert.ok(compOrder.completedAt);
  assert.deepEqual(compOrder.fulfillmentSummary, {
    outcome: ORDER_FULFILLMENT_OUTCOMES.PARTIAL,
    dispatchedEggs: 300,
    deliveredEggs: 180,
    undeliveredEggs: 90,
    damagedEggs: 30,
    billablePaise: 135000,
  });
  assert.deepEqual(compOrder.linkedDeliverySummary.billingSummary, {
    pricingConfigured: true,
    totalAmountDuePaise: 135000,
    verifiedPaidPaise: 50000,
    outstandingPaise: 85000,
    paymentStatus: DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID,
  });
  assert.deepEqual(compOrder.linkedDeliverySummary.driver, {
    fullName: driver1.fullName,
    phone: driver1.phone,
  });
  assert.ok(compOrder.linkedDeliverySummary.startedAt);
  assert.ok(compOrder.linkedDeliverySummary.reachedShopAt);
  assert.ok(compOrder.linkedDeliverySummary.completedAt);
  const compJson = JSON.stringify(compOrder);
  assert.equal(
    compJson.includes("INTERNAL_PAYMENT_REJECTION_DIAGNOSTIC"),
    false
  );
  assert.equal(compJson.includes("INTERNAL_CLOSURE_NOTE"), false);
  assert.equal(compJson.includes("Approved 7 day credit"), false);

  // Pre-dispatch cancellation after acceptance: D1 hides driver & D5 hides raw internal admin cancellation reason!
  const { driver: driver2, jar: driver2Jar } = await createDriverWithSession(
    "Cancelled Driver"
  );
  const cancelTargetOrder = await createOrderViaApi({ shopJar: jarShopA });
  const cancelDelCreate = await requestJson(
    `/api/admin/orders/${cancelTargetOrder.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: driver2._id.toString() },
      jar: jarAdmin,
    }
  );
  const cancelDelId = cancelDelCreate.data.data.delivery.id;
  await requestJson(`/api/deliveries/${cancelDelId}/accept`, {
    method: "POST",
    jar: driver2Jar,
  });

  // Admin cancels delivery with sensitive internal reason
  const cancelDelRes = await requestJson(`/api/deliveries/${cancelDelId}/cancel`, {
    method: "POST",
    body: {
      reason: "INTERNAL_COMPLIANCE_HOLD_DO_NOT_EXPOSE_TO_SHOP",
    },
    jar: jarAdmin,
  });
  assert.equal(cancelDelRes.response.status, 200);

  const cancelledOrderRes = await requestJson(
    `/api/shopkeeper/orders/${cancelTargetOrder.id}`,
    { jar: jarShopA }
  );
  assert.equal(cancelledOrderRes.response.status, 200);
  const cancelledOrder = cancelledOrderRes.data.data.order;
  assert.equal(cancelledOrder.orderStatus, ORDER_STATUSES.CANCELLED);
  assert.equal(cancelledOrder.linkedDeliverySummary.driver, null);
  assert.equal(
    cancelledOrder.linkedDeliverySummary.deliveryStatus,
    DELIVERY_STATUSES.CANCELLED
  );
  assert.ok(cancelledOrder.linkedDeliverySummary.cancelledAt);
  const cancelledJson = JSON.stringify(cancelledOrder);
  assert.equal(
    cancelledJson.includes("INTERNAL_COMPLIANCE_HOLD_DO_NOT_EXPOSE_TO_SHOP"),
    false
  );
  assert.equal(cancelledJson.includes(driver2.fullName), false);
  assert.equal(cancelledJson.includes(driver2.phone), false);
});

test("2. Shop isolation, cross-shop Delivery linkage guard, client shopId bypass rejection, and inactive shop historical read-only access", async () => {
  // Create historical order & delivery for shopInactive BEFORE deactivating it
  const { driver: histDriver, jar: histDriverJar } =
    await createDriverWithSession("Hist Driver");
  const histOrder = await createOrderViaApi({
    shopJar: jarShopInactive,
    lines: [
      {
        inventoryItemId: itemWhite._id.toString(),
        unit: INVENTORY_UNITS.TRAYS,
        quantity: 2,
      },
    ],
  });
  const histDelRes = await requestJson(
    `/api/admin/orders/${histOrder.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: histDriver._id.toString() },
      jar: jarAdmin,
    }
  );
  const histDelId = histDelRes.data.data.delivery.id;
  await requestJson(`/api/deliveries/${histDelId}/accept`, {
    method: "POST",
    jar: histDriverJar,
  });

  // Deactivate shopInactive
  const deactRes = await requestJson(`/api/shops/${shopInactive._id}/status`, {
    method: "PATCH",
    body: { status: SHOP_STATUSES.INACTIVE, reason: "Audit pause" },
    jar: jarAdmin,
  });
  assert.equal(deactRes.response.status, 200);

  // Inactive shopkeeper CAN read historical orders & dashboard in read-only mode
  const [inactiveList, inactiveDetail, inactiveDash] = await Promise.all([
    requestJson("/api/shopkeeper/orders", { jar: jarShopInactive }),
    requestJson(`/api/shopkeeper/orders/${histOrder.id}`, {
      jar: jarShopInactive,
    }),
    requestJson("/api/shopkeeper/dashboard", { jar: jarShopInactive }),
  ]);
  assert.equal(inactiveList.response.status, 200);
  assert.equal(inactiveDetail.response.status, 200);
  assert.equal(
    inactiveDetail.data.data.order.linkedDeliveryReference,
    histDelRes.data.data.delivery.deliveryReference
  );
  assert.equal(inactiveDash.response.status, 200);
  assert.equal(inactiveDash.data.data.shopStatusInfo.readOnlyMode, true);
  assert.ok(inactiveDash.data.data.shopStatusInfo.readOnlyNotice);
  assert.equal("phaseNote" in inactiveDash.data.data.shopStatusInfo, false);

  // Inactive shopkeeper CANNOT cancel historical order (mutating route guarded by requireActiveLinkedShop)
  const pendingHist = await Order.create({
    orderReference: `ORD-2026-INACT${nextSeq()}`,
    shop: shopInactive._id,
    shopSnapshot: {
      shopName: shopInactive.shopName,
      ownerName: shopInactive.ownerName,
      phone: shopInactive.phone,
      address: shopInactive.address,
      city: shopInactive.city,
    },
    shopkeeper: keeperInactive._id,
    items: [
      {
        inventoryItem: itemWhite._id,
        sku: itemWhite.sku,
        itemName: itemWhite.itemName,
        eggType: itemWhite.eggType,
        grade: itemWhite.grade,
        packagingSnapshot: itemWhite.packagingConfig,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        requestedQuantity: 1,
        baseEggs: 30,
        pricePerEggPaise: 600,
        priceSource: "CATALOG",
        unitPricePaise: 18000,
        lineTotalPaise: 18000,
      },
    ],
    totalBaseEggs: 30,
    currency: "INR",
    subtotalPaise: 18000,
    totalPaise: 18000,
    priceChecksum: "c".repeat(64),
    orderStatus: ORDER_STATUSES.PENDING_REVIEW,
    reservationStatus: "RESERVED",
    reservationMetadata: {
      reservedAt: new Date(),
      operationKeyPrefix: `order:${new mongoose.Types.ObjectId().toString()}`,
    },
    submittedAt: new Date(),
    reviewDeadline: new Date(Date.now() + 86400000),
    createdBy: keeperInactive._id,
  });
  const inactiveCancel = await requestJson(
    `/api/shopkeeper/orders/${pendingHist._id}/cancel`,
    { method: "POST", body: { reason: "Blocked" }, jar: jarShopInactive }
  );
  assert.equal(inactiveCancel.response.status, 403);
  assert.equal(inactiveCancel.data.error.code, "SHOP_INACTIVE");

  // Shop B cannot access Shop A's order or delivery via order endpoints or delivery endpoints
  const shopAOrders = await requestJson("/api/shopkeeper/orders", {
    jar: jarShopA,
  });
  assert.equal(shopAOrders.response.status, 200);
  assert.ok(shopAOrders.data.data.length >= 1);
  const shopAOrder = shopAOrders.data.data[0];

  const crossOrderGet = await requestJson(
    `/api/shopkeeper/orders/${shopAOrder.id}`,
    { jar: jarShopB }
  );
  assert.equal(crossOrderGet.response.status, 403);
  assert.equal(crossOrderGet.data.error.code, "ORDER_ACCESS_DENIED");

  // Substituting a Delivery ID into /api/shopkeeper/orders/:orderId fails with 404 (not found in Order)
  if (shopAOrder.linkedDelivery) {
    const subDeliveryId = await requestJson(
      `/api/shopkeeper/orders/${shopAOrder.linkedDelivery}`,
      { jar: jarShopB }
    );
    assert.equal(subDeliveryId.response.status, 404);
  }

  // Shopkeeper cannot access /api/deliveries/:id directly
  const directDelRes = await requestJson(`/api/deliveries/${histDelId}`, {
    jar: jarShopB,
  });
  assert.equal(directDelRes.response.status, 403);

  // Client-supplied shopId on shopkeeper endpoints is rejected by strict query validation
  const spoofShopIdList = await requestJson(
    `/api/shopkeeper/orders?shopId=${shopA._id.toString()}`,
    { jar: jarShopB }
  );
  assert.equal(spoofShopIdList.response.status, 400);
});

test("3. Batch loading prevents N+1 queries on paginated Shopkeeper and Admin Order lists", async () => {
  // Ensure Shop A has multiple orders with linked deliveries (at least 4)
  for (let i = 0; i < 3; i += 1) {
    const ord = await createOrderViaApi({
      shopJar: jarShopA,
      lines: [
        {
          inventoryItemId: itemWhite._id.toString(),
          unit: INVENTORY_UNITS.TRAYS,
          quantity: 1,
        },
      ],
    });
    await requestJson(`/api/admin/orders/${ord.id}/create-delivery`, {
      method: "POST",
      body: {},
      jar: jarAdmin,
    });
  }

  const origDeliveryFind = Delivery.find;
  const origRecFind = DeliveryReconciliation.find;
  const origPayAggregate = PaymentRecord.aggregate;
  const origUserFind = User.find;

  let deliveryFindCalls = 0;
  let recFindCalls = 0;
  let payAggCalls = 0;
  let userFindCalls = 0;

  Delivery.find = function (...args) {
    deliveryFindCalls += 1;
    return origDeliveryFind.apply(this, args);
  };
  DeliveryReconciliation.find = function (...args) {
    recFindCalls += 1;
    return origRecFind.apply(this, args);
  };
  PaymentRecord.aggregate = function (...args) {
    payAggCalls += 1;
    return origPayAggregate.apply(this, args);
  };
  User.find = function (...args) {
    userFindCalls += 1;
    return origUserFind.apply(this, args);
  };

  try {
    const skPage = await listShopkeeperOrders({
      linkedShop: shopA,
      query: { page: 1, limit: 20 },
    });
    assert.ok(
      skPage.orders.filter((o) => Boolean(o.linkedDelivery)).length >= 4
    );
    assert.equal(
      deliveryFindCalls,
      1,
      "Expected single batched Delivery.find for Shopkeeper order list"
    );
    assert.ok(recFindCalls <= 1, "Expected at most 1 DeliveryReconciliation.find");
    assert.ok(payAggCalls <= 1, "Expected at most 1 PaymentRecord.aggregate");
    assert.ok(userFindCalls <= 1, "Expected at most 1 User.find");

    deliveryFindCalls = 0;
    recFindCalls = 0;
    payAggCalls = 0;
    userFindCalls = 0;

    const admPage = await listAdminOrders({
      query: { page: 1, limit: 20 },
    });
    assert.ok(
      admPage.orders.filter((o) => Boolean(o.linkedDeliverySummary)).length >= 5
    );
    assert.equal(
      deliveryFindCalls,
      1,
      "Expected single batched Delivery.find for Admin order list"
    );
    assert.ok(recFindCalls <= 1, "Expected at most 1 DeliveryReconciliation.find");
    assert.ok(payAggCalls <= 1, "Expected at most 1 PaymentRecord.aggregate");
    // Up to 2 User.find calls from Order.populate (shopkeeper, reviewedBy) + 1 batched driver User.find
    assert.ok(userFindCalls <= 3, "Expected bounded O(1) User.find calls");
  } finally {
    Delivery.find = origDeliveryFind;
    DeliveryReconciliation.find = origRecFind;
    PaymentRecord.aggregate = origPayAggregate;
    User.find = origUserFind;
  }
});

test("4. Admin Order serializer & filters: linkedDeliverySummary, search by linkedDeliveryReference, fulfillmentOutcome, hasDelivery, IST date ranges, and strict validation", async () => {
  // Setup distinct IST timestamped orders across FULL, PARTIAL, FAILED_DELIVERY, and no-delivery
  const { driver: admDriver } = await createDriverWithSession("AdminFilterDrv");
  const baseOrd = await createOrderViaApi({
    shopJar: jarShopB,
    lines: [
      {
        inventoryItemId: itemWhite._id.toString(),
        unit: INVENTORY_UNITS.TRAYS,
        quantity: 2,
      },
    ],
  });
  const delRes = await requestJson(
    `/api/admin/orders/${baseOrd.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: admDriver._id.toString() },
      jar: jarAdmin,
    }
  );
  assert.equal(delRes.response.status, 201);
  // create-delivery returns admin order with linkedDeliverySummary immediately
  const createdOrderPayload = delRes.data.data.order;
  assert.ok(createdOrderPayload.linkedDeliverySummary);
  assert.equal(
    createdOrderPayload.linkedDeliverySummary.deliveryReference,
    delRes.data.data.delivery.deliveryReference
  );
  assert.equal(
    createdOrderPayload.linkedDeliverySummary.assignedDeliveryPersonnel.id,
    admDriver._id.toString()
  );
  assert.equal(
    createdOrderPayload.linkedDeliverySummary.assignedDeliveryPersonnel.fullName,
    admDriver.fullName
  );
  assert.equal(
    createdOrderPayload.linkedDeliverySummary.assignedDeliveryPersonnel.phone,
    admDriver.phone
  );
  assert.equal(
    createdOrderPayload.linkedDeliverySummary.isAssignmentOverdue,
    false
  );

  // Set delivery assignmentExpiresAt in past -> Admin serializer reports isAssignmentOverdue: true
  await Delivery.updateOne(
    { _id: delRes.data.data.delivery.id },
    { $set: { assignmentExpiresAt: new Date(Date.now() - 120_000) } }
  );
  const overdueAdminDetail = await requestJson(
    `/api/admin/orders/${baseOrd.id}`,
    { jar: jarAdmin }
  );
  assert.equal(overdueAdminDetail.response.status, 200);
  assert.equal(
    overdueAdminDetail.data.data.order.linkedDeliverySummary.isAssignmentOverdue,
    true
  );

  // Create controlled IST timestamp orders for deterministic date filtering:
  // IST 2026-06-10 00:05:00+05:30 == 2026-06-09T18:35:00.000Z
  // IST 2026-06-10 23:55:00+05:30 == 2026-06-10T18:25:00.000Z
  // IST 2026-06-11 00:05:00+05:30 == 2026-06-10T18:35:00.000Z (outside 2026-06-10!)
  const makeFixtureOrder = async ({
    ref,
    delRef = null,
    linkedDelivery = null,
    orderStatus = ORDER_STATUSES.COMPLETED,
    outcome = null,
    submittedAt,
    dispatchedAt = null,
    completedAt = null,
  }) =>
    Order.create({
      orderReference: ref,
      shop: shopB._id,
      shopSnapshot: {
        shopName: shopB.shopName,
        ownerName: shopB.ownerName,
        phone: shopB.phone,
        address: shopB.address,
        city: shopB.city,
      },
      shopkeeper: keeperB._id,
      items: [
        {
          inventoryItem: itemWhite._id,
          sku: itemWhite.sku,
          itemName: itemWhite.itemName,
          eggType: itemWhite.eggType,
          grade: itemWhite.grade,
          packagingSnapshot: itemWhite.packagingConfig,
          requestedUnit: INVENTORY_UNITS.TRAYS,
          requestedQuantity: 1,
          baseEggs: 30,
          pricePerEggPaise: 600,
          priceSource: "CATALOG",
          unitPricePaise: 18000,
          lineTotalPaise: 18000,
        },
      ],
      totalBaseEggs: 30,
      currency: "INR",
      subtotalPaise: 18000,
      totalPaise: 18000,
      priceChecksum: "d".repeat(64),
      orderStatus,
      reservationStatus: linkedDelivery ? "DISPATCHED" : "RESERVED",
      reservationMetadata: {
        reservedAt: submittedAt,
        operationKeyPrefix: `order:${new mongoose.Types.ObjectId().toString()}`,
      },
      submittedAt,
      reviewDeadline: new Date(submittedAt.getTime() + 86400000),
      linkedDelivery,
      linkedDeliveryReference: delRef,
      dispatchedAt,
      completedAt,
      fulfillmentSummary: outcome
        ? {
            outcome,
            dispatchedEggs: 30,
            deliveredEggs:
              outcome === ORDER_FULFILLMENT_OUTCOMES.FULL
                ? 30
                : outcome === ORDER_FULFILLMENT_OUTCOMES.PARTIAL
                ? 20
                : 0,
            undeliveredEggs:
              outcome === ORDER_FULFILLMENT_OUTCOMES.FULL
                ? 0
                : outcome === ORDER_FULFILLMENT_OUTCOMES.PARTIAL
                ? 10
                : 30,
            damagedEggs: 0,
            billablePaise:
              outcome === ORDER_FULFILLMENT_OUTCOMES.FULL
                ? 18000
                : outcome === ORDER_FULFILLMENT_OUTCOMES.PARTIAL
                ? 12000
                : 0,
          }
        : null,
      createdBy: keeperB._id,
    });

  const dummyDelId1 = new mongoose.Types.ObjectId();
  const dummyDelId2 = new mongoose.Types.ObjectId();

  const fFull = await makeFixtureOrder({
    ref: "ORD-2026-IST01",
    delRef: "DEL-2026-IST01",
    linkedDelivery: dummyDelId1,
    outcome: ORDER_FULFILLMENT_OUTCOMES.FULL,
    submittedAt: new Date("2026-06-09T18:35:00.000Z"), // 2026-06-10 00:05 IST
    dispatchedAt: new Date("2026-06-10T10:00:00.000Z"), // 2026-06-10 15:30 IST
    completedAt: new Date("2026-06-10T18:25:00.000Z"), // 2026-06-10 23:55 IST
  });

  const fFailed = await makeFixtureOrder({
    ref: "ORD-2026-IST02",
    delRef: "DEL-2026-IST02",
    linkedDelivery: dummyDelId2,
    outcome: ORDER_FULFILLMENT_OUTCOMES.FAILED_DELIVERY,
    submittedAt: new Date("2026-06-10T18:35:00.000Z"), // 2026-06-11 00:05 IST
    dispatchedAt: new Date("2026-06-11T05:00:00.000Z"),
    completedAt: new Date("2026-06-11T12:00:00.000Z"),
  });

  const fNoDel = await makeFixtureOrder({
    ref: "ORD-2026-NODEL",
    linkedDelivery: null,
    orderStatus: ORDER_STATUSES.APPROVED,
    submittedAt: new Date("2026-06-12T06:00:00.000Z"),
  });

  // Search by linkedDeliveryReference
  const searchDelRef = await requestJson(
    `/api/admin/orders?search=${encodeURIComponent(
      delRes.data.data.delivery.deliveryReference
    )}`,
    { jar: jarAdmin }
  );
  assert.equal(searchDelRef.response.status, 200);
  assert.equal(searchDelRef.data.data.length, 1);
  assert.equal(searchDelRef.data.data[0].id, baseOrd.id);

  // Search by Order reference, shop name, item name preserved
  const searchOrdRef = await requestJson(
    "/api/admin/orders?search=ORD-2026-IST01",
    { jar: jarAdmin }
  );
  assert.equal(searchOrdRef.response.status, 200);
  assert.equal(searchOrdRef.data.data.length, 1);

  const searchShop = await requestJson(
    `/api/admin/orders?search=${encodeURIComponent("Visibility Beta Mart")}`,
    { jar: jarAdmin }
  );
  assert.equal(searchShop.response.status, 200);
  assert.ok(searchShop.data.data.length >= 4);

  const searchItem = await requestJson(
    `/api/admin/orders?search=${encodeURIComponent("Vis Brown XL")}`,
    { jar: jarAdmin }
  );
  assert.equal(searchItem.response.status, 200);
  assert.ok(searchItem.data.data.length >= 2);

  // fulfillmentOutcome filter
  const fullRes = await requestJson(
    "/api/admin/orders?fulfillmentOutcome=FULL",
    { jar: jarAdmin }
  );
  assert.equal(fullRes.response.status, 200);
  assert.ok(fullRes.data.data.some((o) => o.id === fFull._id.toString()));
  assert.ok(
    fullRes.data.data.every(
      (o) => o.fulfillmentSummary?.outcome === ORDER_FULFILLMENT_OUTCOMES.FULL
    )
  );

  const failedRes = await requestJson(
    "/api/admin/orders?fulfillmentOutcome=FAILED_DELIVERY",
    { jar: jarAdmin }
  );
  assert.equal(failedRes.response.status, 200);
  assert.ok(failedRes.data.data.some((o) => o.id === fFailed._id.toString()));

  // hasDelivery=true includes DELIVERY_CREATED, DISPATCHED, COMPLETED (not restricted to single status)
  const hasDelTrue = await requestJson("/api/admin/orders?hasDelivery=true&limit=100", {
    jar: jarAdmin,
  });
  assert.equal(hasDelTrue.response.status, 200);
  assert.ok(hasDelTrue.data.data.every((o) => Boolean(o.linkedDelivery)));
  assert.ok(hasDelTrue.data.data.some((o) => o.id === baseOrd.id));
  assert.ok(hasDelTrue.data.data.some((o) => o.id === fFull._id.toString()));

  const hasDelFalse = await requestJson("/api/admin/orders?hasDelivery=false&limit=100", {
    jar: jarAdmin,
  });
  assert.equal(hasDelFalse.response.status, 200);
  assert.ok(hasDelFalse.data.data.every((o) => o.linkedDelivery === null));
  assert.ok(hasDelFalse.data.data.some((o) => o.id === fNoDel._id.toString()));

  // IST Date ranges across submittedAt, dispatchedAt, completedAt
  const subIst = await requestJson(
    "/api/admin/orders?dateField=submittedAt&dateFrom=2026-06-10&dateTo=2026-06-10",
    { jar: jarAdmin }
  );
  assert.equal(subIst.response.status, 200);
  assert.deepEqual(
    subIst.data.data.map((o) => o.id),
    [fFull._id.toString()]
  );

  const dispIst = await requestJson(
    "/api/admin/orders?dateField=dispatchedAt&dateFrom=2026-06-11&dateTo=2026-06-11",
    { jar: jarAdmin }
  );
  assert.equal(dispIst.response.status, 200);
  assert.deepEqual(
    dispIst.data.data.map((o) => o.id),
    [fFailed._id.toString()]
  );

  const compIst = await requestJson(
    "/api/admin/orders?dateField=completedAt&dateFrom=2026-06-10&dateTo=2026-06-10",
    { jar: jarAdmin }
  );
  assert.equal(compIst.response.status, 200);
  assert.deepEqual(
    compIst.data.data.map((o) => o.id),
    [fFull._id.toString()]
  );

  // Reject invalid dates, unpaired boundaries, reversed ranges, invalid dateField, invalid outcome, limit > 100
  for (const badQuery of [
    "dateFrom=2026-02-30&dateTo=2026-03-01",
    "dateFrom=2026-13-01&dateTo=2026-13-02",
    "dateFrom=2026-06-10",
    "dateTo=2026-06-10",
    "dateFrom=2026-06-12&dateTo=2026-06-10",
    "dateField=adminNotes&dateFrom=2026-06-10&dateTo=2026-06-10",
    "fulfillmentOutcome=UNKNOWN",
    "hasDelivery=maybe",
    "limit=101",
  ]) {
    const badRes = await requestJson(`/api/admin/orders?${badQuery}`, {
      jar: jarAdmin,
    });
    assert.equal(
      badRes.response.status,
      400,
      `Expected 400 for invalid query: ${badQuery}`
    );
  }

  // Deterministic pagination
  const page1 = await requestJson("/api/admin/orders?page=1&limit=2", {
    jar: jarAdmin,
  });
  const page2 = await requestJson("/api/admin/orders?page=2&limit=2", {
    jar: jarAdmin,
  });
  assert.equal(page1.response.status, 200);
  assert.equal(page2.response.status, 200);
  assert.equal(page1.data.data.length, 2);
  assert.equal(page2.data.data.length, 2);
  const page1Ids = new Set(page1.data.data.map((o) => o.id));
  for (const item of page2.data.data) {
    assert.equal(page1Ids.has(item.id), false);
  }
});

test("5. Shopkeeper Dashboard: orderSummary counts, exclusion of terminal non-fulfilled orders, sourceOrderReference linkage, legacy rows, and removal of phaseNote", async () => {
  // Use Shop B with clean known Order counts + legacy Delivery row
  // Current Shop B orders from Test 4 include baseOrd (DELIVERY_CREATED), fFull (COMPLETED), fFailed (COMPLETED), fNoDel (APPROVED).
  // Add 1 PENDING_REVIEW, 1 DISPATCHED, 1 REJECTED, 1 CANCELLED, 1 EXPIRED, plus 1 legacy manual Delivery for Shop B.
  const pendingOrd = await createOrderViaApi({
    shopJar: jarShopB,
    approve: false,
  });
  assert.equal(pendingOrd.orderStatus, ORDER_STATUSES.PENDING_REVIEW);

  const rejectedOrd = await createOrderViaApi({
    shopJar: jarShopB,
    approve: false,
  });
  await requestJson(`/api/admin/orders/${rejectedOrd.id}/reject`, {
    method: "PATCH",
    body: { rejectionReason: "Dashboard exclusion test" },
    jar: jarAdmin,
  });

  const cancelledOrd = await createOrderViaApi({
    shopJar: jarShopB,
    approve: false,
  });
  await requestJson(`/api/shopkeeper/orders/${cancelledOrd.id}/cancel`, {
    method: "POST",
    body: { reason: "Shopkeeper cancelled" },
    jar: jarShopB,
  });

  // Insert an EXPIRED order fixture & DISPATCHED order fixture for Shop B
  await Order.create({
    orderReference: `ORD-2026-EXP${nextSeq()}`,
    shop: shopB._id,
    shopSnapshot: {
      shopName: shopB.shopName,
      ownerName: shopB.ownerName,
      phone: shopB.phone,
      address: shopB.address,
      city: shopB.city,
    },
    shopkeeper: keeperB._id,
    items: [
      {
        inventoryItem: itemWhite._id,
        sku: itemWhite.sku,
        itemName: itemWhite.itemName,
        eggType: itemWhite.eggType,
        grade: itemWhite.grade,
        packagingSnapshot: itemWhite.packagingConfig,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        requestedQuantity: 1,
        baseEggs: 30,
        pricePerEggPaise: 600,
        priceSource: "CATALOG",
        unitPricePaise: 18000,
        lineTotalPaise: 18000,
      },
    ],
    totalBaseEggs: 30,
    currency: "INR",
    subtotalPaise: 18000,
    totalPaise: 18000,
    priceChecksum: "e".repeat(64),
    orderStatus: ORDER_STATUSES.EXPIRED,
    reservationStatus: "RELEASED",
    reservationMetadata: {
      reservedAt: new Date(),
      releasedAt: new Date(),
      operationKeyPrefix: `order:${new mongoose.Types.ObjectId().toString()}`,
    },
    submittedAt: new Date(),
    reviewDeadline: new Date(),
    expiredAt: new Date(),
    createdBy: keeperB._id,
  });

  const { driver: dispDrv, jar: dispDrvJar } =
    await createDriverWithSession("DashDispDrv");
  const dispOrd = await createOrderViaApi({
    shopJar: jarShopB,
    lines: [
      {
        inventoryItemId: itemWhite._id.toString(),
        unit: INVENTORY_UNITS.TRAYS,
        quantity: 1,
      },
    ],
  });
  const dispDelRes = await requestJson(
    `/api/admin/orders/${dispOrd.id}/create-delivery`,
    {
      method: "POST",
      body: { deliveryPersonnelId: dispDrv._id.toString() },
      jar: jarAdmin,
    }
  );
  await requestJson(
    `/api/deliveries/${dispDelRes.data.data.delivery.id}/accept`,
    { method: "POST", jar: dispDrvJar }
  );
  await requestJson(
    `/api/deliveries/${dispDelRes.data.data.delivery.id}/dispatch`,
    { method: "POST", body: {}, jar: jarAdmin }
  );

  // Legacy manual delivery for Shop B (with omitted sourceOrder fields in raw DB)
  await Delivery.collection.insertOne({
    deliveryReference: `DEL-2026-LEG${nextSeq()}`,
    shop: shopB._id,
    shopSnapshot: {
      shopName: shopB.shopName,
      ownerName: shopB.ownerName,
      phone: shopB.phone,
      address: shopB.address,
      city: shopB.city,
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
      },
    ],
    totalRequestedBaseEggs: 30,
    deliveryStatus: DELIVERY_STATUSES.CREATED,
    assignmentStatus: ASSIGNMENT_STATUSES.UNASSIGNED,
    reservationStatus: RESERVATION_STATUSES.RELEASED,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // Check exact counts from authoritative DB for Shop B
  const expectedPending = await Order.countDocuments({
    shop: shopB._id,
    orderStatus: ORDER_STATUSES.PENDING_REVIEW,
  });
  const expectedApproved = await Order.countDocuments({
    shop: shopB._id,
    orderStatus: ORDER_STATUSES.APPROVED,
  });
  const expectedInDelivery = await Order.countDocuments({
    shop: shopB._id,
    orderStatus: {
      $in: [ORDER_STATUSES.DELIVERY_CREATED, ORDER_STATUSES.DISPATCHED],
    },
  });
  const expectedCompleted = await Order.countDocuments({
    shop: shopB._id,
    orderStatus: ORDER_STATUSES.COMPLETED,
  });

  const dashRes = await requestJson("/api/shopkeeper/dashboard", {
    jar: jarShopB,
  });
  assert.equal(dashRes.response.status, 200);
  const { orderSummary, shopStatusInfo, deliveries } = dashRes.data.data;

  assert.equal("phaseNote" in shopStatusInfo, false);
  assert.deepEqual(orderSummary, {
    pendingReviewCount: expectedPending,
    approvedCount: expectedApproved,
    inDeliveryCount: expectedInDelivery,
    completedCount: expectedCompleted,
  });
  assert.ok(orderSummary.pendingReviewCount >= 1);
  assert.ok(orderSummary.approvedCount >= 1);
  assert.ok(orderSummary.inDeliveryCount >= 2); // 1 DELIVERY_CREATED + 1 DISPATCHED
  assert.ok(orderSummary.completedCount >= 2);

  // Order-originated row carries sourceOrder & sourceOrderReference
  const orderRow = deliveries.find(
    (d) => d.deliveryReference === dispDelRes.data.data.delivery.deliveryReference
  );
  assert.ok(orderRow);
  assert.equal(orderRow.sourceOrder, dispOrd.id);
  assert.equal(orderRow.sourceOrderReference, dispOrd.orderReference);

  // Legacy delivery row preserves sourceOrder: null and sourceOrderReference: null
  const legacyRow = deliveries.find((d) =>
    d.deliveryReference.startsWith("DEL-2026-LEG")
  );
  assert.ok(legacyRow);
  assert.equal(legacyRow.sourceOrder, null);
  assert.equal(legacyRow.sourceOrderReference, null);
});

test("6. Delivery list search & originType filters: ORDER, MANUAL (including legacy null/absent sourceOrder), sourceOrderReference search, and strict validation", async () => {
  // Search by sourceOrderReference
  const orderOriginated = await Delivery.findOne({
    sourceOrder: { $type: "objectId" },
  }).lean();
  assert.ok(orderOriginated);

  const searchByOrderRef = await requestJson(
    `/api/deliveries?search=${encodeURIComponent(
      orderOriginated.sourceOrderReference
    )}`,
    { jar: jarAdmin }
  );
  assert.equal(searchByOrderRef.response.status, 200);
  assert.equal(searchByOrderRef.data.data.length, 1);
  assert.equal(
    searchByOrderRef.data.data[0].id,
    orderOriginated._id.toString()
  );

  // Create explicit manual delivery via API (sourceOrder: null)
  const { driver: manDriver } = await createDriverWithSession("ManualDelDrv");
  const manualCreate = await requestJson("/api/deliveries", {
    method: "POST",
    body: {
      shopId: shopA._id.toString(),
      deliveryPersonnelId: manDriver._id.toString(),
      items: [
        {
          inventoryItemId: itemWhite._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
        },
      ],
    },
    jar: jarAdmin,
  });
  assert.equal(manualCreate.response.status, 201);
  const manualDel = manualCreate.data.data.delivery;
  assert.equal(manualDel.sourceOrder, null);

  // originType=ORDER returns only order-originated deliveries
  const orderFilterRes = await requestJson(
    `/api/deliveries?originType=${DELIVERY_ORIGIN_TYPES.ORDER}&limit=100`,
    { jar: jarAdmin }
  );
  assert.equal(orderFilterRes.response.status, 200);
  assert.ok(orderFilterRes.data.data.length >= 1);
  assert.ok(orderFilterRes.data.data.every((d) => Boolean(d.sourceOrder)));

  // originType=MANUAL returns BOTH explicit sourceOrder: null AND legacy records missing sourceOrder
  const manualFilterRes = await requestJson(
    `/api/deliveries?originType=${DELIVERY_ORIGIN_TYPES.MANUAL}&limit=100`,
    { jar: jarAdmin }
  );
  assert.equal(manualFilterRes.response.status, 200);
  assert.ok(manualFilterRes.data.data.every((d) => d.sourceOrder === null));
  assert.ok(
    manualFilterRes.data.data.some((d) => d.id === manualDel.id),
    "Expected API-created manual delivery in MANUAL filter"
  );
  assert.ok(
    manualFilterRes.data.data.some((d) =>
      d.deliveryReference.startsWith("DEL-2026-LEG")
    ),
    "Expected legacy raw delivery without sourceOrder field in MANUAL filter"
  );

  // Combined filter: originType=MANUAL + shopId + deliveryStatus + search
  const combinedRes = await requestJson(
    `/api/deliveries?originType=MANUAL&shopId=${shopA._id.toString()}&deliveryStatus=ASSIGNED&search=${encodeURIComponent(
      manualDel.deliveryReference
    )}`,
    { jar: jarAdmin }
  );
  assert.equal(combinedRes.response.status, 200);
  assert.equal(combinedRes.data.data.length, 1);
  assert.equal(combinedRes.data.data[0].id, manualDel.id);

  // Invalid originType rejected cleanly with 400
  const invalidOrigin = await requestJson("/api/deliveries?originType=UNKNOWN", {
    jar: jarAdmin,
  });
  assert.equal(invalidOrigin.response.status, 400);
});
