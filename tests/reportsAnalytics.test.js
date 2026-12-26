import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import dotenv from "dotenv";
import ExcelJS from "exceljs";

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
  "green_valley_eggs_test_reports"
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
const InventoryItem = (await import("../src/models/InventoryItem.js")).default;
const InventoryMovement = (await import("../src/models/InventoryMovement.js"))
  .default;
const Delivery = (await import("../src/models/Delivery.js")).default;
const DeliveryReconciliation = (
  await import("../src/models/DeliveryReconciliation.js")
).default;
const WarehouseReturn = (await import("../src/models/WarehouseReturn.js"))
  .default;
const PaymentRecord = (await import("../src/models/PaymentRecord.js")).default;
const Counter = (await import("../src/models/Counter.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const { sanitizeSpreadsheetText } = await import(
  "../src/services/reportExportService.js"
);
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  ASSIGNMENT_HISTORY_OUTCOMES,
  ASSIGNMENT_STATUSES,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_VERIFICATION_STATUSES,
  PRICE_SOURCES,
  RECONCILIATION_STATUSES,
  RESERVATION_STATUSES,
  RETURN_STATUSES,
  WAREHOUSE_SURPLUS_CLASSIFICATIONS,
  WAREHOUSE_VARIANCE_TYPES,
} = await import("../src/constants/delivery.js");
const {
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
  PHYSICAL_STOCK_MOVEMENT_TYPES,
  RESERVATION_MOVEMENT_TYPES,
  WRITE_OFF_MOVEMENT_TYPES,
} = await import("../src/constants/inventory.js");
const {
  classifyMovementReportCategory,
  MOVEMENT_REPORT_CATEGORIES,
} = await import("../src/constants/reports.js");

let server;
let baseUrl;
let superAdmin;
let staffAdmin;
let driverA;
let driverB;
let shopActive;
let shopInactive;
let shopFormula;
let whiteEggs;
let brownEggs;
let legacyEggs;
let superAdminJar = {};
let staffAdminJar = {};
let driverAJar = {};

let mismatchDeliveryId;
let batchDeliveriesCreated = 0;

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

const loginUser = async (email, password) => {
  const res = await requestJson("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(res.response.status, 200, `Login failed for ${email}`);
  return res.jar;
};

const buildSnap = (shop) => ({
  shopName: shop.shopName,
  ownerName: shop.ownerName,
  phone: shop.phone,
  address: shop.address,
  area: shop.area || "",
  city: shop.city,
  state: shop.state || "",
  pincode: shop.pincode || "",
  latitude: null,
  longitude: null,
});

before(async () => {
  await connectDatabase();
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(),
    Shop.init(),
    InventoryItem.init(),
    InventoryMovement.init(),
    Delivery.init(),
    DeliveryReconciliation.init(),
    WarehouseReturn.init(),
    PaymentRecord.init(),
    Counter.init(),
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  const adminPass = "RepAdmin!2026#";
  const driverPass = "RepDriver!2026#";

  superAdmin = await User.create({
    fullName: "Reports Super Admin",
    email: "rep.super@example.com",
    phone: "+919600000001",
    password: adminPass,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  staffAdmin = await User.create({
    fullName: "Reports Staff Admin",
    email: "rep.admin@example.com",
    phone: "+919600000002",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverA = await User.create({
    fullName: "Report Driver A",
    email: "rep.driver.a@example.com",
    phone: "+919600000003",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  driverB = await User.create({
    fullName: "Report Driver B",
    email: "rep.driver.b@example.com",
    phone: "+919600000004",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  shopActive = await Shop.create({
    shopName: "Cauvery Provisions",
    ownerName: "Ramesh Rao",
    phone: "+919666000101",
    address: "10 Gandhi Bazaar",
    city: "Bengaluru",
    status: "ACTIVE",
    createdBy: superAdmin._id,
    updatedBy: superAdmin._id,
  });

  shopInactive = await Shop.create({
    shopName: "Old Heritage Grocers",
    ownerName: "Lakshmi Devi",
    phone: "+919666000102",
    address: "20 Market Road",
    city: "Mysuru",
    status: "INACTIVE",
    deactivatedAt: new Date("2026-12-19T10:00:00.000Z"),
    deactivatedBy: superAdmin._id,
    deactivationReason: "Closed branch",
    createdBy: superAdmin._id,
    updatedBy: superAdmin._id,
  });

  shopFormula = await Shop.create({
    shopName: "=CMD|'/C calc'!A0",
    ownerName: "+HYPERLINK(\"http://evil\",\"click\")",
    phone: "+919666000103",
    address: "99 Bypass Lane",
    city: "@EvilCity",
    status: "ACTIVE",
    createdBy: superAdmin._id,
    updatedBy: superAdmin._id,
  });

  whiteEggs = await InventoryItem.create({
    itemName: "Report White Eggs",
    normalizedName: "report white eggs",
    eggType: "WHITE_EGGS",
    grade: "LARGE",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 5000,
    reservedBaseEggs: 300,
    availableBaseEggs: 4700,
    minimumStockBaseEggs: 600,
    minimumStockConfig: { inputQuantity: 20, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 600, // Later changed to verify frozen snapshots hold!
    isActive: true,
    createdBy: superAdmin._id,
    lastUpdatedBy: superAdmin._id,
  });

  brownEggs = await InventoryItem.create({
    itemName: "Report Brown Eggs",
    normalizedName: "report brown eggs",
    eggType: "BROWN_EGGS",
    grade: "MEDIUM",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 24, traysPerBox: 8, traysPerRack: 10 },
    totalBaseEggs: 240,
    reservedBaseEggs: 0,
    availableBaseEggs: 240, // triggers low stock (<= 300)
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 800,
    isActive: true,
    createdBy: superAdmin._id,
    lastUpdatedBy: superAdmin._id,
  });

  legacyEggs = await InventoryItem.create({
    itemName: "Report Legacy Unpriced",
    normalizedName: "report legacy unpriced",
    eggType: "COUNTRY_EGGS",
    grade: "STANDARD",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 900,
    reservedBaseEggs: 0,
    availableBaseEggs: 900,
    minimumStockBaseEggs: 150,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: null,
    isActive: false,
    createdBy: superAdmin._id,
    lastUpdatedBy: superAdmin._id,
  });

  // ------------------------------------------------------------------
  // Construct deterministic multi-period operational fixtures
  // Reporting test window will target: 2026-12-15 to 2026-12-20 IST
  // ------------------------------------------------------------------

  // Delivery D1 (BEFORE period): 2026-12-10T12:00:00Z = 2026-12-10 17:30 IST
  // Delivered 200 white @ 600p => Billable = 120,000 paise.
  // Verified paid on 2026-12-12T10:00:00Z => 50,000 paise => Opening receivables = 70,000 paise!
  const d1 = await Delivery.create({
    deliveryReference: "DEL-REP-001",
    shop: shopActive._id,
    shopSnapshot: buildSnap(shopActive),
    assignedDeliveryPersonnel: driverA._id,
    deliveryStatus: DELIVERY_STATUSES.COMPLETED,
    assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
    reservationStatus: RESERVATION_STATUSES.DISPATCHED,
    reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
    returnStatus: RETURN_STATUSES.NOT_REQUIRED,
    paymentStatus: DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID,
    assignedAt: new Date("2026-12-10T08:00:00.000Z"),
    acceptedAt: new Date("2026-12-10T08:10:00.000Z"),
    dispatchedAt: new Date("2026-12-10T09:00:00.000Z"),
    reachedShopAt: new Date("2026-12-10T10:00:00.000Z"),
    reconciliationSubmittedAt: new Date("2026-12-10T10:30:00.000Z"),
    reconciledAt: new Date("2026-12-10T12:00:00.000Z"),
    completedAt: new Date("2026-12-12T11:00:00.000Z"),
    closedAt: new Date("2026-12-12T11:00:00.000Z"),
    totalAmountDuePaise: 120000,
    verifiedPaidPaise: 50000,
    pendingVerificationPaise: 0,
    rejectedPaymentPaise: 0,
    outstandingPaise: 70000,
    creditClosure: {
      authorized: true,
      reason: "Approved Net-7 credit",
      authorizedBy: superAdmin._id,
      authorizedAt: new Date("2026-12-12T11:00:00.000Z"),
      outstandingBalanceAtClosurePaise: 70000,
    },
    items: [
      {
        inventoryItem: whiteEggs._id,
        itemNameSnapshot: whiteEggs.itemName,
        eggTypeSnapshot: whiteEggs.eggType,
        gradeSnapshot: whiteEggs.grade,
        packagingSnapshot: whiteEggs.packagingConfig,
        requestedQuantity: 200,
        requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        conversionFactorUsed: 1,
        neededEggs: 200,
        dispatchedEggs: 200,
        pricePerEggPaise: 600,
        priceSource: PRICE_SOURCES.CATALOG,
      },
    ],
    totalRequestedBaseEggs: 200,
    assignmentHistory: [
      {
        cycle: 1,
        deliveryPersonnel: driverB._id,
        assignedBy: superAdmin._id,
        assignedAt: new Date("2026-12-10T07:30:00.000Z"),
        expiresAt: new Date("2026-12-10T08:00:00.000Z"),
        outcome: ASSIGNMENT_HISTORY_OUTCOMES.REJECTED,
        respondedAt: new Date("2026-12-10T07:45:00.000Z"),
        reason: "Vehicle maintenance",
      },
      {
        cycle: 2,
        deliveryPersonnel: driverA._id,
        assignedBy: superAdmin._id,
        assignedAt: new Date("2026-12-10T08:00:00.000Z"),
        expiresAt: new Date("2026-12-10T08:30:00.000Z"),
        outcome: ASSIGNMENT_HISTORY_OUTCOMES.ACCEPTED,
        respondedAt: new Date("2026-12-10T08:10:00.000Z"),
      },
    ],
    createdBy: superAdmin._id,
    lastUpdatedBy: superAdmin._id,
    createdAt: new Date("2026-12-10T07:30:00.000Z"),
  });

  const rec1 = await DeliveryReconciliation.create({
    delivery: d1._id,
    deliveryReference: d1.deliveryReference,
    shop: shopActive._id,
    shopSnapshot: buildSnap(shopActive),
    assignedDeliveryPersonnel: driverA._id,
    status: RECONCILIATION_STATUSES.APPROVED,
    submissionCount: 1,
    originalSubmittedAt: new Date("2026-12-10T10:30:00.000Z"),
    submittedAt: new Date("2026-12-10T10:30:00.000Z"),
    submittedBy: driverA._id,
    reviewedAt: new Date("2026-12-10T12:00:00.000Z"),
    reviewedBy: superAdmin._id,
    items: [
      {
        inventoryItem: whiteEggs._id,
        itemNameSnapshot: whiteEggs.itemName,
        eggTypeSnapshot: whiteEggs.eggType,
        gradeSnapshot: whiteEggs.grade,
        requestedQuantitySnapshot: 200,
        requestedUnitSnapshot: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        dispatchedEggs: 200,
        deliveredEggs: 200,
        undeliveredEggs: 0,
        damagedEggs: 0,
        pendingWarehouseReturnEggs: 0,
        pendingDamageWriteOffEggs: 0,
      },
    ],
    totals: {
      dispatchedEggs: 200,
      deliveredEggs: 200,
      undeliveredEggs: 0,
      damagedEggs: 0,
      pendingWarehouseReturnEggs: 0,
      pendingDamageWriteOffEggs: 0,
    },
  });
  d1.reconciliation = rec1._id;
  await d1.save();

  await PaymentRecord.create({
    delivery: d1._id,
    deliveryReference: d1.deliveryReference,
    reconciliation: rec1._id,
    shop: shopActive._id,
    shopSnapshot: buildSnap(shopActive),
    assignedDeliveryPersonnel: driverA._id,
    submittedBy: driverA._id,
    submittedByRole: ROLES.DELIVERY_PERSONNEL,
    submittedAt: new Date("2026-12-12T09:00:00.000Z"),
    amountPaise: 50000,
    paymentMethod: PAYMENT_METHODS.CASH,
    verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
    verifiedBy: superAdmin._id,
    verifiedAt: new Date("2026-12-12T10:00:00.000Z"),
  });

  // ------------------------------------------------------------------
  // Delivery D2 (IST BOUNDARY & IN PERIOD + MISMATCH CHECK):
  // Created: 2026-12-15T18:30:00Z = 2026-12-16 00:00:00 IST (Dec 16 IST!)
  // Multi-item (white 50 @ frozen override 500p = 25000, brown 40 @ 800p = 32000 => Total = 57,000p)
  // Plus shop damaged = 10, undelivered = 100 -> Return: driverRet=70, drvShort=30, whRec=85 (sound 80, dmg 5, surplus +15, missing 15)
  // Payments on Dec 18 IST: Verified UPI 20,000p, Verified CASH 15,000p (at 2026-12-18T12:00Z), Pending CASH 10,000p, Rejected UPI 5,000p!
  // Plus deliberate summary mismatch on cached verifiedPaidPaise (store 30,000 instead of 35,000) to test consistency audit!
  // ------------------------------------------------------------------
  const d2 = await Delivery.create({
    deliveryReference: "DEL-REP-002",
    shop: shopInactive._id,
    shopSnapshot: buildSnap(shopInactive),
    assignedDeliveryPersonnel: driverA._id,
    deliveryStatus: DELIVERY_STATUSES.COMPLETED,
    assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
    reservationStatus: RESERVATION_STATUSES.DISPATCHED,
    reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
    returnStatus: RETURN_STATUSES.CONFIRMED,
    paymentStatus: DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION,
    assignedAt: new Date("2026-12-15T18:35:00.000Z"),
    acceptedAt: new Date("2026-12-15T18:40:00.000Z"),
    dispatchedAt: new Date("2026-12-16T04:00:00.000Z"),
    reachedShopAt: new Date("2026-12-16T05:00:00.000Z"),
    reconciliationSubmittedAt: new Date("2026-12-16T05:20:00.000Z"), // 20 min delay
    reconciledAt: new Date("2026-12-16T06:00:00.000Z"),
    returnSubmittedAt: new Date("2026-12-16T08:00:00.000Z"),
    returnConfirmedAt: new Date("2026-12-16T09:00:00.000Z"),
    completedAt: new Date("2026-12-16T10:00:00.000Z"), // 360 min completion
    closedAt: new Date("2026-12-16T10:00:00.000Z"),
    totalAmountDuePaise: 57000,
    verifiedPaidPaise: 30000, // Deliberate mismatch vs 35000 real verified!
    pendingVerificationPaise: 10000,
    rejectedPaymentPaise: 5000,
    outstandingPaise: 27000,
    items: [
      {
        inventoryItem: whiteEggs._id,
        itemNameSnapshot: whiteEggs.itemName,
        eggTypeSnapshot: whiteEggs.eggType,
        gradeSnapshot: whiteEggs.grade,
        packagingSnapshot: whiteEggs.packagingConfig,
        requestedQuantity: 160,
        requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        conversionFactorUsed: 1,
        neededEggs: 160,
        dispatchedEggs: 160,
        pricePerEggPaise: 500, // Override frozen snapshot
        priceSource: PRICE_SOURCES.ADMIN_OVERRIDE,
        priceOverrideReason: "Bulk discount",
      },
      {
        inventoryItem: brownEggs._id,
        itemNameSnapshot: brownEggs.itemName,
        eggTypeSnapshot: brownEggs.eggType,
        gradeSnapshot: brownEggs.grade,
        packagingSnapshot: brownEggs.packagingConfig,
        requestedQuantity: 40,
        requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        conversionFactorUsed: 1,
        neededEggs: 40,
        dispatchedEggs: 40,
        pricePerEggPaise: 800,
        priceSource: PRICE_SOURCES.CATALOG,
      },
    ],
    totalRequestedBaseEggs: 200,
    createdBy: superAdmin._id,
    lastUpdatedBy: superAdmin._id,
    createdAt: new Date("2026-12-15T18:30:00.000Z"), // Exactly 00:00:00 IST Dec 16!
  });
  mismatchDeliveryId = d2._id.toString();

  const rec2 = await DeliveryReconciliation.create({
    delivery: d2._id,
    deliveryReference: d2.deliveryReference,
    shop: shopInactive._id,
    shopSnapshot: buildSnap(shopInactive),
    assignedDeliveryPersonnel: driverA._id,
    status: RECONCILIATION_STATUSES.APPROVED,
    submissionCount: 2,
    originalSubmittedAt: new Date("2026-12-16T05:20:00.000Z"),
    submittedAt: new Date("2026-12-16T05:45:00.000Z"),
    submittedBy: driverA._id,
    reviewedAt: new Date("2026-12-16T06:00:00.000Z"),
    reviewedBy: superAdmin._id,
    items: [
      {
        inventoryItem: whiteEggs._id,
        itemNameSnapshot: whiteEggs.itemName,
        eggTypeSnapshot: whiteEggs.eggType,
        gradeSnapshot: whiteEggs.grade,
        requestedQuantitySnapshot: 160,
        requestedUnitSnapshot: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        dispatchedEggs: 160,
        deliveredEggs: 50,
        undeliveredEggs: 100,
        damagedEggs: 10,
        pendingWarehouseReturnEggs: 100,
        pendingDamageWriteOffEggs: 10,
        undeliveredReason: "Reduced order",
        damagedReason: "10 broken in transit",
      },
      {
        inventoryItem: brownEggs._id,
        itemNameSnapshot: brownEggs.itemName,
        eggTypeSnapshot: brownEggs.eggType,
        gradeSnapshot: brownEggs.grade,
        requestedQuantitySnapshot: 40,
        requestedUnitSnapshot: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        dispatchedEggs: 40,
        deliveredEggs: 40,
        undeliveredEggs: 0,
        damagedEggs: 0,
        pendingWarehouseReturnEggs: 0,
        pendingDamageWriteOffEggs: 0,
      },
    ],
    totals: {
      dispatchedEggs: 200,
      deliveredEggs: 90,
      undeliveredEggs: 100,
      damagedEggs: 10,
      pendingWarehouseReturnEggs: 100,
      pendingDamageWriteOffEggs: 10,
    },
  });
  d2.reconciliation = rec2._id;

  const wr2 = await WarehouseReturn.create({
    delivery: d2._id,
    deliveryReference: d2.deliveryReference,
    reconciliation: rec2._id,
    shop: shopInactive._id,
    shopSnapshot: buildSnap(shopInactive),
    assignedDeliveryPersonnel: driverA._id,
    status: RETURN_STATUSES.CONFIRMED,
    submissionCount: 1,
    originalSubmittedAt: new Date("2026-12-16T08:00:00.000Z"),
    submittedAt: new Date("2026-12-16T08:00:00.000Z"),
    submittedBy: driverA._id,
    inspectedAt: new Date("2026-12-16T09:00:00.000Z"),
    inspectedBy: superAdmin._id,
    hasDiscrepancy: true,
    hasShortage: true,
    hasSurplus: true,
    items: [
      {
        inventoryItem: whiteEggs._id,
        itemNameSnapshot: whiteEggs.itemName,
        eggTypeSnapshot: whiteEggs.eggType,
        gradeSnapshot: whiteEggs.grade,
        approvedUndeliveredEggs: 100,
        approvedReconciledDamagedEggs: 10,
        driverReturnedEggs: 70,
        driverShortageEggs: 30,
        driverDiscrepancyReason: "30 seemed missing",
        warehouseReceivedEggs: 85,
        acceptedSoundEggs: 80,
        rejectedDamagedEggs: 5,
        warehouseVarianceEggs: -15,
        varianceType: WAREHOUSE_VARIANCE_TYPES.SURPLUS,
        warehouseShortageEggs: 0,
        warehouseSurplusEggs: 15,
        surplusAuthorized: true,
        surplusClassification:
          WAREHOUSE_SURPLUS_CLASSIFICATIONS.LATE_TRUCK_RECOVERY,
        surplusReason: "Found 15 extra eggs on side tray",
        surplusAuthorizedBy: superAdmin._id,
        surplusAuthorizedAt: new Date("2026-12-16T09:00:00.000Z"),
        finalMissingEggs: 15,
        discrepancyReason: "15 remained unaccounted",
        damageInspectionReason: "5 cracked at unloading dock",
      },
      {
        inventoryItem: brownEggs._id,
        itemNameSnapshot: brownEggs.itemName,
        eggTypeSnapshot: brownEggs.eggType,
        gradeSnapshot: brownEggs.grade,
        approvedUndeliveredEggs: 0,
        approvedReconciledDamagedEggs: 0,
        driverReturnedEggs: 0,
        driverShortageEggs: 0,
        warehouseReceivedEggs: 0,
        acceptedSoundEggs: 0,
        rejectedDamagedEggs: 0,
        warehouseVarianceEggs: 0,
        varianceType: WAREHOUSE_VARIANCE_TYPES.NONE,
        warehouseShortageEggs: 0,
        warehouseSurplusEggs: 0,
        surplusAuthorized: false,
        finalMissingEggs: 0,
      },
    ],
    totals: {
      approvedUndeliveredEggs: 100,
      driverReturnedEggs: 70,
      driverShortageEggs: 30,
      warehouseReceivedEggs: 85,
      acceptedSoundEggs: 80,
      rejectedDamagedEggs: 5,
      warehouseVarianceEggs: -15,
      varianceType: WAREHOUSE_VARIANCE_TYPES.SURPLUS,
      warehouseShortageEggs: 0,
      warehouseSurplusEggs: 15,
      finalMissingEggs: 15,
    },
    submissions: [
      {
        submissionNumber: 1,
        submittedBy: driverA._id,
        submittedAt: new Date("2026-12-16T08:00:00.000Z"),
        items: [
          {
            inventoryItem: whiteEggs._id,
            itemNameSnapshot: whiteEggs.itemName,
            approvedUndeliveredEggs: 100,
            driverReturnedEggs: 70,
            driverShortageEggs: 30,
            driverDiscrepancyReason: "30 seemed missing",
          },
          {
            inventoryItem: brownEggs._id,
            itemNameSnapshot: brownEggs.itemName,
            approvedUndeliveredEggs: 0,
            driverReturnedEggs: 0,
            driverShortageEggs: 0,
          },
        ],
      },
    ],
  });
  d2.warehouseReturn = wr2._id;
  await d2.save();

  await PaymentRecord.create([
    {
      delivery: d2._id,
      deliveryReference: d2.deliveryReference,
      reconciliation: rec2._id,
      shop: shopInactive._id,
      shopSnapshot: buildSnap(shopInactive),
      assignedDeliveryPersonnel: driverA._id,
      submittedBy: driverA._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: new Date("2026-12-17T10:00:00.000Z"),
      amountPaise: 20000,
      paymentMethod: PAYMENT_METHODS.UPI,
      transactionReference: "UTR-REP-001",
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
      verifiedBy: superAdmin._id,
      verifiedAt: new Date("2026-12-18T12:00:00.000Z"),
    },
    {
      delivery: d2._id,
      deliveryReference: d2.deliveryReference,
      reconciliation: rec2._id,
      shop: shopInactive._id,
      shopSnapshot: buildSnap(shopInactive),
      assignedDeliveryPersonnel: driverA._id,
      submittedBy: driverA._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: new Date("2026-12-18T11:00:00.000Z"),
      amountPaise: 15000,
      paymentMethod: PAYMENT_METHODS.CASH,
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
      verifiedBy: superAdmin._id,
      verifiedAt: new Date("2026-12-18T12:30:00.000Z"),
    },
    {
      delivery: d2._id,
      deliveryReference: d2.deliveryReference,
      reconciliation: rec2._id,
      shop: shopInactive._id,
      shopSnapshot: buildSnap(shopInactive),
      assignedDeliveryPersonnel: driverA._id,
      submittedBy: driverA._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: new Date("2026-12-18T14:00:00.000Z"),
      amountPaise: 10000,
      paymentMethod: PAYMENT_METHODS.CASH,
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
    },
    {
      delivery: d2._id,
      deliveryReference: d2.deliveryReference,
      reconciliation: rec2._id,
      shop: shopInactive._id,
      shopSnapshot: buildSnap(shopInactive),
      assignedDeliveryPersonnel: driverA._id,
      submittedBy: driverA._id,
      submittedByRole: ROLES.DELIVERY_PERSONNEL,
      submittedAt: new Date("2026-12-18T08:00:00.000Z"),
      amountPaise: 5000,
      paymentMethod: PAYMENT_METHODS.UPI,
      transactionReference: "UTR-BAD-001",
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.REJECTED,
      verifiedBy: superAdmin._id,
      verifiedAt: new Date("2026-12-18T09:00:00.000Z"),
      rejectionReason: "Unmatched UTR",
    },
  ]);

  // Inventory movements in window (stock-mutating + 0-delta write-offs)
  await InventoryMovement.create([
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.DECREASE,
      enteredQuantity: 160,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: -160,
      previousBaseQuantity: 5000,
      newBaseQuantity: 4840,
      reason: "Dispatched DEL-REP-002",
      referenceType: "DELIVERY",
      referenceId: d2._id,
      deliveryReference: d2.deliveryReference,
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: `rep-test-disp-${d2._id}`,
      performedBy: superAdmin._id,
      createdAt: new Date("2026-12-16T04:00:00.000Z"),
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.RETURN_IN,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
      enteredQuantity: 80,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 80,
      affectedBaseEggs: 80,
      previousBaseQuantity: 4840,
      newBaseQuantity: 4920,
      reason: "Confirmed sound return DEL-REP-002",
      referenceType: "DELIVERY",
      referenceId: d2._id,
      deliveryReference: d2.deliveryReference,
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: `rep-test-ret-${d2._id}`,
      performedBy: superAdmin._id,
      createdAt: new Date("2026-12-16T09:00:00.000Z"),
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.NONE,
      enteredQuantity: 5,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 0,
      affectedBaseEggs: 5,
      previousBaseQuantity: 4920,
      newBaseQuantity: 4920,
      reason: "Dock damaged write-off",
      referenceType: "DELIVERY",
      referenceId: d2._id,
      deliveryReference: d2.deliveryReference,
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: `rep-test-dmg-${d2._id}`,
      performedBy: superAdmin._id,
      createdAt: new Date("2026-12-16T09:00:00.000Z"),
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.NONE,
      enteredQuantity: 15,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 0,
      affectedBaseEggs: 15,
      previousBaseQuantity: 4920,
      newBaseQuantity: 4920,
      reason: "Net shortage write-off",
      referenceType: "DELIVERY",
      referenceId: d2._id,
      deliveryReference: d2.deliveryReference,
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: `rep-test-sht-${d2._id}`,
      performedBy: superAdmin._id,
      createdAt: new Date("2026-12-16T09:00:00.000Z"),
    },
  ]);

  // Delivery D3 (LEGACY UNPRICED on shopFormula to test formula injection & unpriced exclusion!)
  // Created just before midnight IST: 2026-12-15T18:29:59Z = Dec 15 23:59:59 IST!
  // Reconciled Dec 17 IST: delivered 30 legacy eggs (pricePerEggPaise: null)
  const d3 = await Delivery.create({
    deliveryReference: "DEL-REP-003",
    shop: shopFormula._id,
    shopSnapshot: buildSnap(shopFormula),
    assignedDeliveryPersonnel: driverA._id,
    deliveryStatus: DELIVERY_STATUSES.COMPLETED,
    assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
    reservationStatus: RESERVATION_STATUSES.DISPATCHED,
    reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
    returnStatus: RETURN_STATUSES.NOT_REQUIRED,
    paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    reconciledAt: new Date("2026-12-17T06:00:00.000Z"),
    completedAt: new Date("2026-12-17T08:00:00.000Z"), // missing dispatchedAt -> excluded from completion timing!
    closedAt: new Date("2026-12-17T08:00:00.000Z"),
    totalAmountDuePaise: null,
    legacyUnpricedClosure: {
      authorized: true,
      reason: "Pre-pricing batch",
      authorizedBy: superAdmin._id,
      authorizedAt: new Date("2026-12-17T08:00:00.000Z"),
    },
    items: [
      {
        inventoryItem: legacyEggs._id,
        itemNameSnapshot: legacyEggs.itemName,
        eggTypeSnapshot: legacyEggs.eggType,
        gradeSnapshot: legacyEggs.grade,
        packagingSnapshot: legacyEggs.packagingConfig,
        requestedQuantity: 30,
        requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        conversionFactorUsed: 1,
        neededEggs: 30,
        dispatchedEggs: 30,
        pricePerEggPaise: null,
        priceSource: PRICE_SOURCES.UNPRICED,
      },
    ],
    totalRequestedBaseEggs: 30,
    createdBy: superAdmin._id,
    lastUpdatedBy: superAdmin._id,
    createdAt: new Date("2026-12-15T18:29:59.000Z"), // 23:59:59 IST Dec 15
  });

  const rec3 = await DeliveryReconciliation.create({
    delivery: d3._id,
    deliveryReference: d3.deliveryReference,
    shop: shopFormula._id,
    shopSnapshot: buildSnap(shopFormula),
    assignedDeliveryPersonnel: driverA._id,
    status: RECONCILIATION_STATUSES.APPROVED,
    submissionCount: 1,
    originalSubmittedAt: new Date("2026-12-17T05:00:00.000Z"),
    submittedAt: new Date("2026-12-17T05:00:00.000Z"),
    submittedBy: driverA._id,
    reviewedAt: new Date("2026-12-17T06:00:00.000Z"),
    reviewedBy: superAdmin._id,
    items: [
      {
        inventoryItem: legacyEggs._id,
        itemNameSnapshot: legacyEggs.itemName,
        eggTypeSnapshot: legacyEggs.eggType,
        gradeSnapshot: legacyEggs.grade,
        requestedQuantitySnapshot: 30,
        requestedUnitSnapshot: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        dispatchedEggs: 30,
        deliveredEggs: 30,
        undeliveredEggs: 0,
        damagedEggs: 0,
        pendingWarehouseReturnEggs: 0,
        pendingDamageWriteOffEggs: 0,
      },
    ],
    totals: {
      dispatchedEggs: 30,
      deliveredEggs: 30,
      undeliveredEggs: 0,
      damagedEggs: 0,
      pendingWarehouseReturnEggs: 0,
      pendingDamageWriteOffEggs: 0,
    },
  });
  d3.reconciliation = rec3._id;
  await d3.save();

  // Delivery D4 (260 additional synthetic CREATED deliveries on Dec 19 to test large chunked export & index performance)
  const bulkDocs = [];
  for (let i = 1; i <= 260; i++) {
    bulkDocs.push({
      deliveryReference: `DEL-BULK-${String(i).padStart(4, "0")}`,
      shop: shopActive._id,
      shopSnapshot: buildSnap(shopActive),
      assignedDeliveryPersonnel: driverB._id,
      deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
      assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
      reservationStatus: RESERVATION_STATUSES.RESERVED,
      items: [
        {
          inventoryItem: whiteEggs._id,
          itemNameSnapshot: whiteEggs.itemName,
          eggTypeSnapshot: whiteEggs.eggType,
          gradeSnapshot: whiteEggs.grade,
          packagingSnapshot: whiteEggs.packagingConfig,
          requestedQuantity: 10,
          requestedUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
          conversionFactorUsed: 1,
          neededEggs: 10,
          dispatchedEggs: 0,
          pricePerEggPaise: 600,
          priceSource: PRICE_SOURCES.CATALOG,
        },
      ],
      totalRequestedBaseEggs: 10,
      createdBy: superAdmin._id,
      lastUpdatedBy: superAdmin._id,
      createdAt: new Date("2026-12-19T10:00:00.000Z"),
    });
  }
  await Delivery.insertMany(bulkDocs);
  batchDeliveriesCreated = 260;

  // Later catalog price change MUST NOT alter historical Sales Report calculations for D2!
  await InventoryItem.findByIdAndUpdate(whiteEggs._id, {
    $set: { pricePerEggPaise: 999 },
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  superAdminJar = await loginUser("rep.super@example.com", adminPass);
  staffAdminJar = await loginUser("rep.admin@example.com", adminPass);
  driverAJar = await loginUser("rep.driver.a@example.com", driverPass);
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("1. RBAC, unauthenticated denial, valid admin roles, and strict date/sort validation", async () => {
  assert.equal((await requestJson("/api/reports/dashboard")).response.status, 401);
  assert.equal(
    (await requestJson("/api/reports/dashboard", { jar: driverAJar })).response
      .status,
    403
  );
  assert.equal(
    (
      await requestBinary("/api/reports/export/deliveries?format=csv", {
        jar: driverAJar,
      })
    ).response.status,
    403
  );

  // ADMIN and SUPER_ADMIN both authorized
  assert.equal(
    (await requestJson("/api/reports/dashboard", { jar: staffAdminJar }))
      .response.status,
    200
  );
  assert.equal(
    (await requestJson("/api/reports/dashboard", { jar: superAdminJar }))
      .response.status,
    200
  );

  // Invalid date & validation boundaries
  assert.equal(
    (
      await requestJson(
        "/api/reports/dashboard?datePreset=CUSTOM&startDate=2026-12-20&endDate=2026-12-10",
        { jar: superAdminJar }
      )
    ).response.status,
    400
  );
  assert.equal(
    (
      await requestJson(
        "/api/reports/dashboard?datePreset=CUSTOM&startDate=2025-01-01&endDate=2026-12-31",
        { jar: superAdminJar }
      )
    ).response.status,
    400
  );
  assert.equal(
    (
      await requestJson(
        "/api/reports/dashboard?datePreset=CUSTOM&startDate=2026-02-30&endDate=2026-03-01",
        { jar: superAdminJar }
      )
    ).response.status,
    400
  );
  assert.equal(
    (
      await requestJson("/api/reports/deliveries?sortBy=__proto__", {
        jar: superAdminJar,
      })
    ).response.status,
    400
  );
});

test("2. Asia/Kolkata midnight boundary accuracy & Decision 4 opening/running historical receivables", async () => {
  // Dec 15 IST ONLY: should include D3 (2026-12-15T18:29:59Z = 23:59:59 IST) and EXCLUDE D2 (18:30:00Z = Dec 16 00:00 IST)
  const dec15Res = await requestJson(
    "/api/reports/deliveries?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-15",
    { jar: superAdminJar }
  );
  assert.equal(dec15Res.response.status, 200);
  const refs15 = dec15Res.data.data.rows.map((r) => r.deliveryReference);
  assert.ok(refs15.includes("DEL-REP-003"));
  assert.ok(!refs15.includes("DEL-REP-002"));

  // Dec 15 - Dec 20 IST analytics dashboard check:
  const dashRes = await requestJson(
    "/api/reports/dashboard?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(dashRes.response.status, 200);
  const dash = dashRes.data.data;

  // Created in Dec 15..20 IST: D2 + D3 + 260 bulk = 262
  assert.equal(dash.kpis.totalDeliveries, 2 + batchDeliveriesCreated);
  assert.equal(dash.kpis.deliveriesDispatched, 1); // D2 dispatched on Dec 16
  assert.equal(dash.kpis.completedDeliveries, 2); // D2 + D3 completed
  assert.equal(dash.kpis.totalDispatchedEggs, 200);
  assert.equal(dash.kpis.totalApprovedDeliveredEggs, 120); // D2 (90) + D3 (30)
  assert.equal(dash.kpis.totalReturnedSoundEggs, 80);
  assert.equal(dash.kpis.shopReconciledDamagedEggs, 10);
  assert.equal(dash.kpis.warehouseRejectedDamagedEggs, 5);
  assert.equal(dash.kpis.totalDamagedEggs, 15);
  assert.equal(dash.kpis.totalMissingEggs, 15);
  assert.equal(dash.kpis.totalSurplusEggs, 15);
  assert.equal(dash.kpis.totalVerifiedCollectionsPaise, 35000); // 20000 UPI + 15000 CASH (pending & rejected excluded)
  assert.equal(dash.kpis.pendingPaymentVerificationPaise, 10000);

  // Decision 4: Opening receivables MUST start at D1's unpaid 70,000 paise (120,000 - 50,000), NOT zero!
  const recSeries = dash.charts.outstandingReceivablesOverTime;
  assert.equal(recSeries.isReconstructedHistoricalSeries, true);
  assert.equal(recSeries.openingOutstandingPaise, 70000);

  const day15 = recSeries.series.find((p) => p.date === "2026-12-15");
  const day16 = recSeries.series.find((p) => p.date === "2026-12-16");
  const day18 = recSeries.series.find((p) => p.date === "2026-12-18");
  assert.equal(day15.runningOutstandingPaise, 70000);
  assert.equal(day16.billableAddedPaise, 57000);
  assert.equal(day16.runningOutstandingPaise, 127000); // 70,000 + 57,000
  assert.equal(day18.verifiedCollectedPaise, 35000); // 20k + 15k (excludes pending 10k & rejected 5k)
  assert.equal(day18.runningOutstandingPaise, 92000); // 127,000 - 35,000
  assert.equal(recSeries.closingOutstandingPaise, 92000);
});

test("3. Deliveries deduplication (multiple payments) + Sales frozen pricing + Payments + Receivables + Audit", async () => {
  // Single delivery row even with 4 payment records on DEL-REP-002
  const delRes = await requestJson(
    "/api/reports/deliveries?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&search=DEL-REP-002",
    { jar: superAdminJar }
  );
  assert.equal(delRes.response.status, 200);
  assert.equal(delRes.data.data.rows.length, 1);
  const delRow = delRes.data.data.rows[0];
  assert.equal(delRow.billablePaise, 57000);
  assert.equal(delRow.verifiedPaidPaise, 35000);
  assert.equal(delRow.outstandingPaise, 22000);

  // Sales Report uses frozen price (500p on D2 override whiteEggs, NOT updated 999p catalog!) & excludes unpriced D3 from INR
  const salesRes = await requestJson(
    "/api/reports/sales?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&granularity=daily",
    { jar: superAdminJar }
  );
  assert.equal(salesRes.response.status, 200);
  const sales = salesRes.data.data;
  assert.equal(sales.summary.totalApprovedDeliveredEggs, 120);
  assert.equal(sales.summary.totalBillablePaise, 57000); // 50*500 + 40*800
  assert.equal(sales.summary.pricedDeliveriesCount, 1);
  assert.equal(sales.summary.unpricedDeliveriesCount, 1);

  // Payments report strictly separates VERIFIED vs PENDING vs REJECTED
  const payRes = await requestJson(
    "/api/reports/payments?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(payRes.response.status, 200);
  assert.equal(payRes.data.data.summary.verifiedUpiPaise, 20000);
  assert.equal(payRes.data.data.summary.verifiedCashPaise, 15000);
  assert.equal(payRes.data.data.summary.totalVerifiedPaise, 35000);
  assert.equal(payRes.data.data.summary.pendingVerificationPaise, 10000);
  assert.equal(payRes.data.data.summary.rejectedPaise, 5000);

  // Receivables with credit closure filter across Dec 01..Dec 20
  const recCredRes = await requestJson(
    "/api/reports/receivables?datePreset=CUSTOM&startDate=2026-12-01&endDate=2026-12-20&creditClosure=AUTHORIZED_ONLY",
    { jar: superAdminJar }
  );
  assert.equal(recCredRes.response.status, 200);
  assert.equal(recCredRes.data.data.rows.length, 1);
  assert.equal(recCredRes.data.data.rows[0].deliveryReference, "DEL-REP-001");
  assert.equal(recCredRes.data.data.rows[0].outstandingPaise, 70000);

  // Read-only payment consistency audit detects DEL-REP-002's deliberate summary discrepancy without modifying DB
  const auditRes = await requestJson(
    "/api/reports/payment-reconciliation?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&mismatchesOnly=true",
    { jar: superAdminJar }
  );
  assert.equal(auditRes.response.status, 200);
  assert.equal(auditRes.data.data.summary.mismatchCount, 1);
  assert.equal(auditRes.data.data.rows[0].deliveryReference, "DEL-REP-002");
  assert.ok(auditRes.data.data.rows[0].mismatches.includes("verifiedPaidPaise"));

  const d2StillUntouched = await Delivery.findById(mismatchDeliveryId).lean();
  assert.equal(d2StillUntouched.verifiedPaidPaise, 30000);
});

test("4. Inventory, zero-delta write-offs, discrepancy accounting, inactive shops & driver averages", async () => {
  const invRes = await requestJson(
    "/api/reports/inventory?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(invRes.response.status, 200);
  assert.equal(invRes.data.data.stockTotals.totalBaseEggs, 5000 + 240 + 900);
  assert.equal(invRes.data.data.stockTotals.lowStockCount, 1); // brownEggs 240 <= 300

  const movWriteOffRes = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&movementCategory=WRITE_OFF",
    { jar: superAdminJar }
  );
  assert.equal(movWriteOffRes.response.status, 200);
  assert.equal(movWriteOffRes.data.data.rows.length, 2);
  for (const r of movWriteOffRes.data.data.rows) {
    assert.equal(r.baseQuantityDelta, 0);
    assert.equal(r.isZeroDeltaWriteOff, true);
  }

  // Returns discrepancy with SURPLUS filter
  const retRes = await requestJson(
    "/api/reports/returns?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&discrepancyType=SURPLUS",
    { jar: superAdminJar }
  );
  assert.equal(retRes.response.status, 200);
  assert.equal(retRes.data.data.rows.length, 1);
  assert.equal(retRes.data.data.rows[0].authorizedSurplusEggs, 15);
  assert.equal(retRes.data.data.rows[0].shopDamagedEggs, 10);
  assert.equal(retRes.data.data.rows[0].warehouseDamagedEggs, 5);
  assert.equal(retRes.data.data.rows[0].finalMissingEggs, 15);

  // Shop performance includes inactive shop via historical snapshots
  const shopRes = await requestJson(
    "/api/reports/shops?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&status=INACTIVE",
    { jar: superAdminJar }
  );
  assert.equal(shopRes.response.status, 200);
  const oldHeritage = shopRes.data.data.rows.find(
    (s) => s.shopName === "Old Heritage Grocers"
  );
  assert.ok(oldHeritage);
  assert.equal(oldHeritage.totalBillablePaise, 57000);
  assert.equal(oldHeritage.outstandingPaise, 22000);

  // Driver performance: rejects cycle counted for Driver B; invalid timestamp excluded for Driver A
  const drvRes = await requestJson(
    "/api/reports/delivery-personnel?datePreset=CUSTOM&startDate=2026-12-01&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(drvRes.response.status, 200);
  const drvA = drvRes.data.data.rows.find((d) => d.fullName === "Report Driver A");
  const drvB = drvRes.data.data.rows.find((d) => d.fullName === "Report Driver B");
  assert.equal(drvA.acceptedCycles, 1);
  assert.equal(drvB.rejectedCycles, 1);
  assert.equal(drvA.completionSampleCount, 2); // D1 + D2 have valid timestamps; D3 missing dispatchedAt
  assert.equal(drvA.completionExcludedCount, 1);
});

test("5. CSV formula injection sanitization, XLSX binary verification, large bounded export & query plans", async () => {
  assert.equal(sanitizeSpreadsheetText("=1+1"), "'=1+1");
  assert.equal(sanitizeSpreadsheetText("  +cmd"), "'  +cmd");
  assert.equal(sanitizeSpreadsheetText("-A1"), "'-A1");
  assert.equal(sanitizeSpreadsheetText("@SUM(1)"), "'@SUM(1)");
  assert.equal(sanitizeSpreadsheetText("Normal Shop"), "Normal Shop");

  // CSV Export with active range + >260 deliveries + formula-injection shop
  const csvRes = await requestBinary(
    "/api/reports/export/deliveries?format=csv&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(csvRes.response.status, 200);
  assert.match(csvRes.response.headers.get("content-type"), /text\/csv/i);
  const csvText = csvRes.buffer.toString("utf8");
  assert.equal(csvText.charCodeAt(0), 0xfeff); // UTF-8 BOM present
  assert.ok(csvText.includes("Asia/Kolkata"));
  assert.ok(csvText.includes("DEL-BULK-0260")); // All 260+ rows exported
  assert.ok(csvText.includes("'=CMD|'/C calc'!A0")); // Formula neutralized cleanly!

  // XLSX Export parsed back with ExcelJS
  const xlsxRes = await requestBinary(
    "/api/reports/export/deliveries?format=xlsx&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(xlsxRes.response.status, 200);
  assert.match(
    xlsxRes.response.headers.get("content-type"),
    /spreadsheetml\.sheet/i
  );

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxRes.buffer);
  const ws = wb.getWorksheet("Report");
  assert.ok(ws);
  assert.ok(ws.rowCount >= 265); // Header rows + 262 delivery rows

  let foundFormulaSanitized = false;
  ws.eachRow((row) => {
    const val = String(row.getCell(5).value ?? "");
    if (val === "'=CMD|'/C calc'!A0") foundFormulaSanitized = true;
  });
  assert.equal(foundFormulaSanitized, true);

  // Verify MongoDB index usage (IXSCAN) on key Phase 9 reporting queries via explain()
  const payPlan = await PaymentRecord.collection
    .find({
      verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
      verifiedAt: {
        $gte: new Date("2026-12-15T00:00:00.000Z"),
        $lt: new Date("2026-12-20T00:00:00.000Z"),
      },
    })
    .explain("executionStats");

  const delPlan = await Delivery.collection
    .find({
      reconciledAt: {
        $gte: new Date("2026-12-15T00:00:00.000Z"),
        $lt: new Date("2026-12-20T00:00:00.000Z"),
      },
    })
    .explain("executionStats");

  const compPlan = await Delivery.collection
    .find({
      deliveryStatus: DELIVERY_STATUSES.COMPLETED,
      completedAt: {
        $gte: new Date("2026-12-15T00:00:00.000Z"),
        $lt: new Date("2026-12-20T00:00:00.000Z"),
      },
    })
    .explain("executionStats");

  const retConfPlan = await Delivery.collection
    .find({
      returnStatus: RETURN_STATUSES.CONFIRMED,
      returnConfirmedAt: {
        $gte: new Date("2026-12-15T00:00:00.000Z"),
        $lt: new Date("2026-12-20T00:00:00.000Z"),
      },
    })
    .explain("executionStats");

  const movPlan = await InventoryMovement.collection
    .find({
      createdAt: {
        $gte: new Date("2026-12-15T00:00:00.000Z"),
        $lt: new Date("2026-12-20T00:00:00.000Z"),
      },
    })
    .explain("executionStats");

  const planHasIxScan = (planObj) => {
    const text = JSON.stringify(planObj.queryPlanner?.winningPlan || {});
    return text.includes("IXSCAN");
  };
  assert.equal(planHasIxScan(payPlan), true);
  assert.equal(planHasIxScan(delPlan), true);
  assert.equal(planHasIxScan(compPlan), true);
  assert.equal(planHasIxScan(retConfPlan), true);
  assert.equal(planHasIxScan(movPlan), true);
});

test("6. Phase 9 audit regressions: shop INACTIVE isolation, cross-period payments list, receivables sort, UI export params & CORS", async () => {
  // 1. status=INACTIVE must strictly exclude ACTIVE shops (never leak as HISTORICAL)
  const inactiveShopsRes = await requestJson(
    "/api/reports/shops?datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&status=INACTIVE",
    { jar: superAdminJar }
  );
  assert.equal(inactiveShopsRes.response.status, 200);
  const shopNames = inactiveShopsRes.data.data.rows.map((s) => s.shopName);
  assert.ok(shopNames.includes("Old Heritage Grocers"));
  assert.ok(!shopNames.includes("Cauvery Provisions"));
  assert.ok(!shopNames.includes("=CMD|'/C calc'!A0"));

  // 2. Payments list with omitted verificationStatus aligns with summary (includes Dec 17 submitted -> Dec 18 verified payment)
  const crossPeriodPayRes = await requestJson(
    "/api/reports/payments?datePreset=CUSTOM&startDate=2026-12-18&endDate=2026-12-20",
    { jar: superAdminJar }
  );
  assert.equal(crossPeriodPayRes.response.status, 200);
  assert.equal(crossPeriodPayRes.data.data.summary.totalVerifiedPaise, 35000);
  const utrRows = crossPeriodPayRes.data.data.rows.map(
    (r) => r.transactionReference
  );
  assert.ok(utrRows.includes("UTR-REP-001"));

  // 3. Receivables sortBy=totalAmountDuePaise orders by originalAmountDuePaise
  const recAscRes = await requestJson(
    "/api/reports/receivables?datePreset=CUSTOM&startDate=2026-12-01&endDate=2026-12-20&sortBy=totalAmountDuePaise&sortOrder=asc",
    { jar: superAdminJar }
  );
  assert.equal(recAscRes.response.status, 200);
  assert.equal(recAscRes.data.data.rows.length, 2);
  assert.equal(
    recAscRes.data.data.rows[0].originalAmountDuePaise <=
      recAscRes.data.data.rows[1].originalAmountDuePaise,
    true
  );

  // 4. Exports tolerate UI filter objects (page, limit, minOutstandingPaise) and expose Content-Disposition via CORS
  const uiExportTypes = [
    "/api/reports/export/deliveries?format=csv&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&page=1&limit=15&sortBy=createdAt&sortOrder=desc",
    "/api/reports/export/payments?format=xlsx&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&page=1&limit=15",
    "/api/reports/export/receivables?format=csv&datePreset=CUSTOM&startDate=2026-12-01&endDate=2026-12-20&minOutstandingPaise=100",
    "/api/reports/export/sales?format=xlsx&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&granularity=weekly",
    "/api/reports/export/returns?format=csv&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&page=1&limit=15",
    "/api/reports/export/shops?format=xlsx&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&page=1&limit=15",
    "/api/reports/export/delivery-personnel?format=csv&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20&page=1&limit=15",
    "/api/reports/export/inventory?format=xlsx&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    "/api/reports/export/inventory-movements?format=csv&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
    "/api/reports/export/payment-reconciliation?format=xlsx&datePreset=CUSTOM&startDate=2026-12-15&endDate=2026-12-20",
  ];
  for (const url of uiExportTypes) {
    const expRes = await requestBinary(url, { jar: superAdminJar });
    assert.equal(expRes.response.status, 200, `Export failed for ${url}`);
    assert.match(
      expRes.response.headers.get("access-control-expose-headers") || "",
      /Content-Disposition/i
    );
    assert.ok(expRes.buffer.length > 0);
  }
});

test("7. Stage 3A inventory movement classification (STOCK_MUTATING vs RESERVATION vs WRITE_OFF vs UNKNOWN) and orderReference reporting/exports", async () => {
  // 1. Exhaustive disjoint partition check for all movement types + unknown guard
  const allDefinedTypes = Object.values(INVENTORY_MOVEMENT_TYPES);
  const partitionSet = new Set([
    ...PHYSICAL_STOCK_MOVEMENT_TYPES,
    ...RESERVATION_MOVEMENT_TYPES,
    ...WRITE_OFF_MOVEMENT_TYPES,
  ]);
  assert.equal(
    PHYSICAL_STOCK_MOVEMENT_TYPES.length +
      RESERVATION_MOVEMENT_TYPES.length +
      WRITE_OFF_MOVEMENT_TYPES.length,
    allDefinedTypes.length
  );
  assert.equal(partitionSet.size, allDefinedTypes.length);
  for (const t of allDefinedTypes) {
    assert.ok(partitionSet.has(t), `Missing movementType partition for ${t}`);
  }
  assert.equal(
    classifyMovementReportCategory("LEGACY_UNKNOWN_MOVEMENT"),
    MOVEMENT_REPORT_CATEGORIES.UNKNOWN
  );
  assert.equal(
    classifyMovementReportCategory(INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION),
    MOVEMENT_REPORT_CATEGORIES.RESERVATION
  );
  assert.equal(
    classifyMovementReportCategory(INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED),
    MOVEMENT_REPORT_CATEGORIES.STOCK_MUTATING
  );
  assert.equal(
    classifyMovementReportCategory(
      INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF
    ),
    MOVEMENT_REPORT_CATEGORIES.WRITE_OFF
  );

  // 2. Insert isolated Stage 3A movement fixtures in Dec 22..24 UTC/IST window (non-overlapping with Dec 15..20)
  const ts = new Date("2026-12-22T06:00:00.000Z");
  await InventoryMovement.create([
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.STOCK_IN,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
      enteredQuantity: 100,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 100,
      previousBaseQuantity: 4920,
      newBaseQuantity: 5020,
      reason: "Stage 3A physical receipt",
      referenceType: "MANUAL_OPERATION",
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-stock-in-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.STOCK_RESERVED,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.DECREASE,
      enteredQuantity: 30,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: -30,
      previousBaseQuantity: 5020,
      newBaseQuantity: 4990,
      reason: "Delivery reservation DEL-S3A-001",
      referenceType: "DELIVERY",
      deliveryReference: "DEL-S3A-001",
      orderReference: null,
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-del-resv-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.DECREASE,
      enteredQuantity: 60,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: -60,
      previousBaseQuantity: 4990,
      newBaseQuantity: 4930,
      reason: "Order reservation ORD-2026-00077",
      referenceType: "ORDER",
      orderReference: "ORD-2026-00077",
      deliveryReference: null,
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-ord-resv-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
      enteredQuantity: 60,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 60,
      previousBaseQuantity: 4930,
      newBaseQuantity: 4990,
      reason: "Order cancel release ORD-2026-00078",
      referenceType: "ORDER",
      orderReference: "ORD-2026-00078",
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-ord-cancel-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_REJECTION_RELEASE,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
      enteredQuantity: 30,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 30,
      previousBaseQuantity: 4990,
      newBaseQuantity: 5020,
      reason: "Order reject release ORD-2026-00079",
      referenceType: "ORDER",
      orderReference: "ORD-2026-00079",
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-ord-reject-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
      enteredQuantity: 30,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 30,
      previousBaseQuantity: 5020,
      newBaseQuantity: 5050,
      reason: "Order expiry release ORD-2026-00080",
      referenceType: "ORDER",
      orderReference: "ORD-2026-00080",
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-ord-exp-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
    {
      inventoryItem: whiteEggs._id,
      movementType: INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
      adjustmentDirection: ADJUSTMENT_DIRECTIONS.NONE,
      enteredQuantity: 4,
      enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      conversionFactorUsed: 1,
      packagingSnapshot: whiteEggs.packagingConfig,
      baseQuantityDelta: 0,
      affectedBaseEggs: 4,
      previousBaseQuantity: 5050,
      newBaseQuantity: 5050,
      reason: "Stage 3A write-off",
      referenceType: "DELIVERY",
      deliveryReference: "DEL-S3A-002",
      itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
      operationKey: "s3a-wo-1",
      performedBy: superAdmin._id,
      createdAt: ts,
    },
  ]);

  // Insert synthetic legacy unknown movement type directly to verify unknown NEVER defaults to STOCK_MUTATING
  await InventoryMovement.collection.insertOne({
    inventoryItem: whiteEggs._id,
    movementType: "LEGACY_UNKNOWN_TEST_TYPE",
    adjustmentDirection: ADJUSTMENT_DIRECTIONS.NONE,
    enteredQuantity: 10,
    enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    conversionFactorUsed: 1,
    packagingSnapshot: whiteEggs.packagingConfig,
    baseQuantityDelta: 0,
    affectedBaseEggs: 10,
    previousBaseQuantity: 5050,
    newBaseQuantity: 5050,
    reason: "Legacy unrecognized type",
    referenceType: "MANUAL_OPERATION",
    itemSnapshot: { itemName: whiteEggs.itemName, eggType: whiteEggs.eggType },
    operationKey: "s3a-unknown-1",
    performedBy: superAdmin._id,
    createdAt: ts,
    updatedAt: ts,
  });

  // 3. Direct /api/inventory/:id/movements serializer exposes orderReference (and null when non-order)
  const directMovRes = await requestJson(
    `/api/inventory/${whiteEggs._id.toString()}/movements?limit=50`,
    { jar: superAdminJar }
  );
  assert.equal(directMovRes.response.status, 200);
  const directOrdRow = directMovRes.data.data.find(
    (m) => m.operationKey === "s3a-ord-resv-1"
  );
  const directDelRow = directMovRes.data.data.find(
    (m) => m.operationKey === "s3a-del-resv-1"
  );
  assert.equal(directOrdRow.orderReference, "ORD-2026-00077");
  assert.equal(directOrdRow.deliveryReference, null);
  assert.equal(directDelRow.orderReference, null);
  assert.equal(directDelRow.deliveryReference, "DEL-S3A-001");

  // 4. ALL category summary distinguishes STOCK_MUTATING (1), RESERVATION (5), WRITE_OFF (1), UNKNOWN (1)
  const allMovRes = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&movementCategory=ALL&limit=50",
    { jar: superAdminJar }
  );
  assert.equal(allMovRes.response.status, 200);
  const sumAll = allMovRes.data.data.summary;
  assert.equal(sumAll.totalMovements, 8);
  assert.equal(sumAll.stockMutatingCount, 1);
  assert.equal(sumAll.reservationCount, 5);
  assert.equal(sumAll.writeOffCount, 1);
  assert.equal(sumAll.unknownCount, 1);

  // RESERVATION category strictly returns the 5 reservation/release rows with accurate flags
  const resvCatRes = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&movementCategory=RESERVATION&limit=50",
    { jar: superAdminJar }
  );
  assert.equal(resvCatRes.response.status, 200);
  assert.equal(resvCatRes.data.data.rows.length, 5);
  for (const r of resvCatRes.data.data.rows) {
    assert.equal(r.movementCategory, MOVEMENT_REPORT_CATEGORIES.RESERVATION);
    assert.equal(r.isReservationMovement, true);
    assert.equal(r.isZeroDeltaWriteOff, false);
    assert.equal(r.affectsTotalPhysicalStock, false);
  }

  // STOCK_MUTATING category strictly excludes RESERVATION, WRITE_OFF, and UNKNOWN
  const physCatRes = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&movementCategory=STOCK_MUTATING&limit=50",
    { jar: superAdminJar }
  );
  assert.equal(physCatRes.response.status, 200);
  assert.equal(physCatRes.data.data.rows.length, 1);
  assert.equal(
    physCatRes.data.data.rows[0].movementType,
    INVENTORY_MOVEMENT_TYPES.STOCK_IN
  );
  assert.equal(physCatRes.data.data.rows[0].affectsTotalPhysicalStock, true);

  // 5. Search by search=ORD-..., explicit orderReference filter, and existing search=DEL-... all work
  const searchOrd = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&search=ORD-2026-00077",
    { jar: superAdminJar }
  );
  assert.equal(searchOrd.response.status, 200);
  assert.equal(searchOrd.data.data.rows.length, 1);
  assert.equal(searchOrd.data.data.rows[0].orderReference, "ORD-2026-00077");

  const filterOrd = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&orderReference=ORD-2026-00078",
    { jar: superAdminJar }
  );
  assert.equal(filterOrd.response.status, 200);
  assert.equal(filterOrd.data.data.rows.length, 1);
  assert.equal(
    filterOrd.data.data.rows[0].movementType,
    INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE
  );

  const searchDel = await requestJson(
    "/api/reports/inventory-movements?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&search=DEL-S3A-001",
    { jar: superAdminJar }
  );
  assert.equal(searchDel.response.status, 200);
  assert.equal(searchDel.data.data.rows.length, 1);
  assert.equal(searchDel.data.data.rows[0].deliveryReference, "DEL-S3A-001");
  assert.equal(searchDel.data.data.rows[0].orderReference, null);

  // 6. Dashboard, Sales & Inventory Report agree with movement categorization & sales/dispatch/write-off metrics stay unaffected
  const dashRes = await requestJson(
    "/api/reports/dashboard?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24",
    { jar: superAdminJar }
  );
  assert.equal(dashRes.response.status, 200);
  assert.equal(dashRes.data.data.kpis.totalDispatchedEggs, 0);
  assert.equal(dashRes.data.data.kpis.totalApprovedDeliveredEggs, 0);
  assert.equal(dashRes.data.data.kpis.totalDamagedEggs, 0);
  assert.equal(dashRes.data.data.kpis.totalMissingEggs, 0);

  const salesEmptyRes = await requestJson(
    "/api/reports/sales?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&granularity=daily",
    { jar: superAdminJar }
  );
  assert.equal(salesEmptyRes.response.status, 200);
  assert.equal(salesEmptyRes.data.data.summary.totalApprovedDeliveredEggs, 0);
  assert.equal(salesEmptyRes.data.data.summary.totalBillablePaise, 0);
  const dist = dashRes.data.data.charts.inventoryMovementDistribution;
  const distOrdResv = dist.find(
    (d) => d.movementType === INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION
  );
  const distUnknown = dist.find(
    (d) => d.movementType === "LEGACY_UNKNOWN_TEST_TYPE"
  );
  assert.equal(distOrdResv.category, MOVEMENT_REPORT_CATEGORIES.RESERVATION);
  assert.equal(distUnknown.category, MOVEMENT_REPORT_CATEGORIES.UNKNOWN);

  const invRep = await requestJson(
    "/api/reports/inventory?datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24",
    { jar: superAdminJar }
  );
  assert.equal(invRep.response.status, 200);
  const invSumOrd = invRep.data.data.movementSummary.find(
    (m) => m.movementType === INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION
  );
  assert.equal(invSumOrd.category, MOVEMENT_REPORT_CATEGORIES.RESERVATION);

  // 7. CSV and XLSX exports include Related Order column, respect filters/search, and preserve RESERVATION category
  const csvMov = await requestBinary(
    "/api/reports/export/inventory-movements?format=csv&datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&movementCategory=RESERVATION&search=ORD-2026-00077",
    { jar: superAdminJar }
  );
  assert.equal(csvMov.response.status, 200);
  const csvBody = csvMov.buffer.toString("utf8");
  assert.ok(csvBody.includes("Related Order"));
  assert.ok(csvBody.includes("ORD-2026-00077"));
  assert.ok(csvBody.includes("RESERVATION"));
  assert.equal(csvBody.includes("ORD-2026-00078"), false);

  const xlsxMov = await requestBinary(
    "/api/reports/export/inventory-movements?format=xlsx&datePreset=CUSTOM&startDate=2026-12-22&endDate=2026-12-24&movementCategory=RESERVATION",
    { jar: superAdminJar }
  );
  assert.equal(xlsxMov.response.status, 200);
  const wbMov = new ExcelJS.Workbook();
  await wbMov.xlsx.load(xlsxMov.buffer);
  const wsMov = wbMov.getWorksheet("Report");
  assert.ok(wsMov);
  let sawOrderHeader = false;
  let sawOrderValue = false;
  let sawReservationCategory = false;
  wsMov.eachRow((row) => {
    const vals = row.values.map((v) => String(v ?? ""));
    if (vals.includes("Related Order")) sawOrderHeader = true;
    if (vals.includes("ORD-2026-00079")) sawOrderValue = true;
    if (vals.includes("RESERVATION")) sawReservationCategory = true;
  });
  assert.equal(sawOrderHeader, true);
  assert.equal(sawOrderValue, true);
  assert.equal(sawReservationCategory, true);
});
