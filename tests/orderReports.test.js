import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import ExcelJS from "exceljs";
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
  "green_valley_eggs_test_s442_ordrep"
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
const Cart = (await import("../src/models/Cart.js")).default;
const Order = (await import("../src/models/Order.js")).default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const DeliveryReconciliation = (
  await import("../src/models/DeliveryReconciliation.js")
).default;
const WarehouseReturn = (await import("../src/models/WarehouseReturn.js"))
  .default;
const PaymentRecord = (await import("../src/models/PaymentRecord.js")).default;
const Counter = (await import("../src/models/Counter.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { migratePhase11OrderIndexes } = await import(
  "../src/migrations/phase11OrderIndexes.js"
);
const { migratePhase11Stage4OrderDeliveryIndexes } = await import(
  "../src/migrations/phase11Stage4OrderDeliveryIndexes.js"
);
const { getOrdersReport } = await import(
  "../src/services/orderReportService.js"
);
const { MAX_EXPORT_ROWS } = await import("../src/constants/reports.js");
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} = await import("../src/constants/auth.js");
const { PAYMENT_METHODS } = await import("../src/constants/delivery.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");
const {
  ORDER_FULFILLMENT_OUTCOMES,
  ORDER_STATUSES,
} = await import("../src/constants/order.js");

const PASSWORD = "OrderRepPass!2026";
let seq = 0;
const nextSeq = () => ++seq;
const nextPhone = () => `+9198700${String(nextSeq()).padStart(5, "0")}`;

let server;
let baseUrl;
let superAdminUser;
let staffAdminUser;
let driverUser;
let shopAlpha;
let shopFormula;
let whiteEggs;
let brownEggs;

let superAdminJar = {};
let staffAdminJar = {};
let driverJar = {};
let keeperAlphaJar = {};
let keeperFormulaJar = {};

const seeded = {};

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

const requestBinary = async (path, { jar = {} } = {}) => {
  const headers = { Origin: "http://localhost:5173" };
  const cookieHeader = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookieHeader) headers.Cookie = cookieHeader;

  const response = await fetch(`${baseUrl}${path}`, { headers });
  const buffer = Buffer.from(await response.arrayBuffer());
  return { response, buffer };
};

const loginUser = async (email) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password: PASSWORD },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
  return res.jar;
};

const checkoutOrder = async ({ jar, item, trays, notes = "Report order" }) => {
  await requestJson("/api/shopkeeper/cart", { method: "DELETE", jar });
  const addRes = await requestJson("/api/shopkeeper/cart/items", {
    method: "POST",
    jar,
    body: {
      inventoryItemId: item._id.toString(),
      unit: INVENTORY_UNITS.TRAYS,
      quantity: trays,
    },
  });
  assert.equal(addRes.response.status, 200, JSON.stringify(addRes.data));
  const cart = addRes.data.data.cart;

  const checkoutRes = await requestJson("/api/shopkeeper/cart/checkout", {
    method: "POST",
    jar,
    body: {
      expectedTotalPaise: cart.totalPaise,
      priceChecksum: cart.priceChecksum,
      notes,
      idempotencyKey: `rep-chk-${crypto.randomUUID()}`,
    },
  });
  assert.equal(checkoutRes.response.status, 201, JSON.stringify(checkoutRes.data));
  return checkoutRes.data.data.order;
};

const createDispatchedOrderDelivery = async ({
  jar,
  item,
  trays,
  notes,
}) => {
  const order = await checkoutOrder({ jar, item, trays, notes });
  const appRes = await requestJson(`/api/admin/orders/${order.id}/approve`, {
    method: "PATCH",
    jar: staffAdminJar,
    body: {},
  });
  assert.equal(appRes.response.status, 200);

  const createRes = await requestJson(
    `/api/admin/orders/${order.id}/create-delivery`,
    {
      method: "POST",
      jar: staffAdminJar,
      extraHeaders: { "Idempotency-Key": `rep-o2d-${crypto.randomUUID()}` },
      body: { deliveryPersonnelId: driverUser._id.toString() },
    }
  );
  assert.equal(createRes.response.status, 201, JSON.stringify(createRes.data));
  const delivery = createRes.data.data.delivery;

  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/accept`, {
        method: "POST",
        jar: driverJar,
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/dispatch`, {
        method: "POST",
        jar: staffAdminJar,
        body: { dispatchNotes: "Dispatched for report test" },
      })
    ).response.status,
    200
  );

  return { order: createRes.data.data.order, delivery };
};

const completeOrderDeliveryWithOutcome = async ({
  jar,
  item,
  trays,
  deliveredEggs,
  undeliveredEggs,
  damagedEggs,
  undeliveredReason = "",
  damagedReason = "",
}) => {
  const { order, delivery } = await createDispatchedOrderDelivery({
    jar,
    item,
    trays,
  });

  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/start`, {
        method: "POST",
        jar: driverJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reached-shop`, {
        method: "POST",
        jar: driverJar,
        body: {},
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reconciliation`, {
        method: "POST",
        jar: driverJar,
        body: {
          items: [
            {
              inventoryItemId: item._id.toString(),
              deliveredEggs,
              undeliveredEggs,
              damagedEggs,
              ...(undeliveredReason ? { undeliveredReason } : {}),
              ...(damagedReason ? { damagedReason } : {}),
            },
          ],
        },
      })
    ).response.status,
    201
  );
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/${delivery.id}/reconciliation/approve`,
        {
          method: "POST",
          jar: superAdminJar,
          body: { notes: "Approved for Stage 4.4.2 test" },
        }
      )
    ).response.status,
    200
  );

  if (undeliveredEggs > 0) {
    assert.equal(
      (
        await requestJson(`/api/deliveries/${delivery.id}/return`, {
          method: "POST",
          jar: driverJar,
          extraHeaders: { "Idempotency-Key": `rep-ret-${crypto.randomUUID()}` },
          body: {
            items: [
              {
                inventoryItemId: item._id.toString(),
                driverReturnedEggs: undeliveredEggs,
                driverShortageEggs: 0,
              },
            ],
          },
        })
      ).response.status,
      201
    );
    assert.equal(
      (
        await requestJson(`/api/deliveries/${delivery.id}/return/inspect`, {
          method: "POST",
          jar: staffAdminJar,
          body: {
            items: [
              {
                inventoryItemId: item._id.toString(),
                warehouseReceivedEggs: undeliveredEggs,
                acceptedSoundEggs: undeliveredEggs,
                rejectedDamagedEggs: 0,
              },
            ],
          },
        })
      ).response.status,
      200
    );
  }

  return { order, delivery };
};

const closeDelivery = async (deliveryId, closureNotes, extraBody = {}) => {
  const closeRes = await requestJson(`/api/deliveries/${deliveryId}/close`, {
    method: "POST",
    jar: superAdminJar,
    body: { closureNotes, ...extraBody },
  });
  assert.equal(closeRes.response.status, 200, JSON.stringify(closeRes.data));
  return closeRes.data.data;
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
    Delivery.init(),
    DeliveryReconciliation.init(),
    WarehouseReturn.init(),
    PaymentRecord.init(),
    Counter.init(),
    AuditLog.init(),
    Notification.init(),
  ]);
  await migratePhase11OrderIndexes({ silent: true });
  await migratePhase11Stage4OrderDeliveryIndexes({ silent: true });

  superAdminUser = await User.create({
    fullName: "Order Report Super Admin",
    email: "rep.order.super@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  staffAdminUser = await User.create({
    fullName: "Order Report Staff Admin",
    email: "rep.order.admin@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverUser = await User.create({
    fullName: "Order Report Driver",
    email: "rep.order.driver@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  const driverUser2 = await User.create({
    fullName: "Order Report Driver Two",
    email: "rep.order.driver2@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  shopAlpha = await Shop.create({
    shopName: "Alpha Retail Mart",
    ownerName: "Alpha Owner",
    phone: nextPhone(),
    address: "100 Alpha Road",
    area: "Indiranagar",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560038",
    status: "ACTIVE",
    createdBy: superAdminUser._id,
    updatedBy: superAdminUser._id,
  });

  shopFormula = await Shop.create({
    shopName: "=SUM(1+1) Formula Shop",
    ownerName: "Formula Owner",
    phone: nextPhone(),
    address: "200 Formula Lane",
    area: "VV Mohalla",
    city: "Mysuru",
    state: "Karnataka",
    pincode: "570002",
    status: "ACTIVE",
    createdBy: superAdminUser._id,
    updatedBy: superAdminUser._id,
  });

  const keeperAlpha = await User.create({
    fullName: "Keeper Alpha",
    email: "rep.order.shop.alpha@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.SHOPKEEPER,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
    linkedShop: shopAlpha._id,
  });
  await Shop.updateOne({ _id: shopAlpha._id }, { ownerUser: keeperAlpha._id });

  const keeperFormula = await User.create({
    fullName: "Keeper Formula",
    email: "rep.order.shop.formula@example.com",
    phone: nextPhone(),
    password: PASSWORD,
    role: ROLES.SHOPKEEPER,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
    linkedShop: shopFormula._id,
  });
  await Shop.updateOne(
    { _id: shopFormula._id },
    { ownerUser: keeperFormula._id }
  );

  const category = await ProductCategory.create({
    name: "Report Eggs",
    eggTypeKey: "report_eggs",
    isActive: true,
    createdBy: superAdminUser._id,
    updatedBy: superAdminUser._id,
  });

  const pack = { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 };
  whiteEggs = await InventoryItem.create({
    itemName: "Report White Eggs",
    normalizedName: "report white eggs",
    eggType: "WHITE_STD",
    grade: "A",
    sku: "REP-WH-A",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.INDIVIDUAL_EGGS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 30000,
    reservedBaseEggs: 0,
    availableBaseEggs: 30000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600,
    isActive: true,
    createdBy: superAdminUser._id,
    lastUpdatedBy: superAdminUser._id,
  });

  brownEggs = await InventoryItem.create({
    itemName: "Report Brown Eggs",
    normalizedName: "report brown eggs",
    eggType: "BROWN_STD",
    grade: "XL",
    sku: "REP-BR-XL",
    category: category._id,
    catalogVisible: true,
    allowedOrderUnits: [INVENTORY_UNITS.TRAYS, INVENTORY_UNITS.INDIVIDUAL_EGGS],
    minOrderQuantity: 1,
    minOrderUnit: INVENTORY_UNITS.TRAYS,
    maxOrderBaseEggs: 3000,
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: pack,
    totalBaseEggs: 30000,
    reservedBaseEggs: 0,
    availableBaseEggs: 30000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 800,
    isActive: true,
    createdBy: superAdminUser._id,
    lastUpdatedBy: superAdminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  superAdminJar = await loginUser("rep.order.super@example.com");
  staffAdminJar = await loginUser("rep.order.admin@example.com");
  driverJar = await loginUser("rep.order.driver@example.com");
  keeperAlphaJar = await loginUser("rep.order.shop.alpha@example.com");
  keeperFormulaJar = await loginUser("rep.order.shop.formula@example.com");

  // O1: COMPLETED + FULL (2 trays whiteEggs = 60 eggs * 600 = 36,000p estimate & billable)
  // Verified pay: 20,000p; Pending unverified pay: 5,000p => outstanding: 16,000p
  const o1Pair = await completeOrderDeliveryWithOutcome({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 2,
    deliveredEggs: 60,
    undeliveredEggs: 0,
    damagedEggs: 0,
  });
  const o1VerifiedPay = await requestJson(
    `/api/deliveries/${o1Pair.delivery.id}/payments`,
    {
      method: "POST",
      jar: staffAdminJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 20000,
        adminDirectReason: "Partial verified cash collected",
      },
    }
  );
  assert.equal(o1VerifiedPay.response.status, 201);
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/payments/${o1VerifiedPay.data.data.payment.id}/verify`,
        {
          method: "POST",
          jar: superAdminJar,
          body: { notes: "Verified partial cash" },
        }
      )
    ).response.status,
    200
  );
  await closeDelivery(o1Pair.delivery.id, "O1 completed partial payment", {
    authorizeCreditClosure: true,
    creditClosureReason: "Approved wholesale credit closure for Stage 4.4.2 test",
  });
  const o1PendingPay = await requestJson(
    `/api/deliveries/${o1Pair.delivery.id}/payments`,
    {
      method: "POST",
      jar: driverJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 5000,
        collectorNotes: "Post-closure pending verification cash",
      },
    }
  );
  assert.equal(o1PendingPay.response.status, 201, JSON.stringify(o1PendingPay.data));
  await Delivery.updateOne(
    { _id: o1Pair.delivery.id },
    {
      $set: {
        reconciledAt: new Date("2026-12-11T04:30:00.000Z"),
        completedAt: new Date("2026-12-11T04:30:00.000Z"),
      },
    }
  );
  await PaymentRecord.updateOne(
    { _id: o1VerifiedPay.data.data.payment.id },
    { $set: { verifiedAt: new Date("2026-12-11T05:00:00.000Z") } }
  );
  await Order.updateOne(
    { _id: o1Pair.order.id },
    {
      $set: {
        submittedAt: new Date("2026-12-10T18:30:00.000Z"), // 2026-12-11 00:00:00 IST
        approvedAt: new Date("2026-12-10T19:00:00.000Z"), // +30m approval
        deliveryCreatedAt: new Date("2026-12-10T20:00:00.000Z"), // +60m orderToDeliveryCreation
        dispatchedAt: new Date("2026-12-10T22:00:00.000Z"), // +120m dispatch
        completedAt: new Date("2026-12-10T23:30:00.000Z"), // +90m completion (2026-12-11 05:00 IST)
      },
    }
  );
  seeded.o1 = await Order.findById(o1Pair.order.id).lean();

  // O2: COMPLETED + PARTIAL on shopFormula (`=SUM(1+1) Formula Shop`)
  // 3 trays brownEggs = 90 eggs @ 800 = 72,000p estimate; 60 delivered => 48,000p billable
  const o2Pair = await completeOrderDeliveryWithOutcome({
    jar: keeperFormulaJar,
    item: brownEggs,
    trays: 3,
    deliveredEggs: 60,
    undeliveredEggs: 20,
    damagedEggs: 10,
    undeliveredReason: "Shop capacity full",
    damagedReason: "Transit breakage",
  });
  const o2Pay = await requestJson(
    `/api/deliveries/${o2Pair.delivery.id}/payments`,
    {
      method: "POST",
      jar: staffAdminJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 48000,
        adminDirectReason: "Full partial-delivery payment collected",
      },
    }
  );
  assert.equal(o2Pay.response.status, 201);
  assert.equal(
    (
      await requestJson(
        `/api/deliveries/payments/${o2Pay.data.data.payment.id}/verify`,
        {
          method: "POST",
          jar: superAdminJar,
          body: { notes: "Verified O2 full payment" },
        }
      )
    ).response.status,
    200
  );
  await closeDelivery(o2Pair.delivery.id, "O2 partial fulfillment closed");
  await Delivery.updateOne(
    { _id: o2Pair.delivery.id },
    {
      $set: {
        reconciledAt: new Date("2026-12-12T06:00:00.000Z"),
        completedAt: new Date("2026-12-12T06:00:00.000Z"),
      },
    }
  );
  await PaymentRecord.updateOne(
    { _id: o2Pay.data.data.payment.id },
    { $set: { verifiedAt: new Date("2026-12-12T06:30:00.000Z") } }
  );
  await Order.updateOne(
    { _id: o2Pair.order.id },
    {
      $set: {
        submittedAt: new Date("2026-12-10T18:29:59.999Z"), // 2026-12-10 23:59:59.999 IST
        approvedAt: new Date("2026-12-11T08:00:00.000Z"),
        deliveryCreatedAt: new Date("2026-12-11T09:00:00.000Z"),
        dispatchedAt: new Date("2026-12-12T04:00:00.000Z"),
        completedAt: new Date("2026-12-12T06:00:00.000Z"), // 2026-12-12 IST
      },
    }
  );
  seeded.o2 = await Order.findById(o2Pair.order.id).lean();

  // O3: COMPLETED + FAILED_DELIVERY (1 tray whiteEggs = 30 eggs; 0 delivered, 30 undelivered)
  const o3Pair = await completeOrderDeliveryWithOutcome({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
    deliveredEggs: 0,
    undeliveredEggs: 30,
    damagedEggs: 0,
    undeliveredReason: "Shop closed",
  });
  await closeDelivery(o3Pair.delivery.id, "O3 failed delivery closed");
  await Delivery.updateOne(
    { _id: o3Pair.delivery.id },
    {
      $set: {
        reconciledAt: new Date("2026-12-13T07:00:00.000Z"),
        completedAt: new Date("2026-12-13T07:00:00.000Z"),
      },
    }
  );
  await Order.updateOne(
    { _id: o3Pair.order.id },
    {
      $set: {
        submittedAt: new Date("2026-12-13T04:00:00.000Z"),
        approvedAt: new Date("2026-12-13T04:15:00.000Z"),
        deliveryCreatedAt: new Date("2026-12-13T04:30:00.000Z"),
        dispatchedAt: new Date("2026-12-13T05:00:00.000Z"),
        completedAt: new Date("2026-12-13T07:00:00.000Z"),
      },
    }
  );
  seeded.o3 = await Order.findById(o3Pair.order.id).lean();

  // O4: DELIVERY_CREATED (not yet dispatched)
  const o4Raw = await checkoutOrder({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  assert.equal(
    (
      await requestJson(`/api/admin/orders/${o4Raw.id}/approve`, {
        method: "PATCH",
        jar: staffAdminJar,
        body: {},
      })
    ).response.status,
    200
  );
  const o4Create = await requestJson(
    `/api/admin/orders/${o4Raw.id}/create-delivery`,
    {
      method: "POST",
      jar: staffAdminJar,
      extraHeaders: { "Idempotency-Key": `rep-o4-${crypto.randomUUID()}` },
      body: { deliveryPersonnelId: driverUser2._id.toString() },
    }
  );
  assert.equal(o4Create.response.status, 201);
  await Order.updateOne(
    { _id: o4Raw.id },
    {
      $set: {
        submittedAt: new Date("2026-12-14T03:00:00.000Z"),
        approvedAt: new Date("2026-12-14T03:10:00.000Z"),
        deliveryCreatedAt: new Date("2026-12-14T03:20:00.000Z"),
      },
    }
  );
  seeded.o4 = await Order.findById(o4Raw.id).lean();

  // O5: DISPATCHED (in transit; NOT completed; estimate must NOT become realized revenue)
  const o5Pair = await createDispatchedOrderDelivery({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  await Order.updateOne(
    { _id: o5Pair.order.id },
    {
      $set: {
        submittedAt: new Date("2026-12-14T05:00:00.000Z"),
        approvedAt: new Date("2026-12-14T05:15:00.000Z"),
        deliveryCreatedAt: new Date("2026-12-14T05:30:00.000Z"),
        dispatchedAt: new Date("2026-12-14T06:00:00.000Z"),
      },
    }
  );
  seeded.o5 = await Order.findById(o5Pair.order.id).lean();

  // O6: APPROVED (awaiting delivery creation) + secret adminNotes
  const o6Raw = await checkoutOrder({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  assert.equal(
    (
      await requestJson(`/api/admin/orders/${o6Raw.id}/approve`, {
        method: "PATCH",
        jar: staffAdminJar,
        body: { adminNotes: "INTERNAL_ADMIN_SECRET_O6" },
      })
    ).response.status,
    200
  );
  await Order.updateOne(
    { _id: o6Raw.id },
    {
      $set: {
        submittedAt: new Date("2026-12-15T02:00:00.000Z"),
        approvedAt: new Date("2026-12-15T02:10:00.000Z"),
      },
    }
  );
  seeded.o6 = await Order.findById(o6Raw.id).lean();

  // O7: PENDING_REVIEW
  const o7Raw = await checkoutOrder({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  await Order.updateOne(
    { _id: o7Raw.id },
    { $set: { submittedAt: new Date("2026-12-15T03:00:00.000Z") } }
  );
  seeded.o7 = await Order.findById(o7Raw.id).lean();

  // O8: REJECTED + secret adminNotes
  const o8Raw = await checkoutOrder({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  assert.equal(
    (
      await requestJson(`/api/admin/orders/${o8Raw.id}/reject`, {
        method: "PATCH",
        jar: staffAdminJar,
        body: {
          rejectionReason: "Out of zone",
          adminNotes: "INTERNAL_SECRET_REJ",
        },
      })
    ).response.status,
    200
  );
  await Order.updateOne(
    { _id: o8Raw.id },
    {
      $set: {
        submittedAt: new Date("2026-12-15T04:00:00.000Z"),
        rejectedAt: new Date("2026-12-15T04:20:00.000Z"),
      },
    }
  );
  seeded.o8 = await Order.findById(o8Raw.id).lean();

  // O9: CANCELLED
  const o9Raw = await checkoutOrder({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  assert.equal(
    (
      await requestJson(`/api/shopkeeper/orders/${o9Raw.id}/cancel`, {
        method: "POST",
        jar: keeperAlphaJar,
        body: { reason: "Changed mind" },
      })
    ).response.status,
    200
  );
  await Order.updateOne(
    { _id: o9Raw.id },
    {
      $set: {
        submittedAt: new Date("2026-12-15T05:00:00.000Z"),
        cancelledAt: new Date("2026-12-15T05:10:00.000Z"),
      },
    }
  );
  seeded.o9 = await Order.findById(o9Raw.id).lean();

  // O10: EXPIRED
  const o10Raw = await checkoutOrder({
    jar: keeperAlphaJar,
    item: whiteEggs,
    trays: 1,
  });
  await Order.updateOne(
    { _id: o10Raw.id },
    { $set: { reviewDeadline: new Date(Date.now() - 60000) } }
  );
  const expRes = await requestJson("/api/admin/orders/expire-overdue", {
    method: "POST",
    jar: staffAdminJar,
    body: { limit: 10 },
  });
  assert.equal(expRes.response.status, 200);
  assert.equal(expRes.data.data.processedCount, 1);
  await Order.updateOne(
    { _id: o10Raw.id },
    {
      $set: {
        submittedAt: new Date("2026-12-15T06:00:00.000Z"),
        expiredAt: new Date("2026-12-15T07:00:00.000Z"),
      },
    }
  );
  seeded.o10 = await Order.findById(o10Raw.id).lean();
});

after(async () => {
  try {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.connection.dropDatabase();
  } finally {
    await disconnectDatabase();
  }
});

test("1. Authorization and Admin Dashboard orderOperations KPIs", async () => {
  const unauth = await requestJson("/api/reports/orders");
  assert.equal(unauth.response.status, 401);

  const shopForbidden = await requestJson("/api/reports/orders", {
    jar: keeperAlphaJar,
  });
  assert.equal(shopForbidden.response.status, 403);

  const driverForbidden = await requestJson("/api/reports/orders", {
    jar: driverJar,
  });
  assert.equal(driverForbidden.response.status, 403);

  const exportForbidden = await requestJson(
    "/api/reports/export/orders?format=csv",
    { jar: keeperAlphaJar }
  );
  assert.equal(exportForbidden.response.status, 403);

  const dashRes = await requestJson("/api/admin/dashboard", {
    jar: staffAdminJar,
  });
  assert.equal(dashRes.response.status, 200, JSON.stringify(dashRes.data));
  const ops = dashRes.data.data.orderOperations;
  assert.equal(ops.totalOrders, 10);
  assert.equal(ops.pendingReview, 1);
  assert.equal(ops.approved, 1);
  assert.equal(ops.awaitingDeliveryCreation, 1);
  assert.equal(ops.deliveryCreated, 1);
  assert.equal(ops.dispatched, 1);
  assert.equal(ops.completed, 3);
  assert.equal(ops.rejected, 1);
  assert.equal(ops.cancelled, 1);
  assert.equal(ops.expired, 1);
  assert.equal(ops.fullFulfillment, 1);
  assert.equal(ops.partialFulfillment, 1);
  assert.equal(ops.failedDelivery, 1);
});

test("2. Order operational metrics, fulfillment breakdown, duration averages & financial separation", async () => {
  const res = await requestJson(
    "/api/reports/orders?datePreset=CUSTOM&startDate=2026-12-10&endDate=2026-12-16&limit=50",
    { jar: staffAdminJar }
  );
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  const { summary, fulfillmentBreakdown, rows, charts } = res.data.data;

  assert.equal(summary.totalOrders, 10);
  assert.equal(summary.pendingReviewCount, 1);
  assert.equal(summary.approvedCount, 1);
  assert.equal(summary.deliveryCreatedCount, 1);
  assert.equal(summary.dispatchedCount, 1);
  assert.equal(summary.completedCount, 3);
  assert.equal(summary.rejectedCount, 1);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.expiredCount, 1);
  assert.equal(summary.awaitingDeliveryCreationCount, 1);
  assert.equal(summary.withLinkedDeliveryCount, 5);

  const statusSum =
    summary.pendingReviewCount +
    summary.approvedCount +
    summary.deliveryCreatedCount +
    summary.dispatchedCount +
    summary.completedCount +
    summary.rejectedCount +
    summary.cancelledCount +
    summary.expiredCount;
  assert.equal(statusSum, summary.totalOrders);

  // Ordered eggs: O1=60, O2=90, O3..O10=8*30=240 => 390
  assert.equal(fulfillmentBreakdown.fullFulfillmentCount, 1);
  assert.equal(fulfillmentBreakdown.partialFulfillmentCount, 1);
  assert.equal(fulfillmentBreakdown.failedDeliveryCount, 1);
  assert.equal(fulfillmentBreakdown.totalOrderedEggs, 390);
  assert.equal(fulfillmentBreakdown.dispatchedEggs, 180);
  assert.equal(fulfillmentBreakdown.deliveredEggs, 120);
  assert.equal(fulfillmentBreakdown.undeliveredEggs, 50);
  assert.equal(fulfillmentBreakdown.damagedEggs, 10);

  // Rows contain no duplicate orderIds & strict financial separation
  const seenIds = new Set(rows.map((r) => r.orderId));
  assert.equal(seenIds.size, 10);

  const byRef = new Map(rows.map((r) => [r.orderReference, r]));
  const r1 = byRef.get(seeded.o1.orderReference);
  assert.equal(r1.orderEstimatePaise, 36000);
  assert.equal(r1.billablePaise, 36000);
  assert.equal(r1.verifiedPaidPaise, 20000); // Pending 5000 excluded
  assert.equal(r1.outstandingPaise, 16000);

  const r2 = byRef.get(seeded.o2.orderReference);
  assert.equal(r2.orderEstimatePaise, 72000);
  assert.equal(r2.billablePaise, 48000); // Reconciled billable != checkout estimate
  assert.equal(r2.verifiedPaidPaise, 48000);
  assert.equal(r2.outstandingPaise, 0);

  const r3 = byRef.get(seeded.o3.orderReference);
  assert.equal(r3.orderEstimatePaise, 18000);
  assert.equal(r3.billablePaise, 0);
  assert.equal(r3.verifiedPaidPaise, 0);
  assert.equal(r3.outstandingPaise, 0);

  for (const unclosedRef of [
    seeded.o4.orderReference,
    seeded.o5.orderReference,
    seeded.o6.orderReference,
    seeded.o7.orderReference,
    seeded.o8.orderReference,
    seeded.o9.orderReference,
    seeded.o10.orderReference,
  ]) {
    const row = byRef.get(unclosedRef);
    assert.equal(row.orderEstimatePaise, 18000);
    assert.equal(row.billablePaise, null);
    assert.equal(row.verifiedPaidPaise, 0);
    assert.equal(row.outstandingPaise, null);
  }

  // Privacy: internal notes, keys, fingerprints, actor IDs never leaked
  const serialized = JSON.stringify(res.data);
  assert.equal(serialized.includes("INTERNAL_ADMIN_SECRET_O6"), false);
  assert.equal(serialized.includes("INTERNAL_SECRET_REJ"), false);
  for (const row of rows) {
    assert.equal(Object.hasOwn(row, "adminNotes"), false);
    assert.equal(Object.hasOwn(row, "idempotencyKey"), false);
    assert.equal(Object.hasOwn(row, "requestFingerprint"), false);
    assert.equal(Object.hasOwn(row, "reservationMetadata"), false);
  }

  assert.equal(charts.dailyOrderVolume.length, 7);

  // Delivery financial sales & payments regression: checkout estimates never appear in realized sales
  const salesRes = await requestJson(
    "/api/reports/sales?datePreset=CUSTOM&startDate=2026-12-10&endDate=2026-12-16&granularity=daily",
    { jar: superAdminJar }
  );
  assert.equal(salesRes.response.status, 200);
  assert.equal(salesRes.data.data.summary.totalBillablePaise, 84000);

  const payRes = await requestJson(
    "/api/reports/payments?datePreset=CUSTOM&startDate=2026-12-10&endDate=2026-12-16",
    { jar: superAdminJar }
  );
  assert.equal(payRes.response.status, 200);
  assert.equal(payRes.data.data.summary.totalVerifiedPaise, 68000);

  // Exact durations check on Dec 11 IST (O1 only)
  const durRes = await requestJson(
    "/api/reports/orders?dateFrom=2026-12-11&dateTo=2026-12-11",
    { jar: staffAdminJar }
  );
  assert.equal(durRes.response.status, 200);
  assert.equal(durRes.data.data.summary.totalOrders, 1);
  assert.equal(durRes.data.data.durations.approval.avgMinutes, 30);
  assert.equal(
    durRes.data.data.durations.orderToDeliveryCreation.avgMinutes,
    60
  );
  assert.equal(durRes.data.data.durations.dispatch.avgMinutes, 120);
  assert.equal(durRes.data.data.durations.completion.avgMinutes, 90);
});

test("3. IST date boundaries, search, filters, pagination & invalid filter rejection", async () => {
  // Dec 10 IST excludes O1 (18:30Z) and includes O2 (18:29:59.999Z)
  const dec10 = await requestJson(
    "/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-10",
    { jar: staffAdminJar }
  );
  assert.equal(dec10.response.status, 200);
  assert.equal(dec10.data.data.rows.length, 1);
  assert.equal(
    dec10.data.data.rows[0].orderReference,
    seeded.o2.orderReference
  );

  // dateField=completedAt on Dec 12 IST -> O2 only
  const compDec12 = await requestJson(
    "/api/reports/orders?dateField=completedAt&dateFrom=2026-12-12&dateTo=2026-12-12",
    { jar: staffAdminJar }
  );
  assert.equal(compDec12.response.status, 200);
  assert.equal(compDec12.data.data.rows.length, 1);
  assert.equal(
    compDec12.data.data.rows[0].orderReference,
    seeded.o2.orderReference
  );

  // dateField=dispatchedAt on Dec 14 IST -> O5 only
  const dispDec14 = await requestJson(
    "/api/reports/orders?dateField=dispatchedAt&dateFrom=2026-12-14&dateTo=2026-12-14",
    { jar: staffAdminJar }
  );
  assert.equal(dispDec14.response.status, 200);
  assert.equal(dispDec14.data.data.rows.length, 1);
  assert.equal(
    dispDec14.data.data.rows[0].orderReference,
    seeded.o5.orderReference
  );

  // Filters: fulfillmentOutcome, hasDelivery, shopId
  const partialRes = await requestJson(
    `/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&fulfillmentOutcome=${ORDER_FULFILLMENT_OUTCOMES.PARTIAL}`,
    { jar: staffAdminJar }
  );
  assert.equal(partialRes.data.data.rows.length, 1);
  assert.equal(
    partialRes.data.data.rows[0].orderReference,
    seeded.o2.orderReference
  );

  const hasDelTrue = await requestJson(
    "/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&hasDelivery=true",
    { jar: staffAdminJar }
  );
  const hasDelFalse = await requestJson(
    "/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&hasDelivery=false",
    { jar: staffAdminJar }
  );
  assert.equal(hasDelTrue.data.data.summary.totalOrders, 5);
  assert.equal(hasDelFalse.data.data.summary.totalOrders, 5);

  const shopFilter = await requestJson(
    `/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&shopId=${shopFormula._id.toString()}`,
    { jar: staffAdminJar }
  );
  assert.equal(shopFilter.data.data.rows.length, 1);
  assert.equal(
    shopFilter.data.data.rows[0].orderReference,
    seeded.o2.orderReference
  );

  // Search by linkedDeliveryReference, item name & status
  const byDelRef = await requestJson(
    `/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&search=${encodeURIComponent(
      seeded.o1.linkedDeliveryReference
    )}`,
    { jar: staffAdminJar }
  );
  assert.equal(byDelRef.data.data.rows.length, 1);
  assert.equal(
    byDelRef.data.data.rows[0].orderReference,
    seeded.o1.orderReference
  );

  const byItem = await requestJson(
    `/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&search=${encodeURIComponent(
      "Report Brown"
    )}`,
    { jar: staffAdminJar }
  );
  assert.equal(byItem.data.data.rows.length, 1);
  assert.equal(
    byItem.data.data.rows[0].orderReference,
    seeded.o2.orderReference
  );

  // Deterministic pagination (no overlaps)
  const p1 = await requestJson(
    "/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&page=1&limit=4&sortBy=submittedAt&sortOrder=desc",
    { jar: staffAdminJar }
  );
  const p2 = await requestJson(
    "/api/reports/orders?dateFrom=2026-12-10&dateTo=2026-12-16&page=2&limit=4&sortBy=submittedAt&sortOrder=desc",
    { jar: staffAdminJar }
  );
  assert.equal(p1.data.data.rows.length, 4);
  assert.equal(p2.data.data.rows.length, 4);
  assert.equal(p1.data.meta.pagination.totalPages, 3);
  const p1Ids = new Set(p1.data.data.rows.map((r) => r.orderId));
  for (const r of p2.data.data.rows) {
    assert.equal(p1Ids.has(r.orderId), false);
  }

  // Bounded limit check via service helper
  const capped = await getOrdersReport(
    { dateFrom: "2026-12-10", dateTo: "2026-12-16" },
    { unpaginatedLimit: 3 }
  );
  assert.equal(capped.rows.length, 3);
  assert.ok(MAX_EXPORT_ROWS > 0);

  // Invalid queries rejected (400)
  const invalidPaths = [
    "/api/reports/orders?dateField=internalNotes",
    "/api/reports/orders?dateFrom=2026-02-30&dateTo=2026-03-01",
    "/api/reports/orders?dateFrom=2026-12-15&dateTo=2026-12-10",
    "/api/reports/orders?dateFrom=2026-12-10",
    "/api/reports/orders?startDate=2026-12-10&dateFrom=2026-12-10&dateTo=2026-12-12",
    "/api/reports/orders?sortBy=adminNotes",
    "/api/reports/orders?fulfillmentOutcome=INVALID",
    `/api/reports/orders?orderStatus=UNKNOWN`,
  ];
  for (const badPath of invalidPaths) {
    const badRes = await requestJson(badPath, { jar: staffAdminJar });
    assert.equal(
      badRes.response.status,
      400,
      `Expected 400 for ${badPath}, got ${badRes.response.status}`
    );
  }
});

test("4. Order CSV & XLSX exports, formula injection sanitization & filter adherence", async () => {
  const csvRes = await requestBinary(
    "/api/reports/export/orders?format=csv&dateFrom=2026-12-10&dateTo=2026-12-16",
    { jar: staffAdminJar }
  );
  assert.equal(csvRes.response.status, 200);
  assert.match(csvRes.response.headers.get("content-type"), /text\/csv/i);
  assert.match(
    csvRes.response.headers.get("content-disposition"),
    /orders-report_2026-12-10_to_2026-12-16\.csv/
  );
  const csvText = csvRes.buffer.toString("utf8");
  assert.equal(csvText.charCodeAt(0), 0xfeff);
  assert.ok(csvText.includes(seeded.o1.orderReference));
  assert.ok(csvText.includes(seeded.o2.orderReference));
  assert.ok(csvText.includes("Order Estimate"));
  assert.ok(csvText.includes("Auth Billable"));
  assert.ok(csvText.includes("Verified Paid"));
  assert.ok(csvText.includes("'=SUM(1+1) Formula Shop"));
  assert.equal(csvText.includes("INTERNAL_ADMIN_SECRET_O6"), false);
  assert.equal(csvText.includes("INTERNAL_SECRET_REJ"), false);

  const xlsxRes = await requestBinary(
    `/api/reports/export/orders?format=xlsx&dateFrom=2026-12-10&dateTo=2026-12-16&fulfillmentOutcome=${ORDER_FULFILLMENT_OUTCOMES.PARTIAL}`,
    { jar: staffAdminJar }
  );
  assert.equal(xlsxRes.response.status, 200);
  assert.match(
    xlsxRes.response.headers.get("content-type"),
    /spreadsheetml\.sheet/i
  );
  assert.match(
    xlsxRes.response.headers.get("content-disposition"),
    /orders-report_2026-12-10_to_2026-12-16\.xlsx/
  );

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxRes.buffer);
  const ws = wb.getWorksheet("Report");
  assert.ok(ws);

  let foundFormulaSanitized = false;
  let foundO1 = false;
  ws.eachRow((row) => {
    const refCell = String(row.getCell(1).value ?? "");
    const shopCell = String(row.getCell(3).value ?? "");
    if (shopCell === "'=SUM(1+1) Formula Shop") foundFormulaSanitized = true;
    if (refCell === seeded.o1.orderReference) foundO1 = true;
  });
  assert.equal(foundFormulaSanitized, true);
  assert.equal(foundO1, false);
});
