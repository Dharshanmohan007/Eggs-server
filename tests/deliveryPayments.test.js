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
  "green_valley_eggs_test_payments"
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
const PaymentRecord = (await import("../src/models/PaymentRecord.js")).default;
const Counter = (await import("../src/models/Counter.js")).default;
const RefreshToken = (await import("../src/models/RefreshToken.js")).default;
const AuditLog = (await import("../src/models/AuditLog.js")).default;
const Notification = (await import("../src/models/Notification.js")).default;
const {
  setEvidenceStorageAdapter,
  resetEvidenceStorageAdapter,
  setOrphanCleanupFailureObserver,
} = await import("../src/services/evidenceStorageService.js");
const {
  approvePaymentRecord,
  submitDeliveryPayment,
} = await import("../src/services/paymentService.js");
const {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} = await import("../src/constants/auth.js");
const {
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_VERIFICATION_STATUSES,
  PRICE_SOURCES,
} = await import("../src/constants/delivery.js");
const { INVENTORY_UNITS } = await import("../src/constants/inventory.js");

let server;
let baseUrl;
let adminUser;
let admin2User;
let driverA;
let driverB;
let adminJar = {};
let admin2Jar = {};
let driverAJar = {};
let driverBJar = {};
let shop;
let pricedWhiteEggs;
let pricedBrownEggs;
let unpricedEggs;

// Minimal valid magic-byte buffers for tests
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const INVALID_GIF_BYTES = Buffer.from("GIF89a0000000000", "ascii");

const mockStore = new Map();
const destroyedPublicIds = [];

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

const requestMultipart = async (
  path,
  { fields = {}, fileBuffer = null, fileName = "proof.png", fileMime = "image/png", jar = {}, extraHeaders = {} } = {}
) => {
  const form = new FormData();
  for (const [key, val] of Object.entries(fields)) {
    if (val !== undefined && val !== null) {
      form.append(key, String(val));
    }
  }
  if (fileBuffer) {
    form.append(
      "evidence",
      new Blob([fileBuffer], { type: fileMime }),
      fileName
    );
  }

  const headers = {
    Origin: "http://localhost:5173",
    ...extraHeaders,
  };
  const cookieHeader = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (cookieHeader) headers.Cookie = cookieHeader;
  if (jar.gve_csrf) headers["X-CSRF-Token"] = jar.gve_csrf;

  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: form,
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

const createReconciledDelivery = async ({
  driver,
  driverJar,
  deliveryItems,
  reconciliationItems,
}) => {
  const createRes = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driver._id.toString(),
      items: deliveryItems,
    },
  });
  assert.equal(createRes.response.status, 201);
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
        jar: adminJar,
        body: { dispatchNotes: "Payment test dispatch" },
      })
    ).response.status,
    200
  );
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
        body: { items: reconciliationItems },
      })
    ).response.status,
    201
  );
  assert.equal(
    (
      await requestJson(`/api/deliveries/${delivery.id}/reconciliation/approve`, {
        method: "POST",
        jar: adminJar,
        body: { notes: "Approved for payment testing" },
      })
    ).response.status,
    200
  );

  return delivery.id;
};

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
    PaymentRecord.init(),
    Counter.init(),
    RefreshToken.init(),
    AuditLog.init(),
    Notification.init(),
  ]);

  setEvidenceStorageAdapter({
    async uploadEvidence({ buffer, deliveryId, validatedMeta }) {
      const publicId = `green-valley-eggs/test/payment-evidence/${deliveryId}/${crypto.randomUUID()}`;
      mockStore.set(publicId, {
        buffer: Buffer.from(buffer),
        mimeType: validatedMeta.mimeType,
      });
      return {
        storageProvider: "CLOUDINARY",
        publicId,
        assetId: `asset_${crypto.randomBytes(6).toString("hex")}`,
        originalFilename: validatedMeta.originalFilename,
        format: validatedMeta.format,
        mimeType: validatedMeta.mimeType,
        bytes: validatedMeta.bytes,
        width: 800,
        height: 600,
        resourceType: "image",
        deliveryType: "authenticated",
      };
    },
    async fetchEvidenceBuffer(evidence) {
      const stored = mockStore.get(evidence.publicId);
      if (!stored) {
        throw new Error("Mock evidence missing");
      }
      return stored;
    },
    async destroyEvidence(publicId) {
      destroyedPublicIds.push(publicId);
      mockStore.delete(publicId);
    },
  });

  const adminPass = "PayAdmin!2026#";
  const driverPass = "PayDriver!2026#";

  adminUser = await User.create({
    fullName: "Payments Super Admin",
    email: "pay.admin1@example.com",
    phone: "+919400000001",
    password: adminPass,
    role: ROLES.SUPER_ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  admin2User = await User.create({
    fullName: "Payments Staff Admin",
    email: "pay.admin2@example.com",
    phone: "+919400000002",
    password: adminPass,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  driverA = await User.create({
    fullName: "Payment Driver A",
    email: "pay.driver.a@example.com",
    phone: "+919400000003",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  driverB = await User.create({
    fullName: "Payment Driver B",
    email: "pay.driver.b@example.com",
    phone: "+919400000004",
    password: driverPass,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    mustChangePassword: false,
  });

  shop = await Shop.create({
    shopName: "Deccan Provisions",
    ownerName: "Arjun Shetty",
    phone: "+919444000101",
    address: "102 Brigade Road",
    city: "Bengaluru",
    status: "ACTIVE",
    createdBy: adminUser._id,
    updatedBy: adminUser._id,
  });

  pricedWhiteEggs = await InventoryItem.create({
    itemName: "Priced White Eggs",
    normalizedName: "priced white eggs",
    eggType: "WHITE_EGGS",
    grade: "LARGE",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 6000,
    reservedBaseEggs: 0,
    availableBaseEggs: 6000,
    minimumStockBaseEggs: 300,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 650, // ₹6.50 / egg
    priceUpdatedAt: new Date(),
    priceUpdatedBy: adminUser._id,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  pricedBrownEggs = await InventoryItem.create({
    itemName: "Priced Brown Eggs",
    normalizedName: "priced brown eggs",
    eggType: "BROWN_EGGS",
    grade: "MEDIUM",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 24, traysPerBox: 8, traysPerRack: 10 },
    totalBaseEggs: 4800,
    reservedBaseEggs: 0,
    availableBaseEggs: 4800,
    minimumStockBaseEggs: 240,
    minimumStockConfig: { inputQuantity: 10, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: 825, // ₹8.25 / egg
    priceUpdatedAt: new Date(),
    priceUpdatedBy: adminUser._id,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  unpricedEggs = await InventoryItem.create({
    itemName: "Legacy Unpriced Eggs",
    normalizedName: "legacy unpriced eggs",
    eggType: "COUNTRY_EGGS",
    grade: "STANDARD",
    baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    packagingConfig: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
    totalBaseEggs: 1500,
    reservedBaseEggs: 0,
    availableBaseEggs: 1500,
    minimumStockBaseEggs: 150,
    minimumStockConfig: { inputQuantity: 5, inputUnit: INVENTORY_UNITS.TRAYS },
    pricePerEggPaise: null,
    isActive: true,
    createdBy: adminUser._id,
    lastUpdatedBy: adminUser._id,
  });

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  adminJar = await loginUser("pay.admin1@example.com", adminPass);
  admin2Jar = await loginUser("pay.admin2@example.com", adminPass);
  driverAJar = await loginUser("pay.driver.a@example.com", driverPass);
  driverBJar = await loginUser("pay.driver.b@example.com", driverPass);
});

after(async () => {
  resetEvidenceStorageAdapter();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
});

test("Catalog price rules, overrides, immutable historical snapshots & unpriced guard", async () => {
  // Driver cannot configure inventory catalog pricing
  const driverPriceForbidden = await requestJson(
    `/api/inventory/${pricedWhiteEggs._id}`,
    {
      method: "PATCH",
      jar: driverAJar,
      body: { pricePerEggPaise: 999 },
    }
  );
  assert.equal(driverPriceForbidden.response.status, 403);

  // Override without reason rejected
  const overrideNoReason = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverA._id.toString(),
      items: [
        {
          inventoryItemId: pricedWhiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS,
          overridePricePerEggPaise: 600,
        },
      ],
    },
  });
  assert.equal(overrideNoReason.response.status, 400);

  // Unpriced delivery succeeds for Phases 4-6 but cannot enter payment collection
  const unpricedId = await createReconciledDelivery({
    driver: driverB,
    driverJar: driverBJar,
    deliveryItems: [
      {
        inventoryItemId: unpricedEggs._id.toString(),
        requestedQuantity: 1,
        requestedUnit: INVENTORY_UNITS.TRAYS,
      },
    ],
    reconciliationItems: [
      {
        inventoryItemId: unpricedEggs._id.toString(),
        deliveredEggs: 30,
        undeliveredEggs: 0,
        damagedEggs: 0,
      },
    ],
  });

  const unpricedPayFail = await requestJson(
    `/api/deliveries/${unpricedId}/payments`,
    {
      method: "POST",
      jar: driverBJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 1000,
      },
    }
  );
  assert.equal(unpricedPayFail.response.status, 409);
  assert.equal(
    unpricedPayFail.data.error.code,
    "DELIVERY_PRICING_NOT_CONFIGURED"
  );

  // Reset driverB to AVAILABLE via cancel? Driver B is RECONCILED so use driverA for main priced test below,
  // or create priced delivery with catalog + override on Driver A
  const pricedDeliveryId = await createReconciledDelivery({
    driver: driverA,
    driverJar: driverAJar,
    deliveryItems: [
      {
        // 30 dispatched; 20 delivered, 5 undelivered, 5 damaged -> billable = 20 * 650 = 13000 paise
        inventoryItemId: pricedWhiteEggs._id.toString(),
        requestedQuantity: 1,
        requestedUnit: INVENTORY_UNITS.TRAYS,
      },
      {
        // 24 dispatched; override price = 800 -> billable = 24 * 800 = 19200 paise
        inventoryItemId: pricedBrownEggs._id.toString(),
        requestedQuantity: 1,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        overridePricePerEggPaise: 800,
        priceOverrideReason: "Bulk festival contract rate",
      },
    ],
    reconciliationItems: [
      {
        inventoryItemId: pricedWhiteEggs._id.toString(),
        deliveredEggs: 20,
        undeliveredEggs: 5,
        damagedEggs: 5,
        undeliveredReason: "Shop space full",
        damagedReason: "Cracked cartons",
      },
      {
        inventoryItemId: pricedBrownEggs._id.toString(),
        deliveredEggs: 24,
        undeliveredEggs: 0,
        damagedEggs: 0,
      },
    ],
  });

  // Update catalog price AFTER delivery creation & reconciliation: historical snapshots MUST NOT change!
  const pricePatch = await requestJson(
    `/api/inventory/${pricedWhiteEggs._id}`,
    {
      method: "PATCH",
      jar: adminJar,
      body: { pricePerEggPaise: 900 },
    }
  );
  assert.equal(pricePatch.response.status, 200);
  const priceAudit = await AuditLog.findOne({
    entityId: pricedWhiteEggs._id,
    action: "INVENTORY_PRICE_UPDATED",
  }).lean();
  assert.ok(priceAudit);

  const overview = await requestJson(
    `/api/deliveries/${pricedDeliveryId}/payments`,
    { jar: driverAJar }
  );
  assert.equal(overview.response.status, 200);
  // Total = 20 * 650 + 24 * 800 = 13000 + 19200 = 32200 paise (₹322.00)
  assert.equal(overview.data.data.financialSummary.totalAmountDuePaise, 32200);
  assert.equal(overview.data.data.financialSummary.outstandingPaise, 32200);
  assert.equal(overview.data.data.delivery.items[0].pricePerEggPaise, 650);
  assert.equal(
    overview.data.data.delivery.items[0].priceSource,
    PRICE_SOURCES.CATALOG
  );
  assert.equal(overview.data.data.delivery.items[1].pricePerEggPaise, 800);
  assert.equal(
    overview.data.data.delivery.items[1].priceSource,
    PRICE_SOURCES.ADMIN_OVERRIDE
  );

  // Store ID on pricedWhiteEggs metadata? Simply restore catalog price back cleanly if needed, no needed
});

test("UPI/CASH payments, file validation, overpayment & headroom, concurrent verify, rollback & strict boundaries", async () => {
  // Fetch the reconciled priced delivery assigned to Driver A
  const myRes = await requestJson(
    "/api/deliveries/my?deliveryStatus=RECONCILED",
    { jar: driverAJar }
  );
  const deliveryId = myRes.data.data[0].id;

  const invWhiteBefore = await InventoryItem.findById(pricedWhiteEggs._id).lean();
  const movementsBefore = await InventoryMovement.countDocuments();

  // 1) UPI missing transactionReference -> 400
  const upiNoRef = await requestJson(`/api/deliveries/${deliveryId}/payments`, {
    method: "POST",
    jar: driverAJar,
    body: {
      paymentMethod: PAYMENT_METHODS.UPI,
      amountPaise: 5000,
    },
  });
  assert.equal(upiNoRef.response.status, 400);

  // 2) Invalid amounts (0, negative, float) -> 400
  for (const badAmt of [0, -100, 12.5]) {
    const badRes = await requestJson(`/api/deliveries/${deliveryId}/payments`, {
      method: "POST",
      jar: driverAJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: badAmt,
      },
    });
    assert.equal(badRes.response.status, 400);
  }

  // 3) Invalid magic bytes (GIF pretending to be PNG), MIME spoof, and > 5MB file rejected BEFORE Cloudinary upload
  const mockStoreSizeBefore = mockStore.size;
  const fakeImgRes = await requestMultipart(
    `/api/deliveries/${deliveryId}/payments`,
    {
      jar: driverAJar,
      fields: {
        paymentMethod: PAYMENT_METHODS.UPI,
        amountPaise: 5000,
        transactionReference: "UPI-FAKE-001",
      },
      fileBuffer: INVALID_GIF_BYTES,
      fileName: "fake.png",
      fileMime: "image/png",
    }
  );
  assert.equal(fakeImgRes.response.status, 400);
  assert.equal(fakeImgRes.data.error.code, "INVALID_EVIDENCE_FORMAT");
  assert.equal(mockStore.size, mockStoreSizeBefore);

  const mimeMismatchRes = await requestMultipart(
    `/api/deliveries/${deliveryId}/payments`,
    {
      jar: driverAJar,
      fields: {
        paymentMethod: PAYMENT_METHODS.UPI,
        amountPaise: 5000,
        transactionReference: "UPI-SPOOF-001",
      },
      fileBuffer: VALID_JPG_BYTES,
      fileName: "photo.jpg",
      fileMime: "image/png",
    }
  );
  assert.equal(mimeMismatchRes.response.status, 400);
  assert.equal(mimeMismatchRes.data.error.code, "EVIDENCE_MIME_MISMATCH");

  const oversizedBuffer = Buffer.concat([
    VALID_PNG_BYTES,
    Buffer.alloc(5 * 1024 * 1024 + 64),
  ]);
  const oversizedRes = await requestMultipart(
    `/api/deliveries/${deliveryId}/payments`,
    {
      jar: driverAJar,
      fields: {
        paymentMethod: PAYMENT_METHODS.UPI,
        amountPaise: 5000,
        transactionReference: "UPI-BIG-001",
      },
      fileBuffer: oversizedBuffer,
      fileName: "huge.png",
      fileMime: "image/png",
    }
  );
  assert.equal(oversizedRes.response.status, 400);
  assert.equal(oversizedRes.data.error.code, "FILE_TOO_LARGE");
  assert.equal(mockStore.size, mockStoreSizeBefore);

  // 4) Cross-driver access denied (403)
  const crossGet = await requestJson(`/api/deliveries/${deliveryId}/payments`, {
    jar: driverBJar,
  });
  assert.equal(crossGet.response.status, 403);

  const crossPost = await requestJson(
    `/api/deliveries/${deliveryId}/payments`,
    {
      method: "POST",
      jar: driverBJar,
      body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 5000 },
    }
  );
  assert.equal(crossPost.response.status, 403);

  // 5) Submit partial UPI payment #1 with PNG screenshot & idempotency key (15000 / 32200 paise)
  const payKey1 = `upi-key-${Date.now()}`;
  const upiSubmit = await requestMultipart(
    `/api/deliveries/${deliveryId}/payments`,
    {
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": payKey1 },
      fields: {
        paymentMethod: PAYMENT_METHODS.UPI,
        amountPaise: 15000,
        transactionReference: "UTR9876543210",
        collectorNotes: "Partial UPI transfer at counter",
      },
      fileBuffer: VALID_PNG_BYTES,
      fileName: "upi-receipt.png",
      fileMime: "image/png",
    }
  );
  assert.equal(upiSubmit.response.status, 201);
  const pay1 = upiSubmit.data.data.payment;
  assert.equal(
    pay1.verificationStatus,
    PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION
  );
  assert.equal(pay1.hasEvidence, true);
  assert.equal(pay1.evidence.format, "png");
  // Pending does NOT increment verifiedPaid or reduce outstanding
  assert.equal(upiSubmit.data.data.financialSummary.verifiedPaidPaise, 0);
  assert.equal(
    upiSubmit.data.data.financialSummary.pendingVerificationPaise,
    15000
  );
  assert.equal(upiSubmit.data.data.financialSummary.outstandingPaise, 32200);
  assert.equal(
    upiSubmit.data.data.financialSummary.availableHeadroomPaise,
    17200
  );

  // Replay with same Idempotency-Key -> 200 idempotentReplay, does not upload another image or duplicate notification
  const storeCountAfterPay1 = mockStore.size;
  const replayPay1 = await requestJson(
    `/api/deliveries/${deliveryId}/payments`,
    {
      method: "POST",
      jar: driverAJar,
      extraHeaders: { "Idempotency-Key": payKey1 },
      body: {
        paymentMethod: PAYMENT_METHODS.UPI,
        amountPaise: 15000,
        transactionReference: "UTR9876543210",
      },
    }
  );
  assert.equal(replayPay1.response.status, 200);
  assert.equal(replayPay1.data.data.idempotentReplay, true);
  assert.equal(mockStore.size, storeCountAfterPay1);

  // 6) Evidence access control: Driver A & Admin can load image bytes; Driver B rejected 403; unauthenticated 401
  const serializeCookies = (jar) =>
    Object.entries(jar)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const driverAImg = await fetch(`${baseUrl}/api${pay1.evidence.viewPath}`, {
    headers: { Cookie: serializeCookies(driverAJar) },
  });
  assert.equal(driverAImg.status, 200);
  assert.equal(driverAImg.headers.get("content-type"), "image/png");
  assert.equal(driverAImg.headers.get("cache-control"), "private, no-store");
  const driverABytes = Buffer.from(await driverAImg.arrayBuffer());
  assert.equal(driverABytes.equals(VALID_PNG_BYTES), true);

  const adminImg = await fetch(`${baseUrl}/api${pay1.evidence.viewPath}`, {
    headers: { Cookie: serializeCookies(adminJar) },
  });
  assert.equal(adminImg.status, 200);

  const driverBImg = await fetch(`${baseUrl}/api${pay1.evidence.viewPath}`, {
    headers: { Cookie: serializeCookies(driverBJar) },
  });
  assert.equal(driverBImg.status, 403);

  const unauthImg = await fetch(`${baseUrl}/api${pay1.evidence.viewPath}`);
  assert.equal(unauthImg.status, 401);

  // 7) Driver cannot self-verify or reject
  const driverSelfVerify = await requestJson(
    `/api/deliveries/payments/${pay1.id}/verify`,
    { method: "POST", jar: driverAJar, body: {} }
  );
  assert.equal(driverSelfVerify.response.status, 403);

  // 8) Verify UPI payment #1 with concurrent race test across 2 admins: only 1 succeeds
  const [v1, v2] = await Promise.all([
    requestJson(`/api/deliveries/payments/${pay1.id}/verify`, {
      method: "POST",
      jar: adminJar,
      extraHeaders: { "Idempotency-Key": "verify-race-1" },
      body: { notes: "Matched bank credit" },
    }),
    requestJson(`/api/deliveries/payments/${pay1.id}/verify`, {
      method: "POST",
      jar: admin2Jar,
      extraHeaders: { "Idempotency-Key": "verify-race-2" },
      body: { notes: "Concurrent verify" },
    }),
  ]);
  const verifyStatuses = [v1.response.status, v2.response.status].sort();
  assert.deepEqual(verifyStatuses, [200, 409]);

  const verifyWinner = v1.response.status === 200 ? v1 : v2;
  const winnerKey =
    v1.response.status === 200 ? "verify-race-1" : "verify-race-2";
  assert.equal(verifyWinner.data.data.financialSummary.verifiedPaidPaise, 15000);
  assert.equal(verifyWinner.data.data.financialSummary.outstandingPaise, 17200);
  assert.equal(
    verifyWinner.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID
  );

  // Replay winning verification -> idempotentReplay true
  const verifyReplay = await requestJson(
    `/api/deliveries/payments/${pay1.id}/verify`,
    {
      method: "POST",
      jar: v1.response.status === 200 ? adminJar : admin2Jar,
      extraHeaders: { "Idempotency-Key": winnerKey },
      body: {},
    }
  );
  assert.equal(verifyReplay.response.status, 200);
  assert.equal(verifyReplay.data.data.idempotentReplay, true);

  // Duplicate verification without matching key -> 409
  const dupVerify = await requestJson(
    `/api/deliveries/payments/${pay1.id}/verify`,
    { method: "POST", jar: adminJar, body: {} }
  );
  assert.equal(dupVerify.response.status, 409);

  // 9) Overpayment protection: headroom is 17200; submitting 17201 must fail
  const overPay = await requestJson(`/api/deliveries/${deliveryId}/payments`, {
    method: "POST",
    jar: driverAJar,
    body: {
      paymentMethod: PAYMENT_METHODS.CASH,
      amountPaise: 17201,
    },
  });
  assert.equal(overPay.response.status, 400);
  assert.equal(overPay.data.error.code, "OVERPAYMENT_NOT_ALLOWED");

  // 10) Submit partial CASH payment #2 (10000 paise) -> verify then REJECT flow
  const cashRejectTarget = await requestJson(
    `/api/deliveries/${deliveryId}/payments`,
    {
      method: "POST",
      jar: driverAJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 10000,
        collectorNotes: "Cash partial collection",
      },
    }
  );
  assert.equal(cashRejectTarget.response.status, 201);
  const pay2 = cashRejectTarget.data.data.payment;
  // Available headroom dropped from 17200 -> 7200 while pay2 pending
  assert.equal(
    cashRejectTarget.data.data.financialSummary.availableHeadroomPaise,
    7200
  );

  // Rejecting requires mandatory reason >= 3 chars
  const rejectNoReason = await requestJson(
    `/api/deliveries/payments/${pay2.id}/reject`,
    { method: "POST", jar: adminJar, body: { reason: "x" } }
  );
  assert.equal(rejectNoReason.response.status, 400);

  // Reject pay2 -> rejected amount stays excluded from verifiedPaid, AND headroom 17200 restored!
  const rejectPay2 = await requestJson(
    `/api/deliveries/payments/${pay2.id}/reject`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Cash shortage reported by cashier" },
    }
  );
  assert.equal(rejectPay2.response.status, 200);
  assert.equal(rejectPay2.data.data.financialSummary.verifiedPaidPaise, 15000);
  assert.equal(rejectPay2.data.data.financialSummary.rejectedPaymentPaise, 10000);
  assert.equal(
    rejectPay2.data.data.financialSummary.availableHeadroomPaise,
    17200
  );
  assert.equal(rejectPay2.data.data.financialSummary.outstandingPaise, 17200);

  // 11) Concurrent submission race against 17200 headroom (two 10000 requests): strictly ONE succeeds
  const [racePay1, racePay2] = await Promise.all([
    requestJson(`/api/deliveries/${deliveryId}/payments`, {
      method: "POST",
      jar: driverAJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 10000,
        collectorNotes: "Concurrent race 1",
      },
    }),
    requestJson(`/api/deliveries/${deliveryId}/payments`, {
      method: "POST",
      jar: driverAJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 10000,
        collectorNotes: "Concurrent race 2",
      },
    }),
  ]);
  const raceSuccessCount = [racePay1, racePay2].filter(
    (r) => r.response.status === 201
  ).length;
  assert.equal(raceSuccessCount, 1);

  const winnerRacePay =
    racePay1.response.status === 201
      ? racePay1.data.data.payment
      : racePay2.data.data.payment;

  assert.equal(
    (
      await requestJson(
        `/api/deliveries/payments/${winnerRacePay.id}/verify`,
        { method: "POST", jar: adminJar, body: {} }
      )
    ).response.status,
    200
  );

  // Remaining headroom = 7200. Verify Transaction Rollback cleans up Cloudinary upload!
  const destroyedBeforeRollback = destroyedPublicIds.length;
  await assert.rejects(
    submitDeliveryPayment({
      deliveryId,
      payload: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 7200,
      },
      file: {
        buffer: VALID_JPG_BYTES,
        mimetype: "image/jpeg",
        originalname: "rollback-proof.jpg",
      },
      actingUser: driverA,
      beforeCommitHook: async () => {
        throw new Error("Simulated payment transaction rollback");
      },
    }),
    /Simulated payment transaction rollback/
  );
  assert.equal(destroyedPublicIds.length, destroyedBeforeRollback + 1);

  // 12) Admin direct counter payment requires mandatory reason, settles final 7200 -> PAID
  const adminDirectNoReason = await requestJson(
    `/api/deliveries/${deliveryId}/payments`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 7200,
      },
    }
  );
  assert.equal(adminDirectNoReason.response.status, 400);

  const adminDirectOk = await requestJson(
    `/api/deliveries/${deliveryId}/payments`,
    {
      method: "POST",
      jar: adminJar,
      body: {
        paymentMethod: PAYMENT_METHODS.CASH,
        amountPaise: 7200,
        adminDirectReason: "Shopkeeper settled remaining balance at warehouse office",
      },
    }
  );
  assert.equal(adminDirectOk.response.status, 201);
  const payFinal = adminDirectOk.data.data.payment;
  assert.equal(payFinal.isAdminDirectPayment, true);
  assert.equal(payFinal.submittedByRole, ROLES.SUPER_ADMIN);

  // Rollback test on approvePaymentRecord
  await assert.rejects(
    approvePaymentRecord({
      paymentId: payFinal.id,
      notes: "Should roll back",
      actingUser: adminUser,
      beforeCommitHook: async () => {
        throw new Error("Simulated verify rollback");
      },
    }),
    /Simulated verify rollback/
  );

  // Final verification completes full paid balance = 32200, outstanding = 0, paymentStatus = PAID,
  // AND deliveryStatus stays RECONCILED (never auto-closed!)
  const verifyFinal = await requestJson(
    `/api/deliveries/payments/${payFinal.id}/verify`,
    { method: "POST", jar: admin2Jar, body: { notes: "Cash confirmed in drawer" } }
  );
  assert.equal(verifyFinal.response.status, 200);
  assert.equal(verifyFinal.data.data.financialSummary.verifiedPaidPaise, 32200);
  assert.equal(verifyFinal.data.data.financialSummary.outstandingPaise, 0);
  assert.equal(
    verifyFinal.data.data.financialSummary.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PAID
  );
  assert.equal(
    verifyFinal.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.RECONCILED
  );

  // Admin payment listing works with filters
  const listRes = await requestJson(
    "/api/deliveries/payments?verificationStatus=VERIFIED",
    { jar: adminJar }
  );
  assert.equal(listRes.response.status, 200);
  assert.ok(listRes.data.data.length >= 3);

  // Inventory remains strictly untouched throughout Phase 7
  const invWhiteAfter = await InventoryItem.findById(pricedWhiteEggs._id).lean();
  assert.equal(invWhiteAfter.totalBaseEggs, invWhiteBefore.totalBaseEggs);
  assert.equal(
    invWhiteAfter.availableBaseEggs,
    invWhiteBefore.availableBaseEggs
  );
  assert.equal(invWhiteAfter.reservedBaseEggs, invWhiteBefore.reservedBaseEggs);
  assert.equal(await InventoryMovement.countDocuments(), movementsBefore);

  // Notifications & audit records created
  const payAudits = await AuditLog.countDocuments({
    module: "PAYMENTS",
    "metadata.deliveryId": new mongoose.Types.ObjectId(deliveryId),
  });
  assert.ok(payAudits >= 6);
  const payNotifs = await Notification.countDocuments({
    relatedEntityId: deliveryId,
    type: {
      $in: [
        NOTIFICATION_TYPES.PAYMENT_SUBMITTED,
        NOTIFICATION_TYPES.PAYMENT_VERIFIED,
        NOTIFICATION_TYPES.PAYMENT_REJECTED,
      ],
    },
  });
  assert.ok(payNotifs >= 4);
});

test("Audit checks: reassignment preserves prices, 5-tier paymentStatus precedence, verify-vs-reject race, and orphan cleanup failure logging", async () => {
  const driverPass = "PayDriver!2026#";
  const [driverC, driverD] = await User.create([
    {
      fullName: "Audit Driver C",
      email: "audit.driver.c@example.com",
      phone: "+919400000093",
      password: driverPass,
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
      mustChangePassword: false,
    },
    {
      fullName: "Audit Driver D",
      email: "audit.driver.d@example.com",
      phone: "+919400000094",
      password: driverPass,
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
      mustChangePassword: false,
    },
  ]);
  const driverCJar = await loginUser("audit.driver.c@example.com", driverPass);
  const driverDJar = await loginUser("audit.driver.d@example.com", driverPass);

  // 1) Reassignment must NOT overwrite existing delivery item prices (neither CATALOG nor UNPRICED)
  const reassignDeliveryCreate = await requestJson("/api/deliveries", {
    method: "POST",
    jar: adminJar,
    body: {
      shopId: shop._id.toString(),
      deliveryPersonnelId: driverC._id.toString(),
      items: [
        {
          inventoryItemId: pricedWhiteEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS, // frozen at current catalog price 900
        },
        {
          inventoryItemId: unpricedEggs._id.toString(),
          requestedQuantity: 1,
          requestedUnit: INVENTORY_UNITS.TRAYS, // frozen as UNPRICED (null)
        },
      ],
    },
  });
  assert.equal(reassignDeliveryCreate.response.status, 201);
  const reassignDelId = reassignDeliveryCreate.data.data.delivery.id;

  // Driver C rejects assignment
  assert.equal(
    (
      await requestJson(`/api/deliveries/${reassignDelId}/reject`, {
        method: "POST",
        jar: driverCJar,
        body: { reason: "Vehicle issue" },
      })
    ).response.status,
    200
  );

  // Admin changes catalog prices AFTER creation and BEFORE reassignment
  assert.equal(
    (
      await requestJson(`/api/inventory/${pricedWhiteEggs._id}`, {
        method: "PATCH",
        jar: adminJar,
        body: { pricePerEggPaise: 1200 },
      })
    ).response.status,
    200
  );
  assert.equal(
    (
      await requestJson(`/api/inventory/${unpricedEggs._id}`, {
        method: "PATCH",
        jar: adminJar,
        body: { pricePerEggPaise: 500 },
      })
    ).response.status,
    200
  );

  // Reassign to Driver D -> frozen prices MUST stay 900 (CATALOG) and null (UNPRICED)
  const reassignRes = await requestJson(
    `/api/deliveries/${reassignDelId}/reassign`,
    {
      method: "POST",
      jar: adminJar,
      body: { deliveryPersonnelId: driverD._id.toString() },
    }
  );
  assert.equal(reassignRes.response.status, 200);
  const reassignedItems = reassignRes.data.data.delivery.items;
  assert.equal(reassignedItems[0].pricePerEggPaise, 900);
  assert.equal(reassignedItems[0].priceSource, PRICE_SOURCES.CATALOG);
  assert.equal(reassignedItems[1].pricePerEggPaise, null);
  assert.equal(reassignedItems[1].priceSource, PRICE_SOURCES.UNPRICED);

  // Clean up driver D assignment via pre-dispatch cancel so driver D is free for next test
  assert.equal(
    (
      await requestJson(`/api/deliveries/${reassignDelId}/cancel`, {
        method: "POST",
        jar: adminJar,
        body: { reason: "Audit reassignment check complete" },
      })
    ).response.status,
    200
  );

  // 2) Payment status precedence + verify-vs-reject race + PaymentRecord sum consistency
  // Create reconciled delivery: 1 tray pricedBrownEggs (override 500 paise/egg -> 24 * 500 = 12000 paise)
  const del2Id = await createReconciledDelivery({
    driver: driverD,
    driverJar: driverDJar,
    deliveryItems: [
      {
        inventoryItemId: pricedBrownEggs._id.toString(),
        requestedQuantity: 1,
        requestedUnit: INVENTORY_UNITS.TRAYS,
        overridePricePerEggPaise: 500,
        priceOverrideReason: "Audit precedence test pricing",
      },
    ],
    reconciliationItems: [
      {
        inventoryItemId: pricedBrownEggs._id.toString(),
        deliveredEggs: 24,
        undeliveredEggs: 0,
        damagedEggs: 0,
      },
    ],
  });

  // Initial: UNPAID
  let ov = await requestJson(`/api/deliveries/${del2Id}/payments`, {
    jar: driverDJar,
  });
  assert.equal(ov.data.data.financialSummary.paymentStatus, DELIVERY_PAYMENT_STATUSES.UNPAID);

  // Submit P1 (4000) -> PENDING_VERIFICATION
  const p1 = await requestJson(`/api/deliveries/${del2Id}/payments`, {
    method: "POST",
    jar: driverDJar,
    body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 4000 },
  });
  assert.equal(p1.response.status, 201);
  assert.equal(
    p1.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION
  );

  // Reject P1 -> REJECTED (no verified or pending, rejected history exists)
  const p1Reject = await requestJson(
    `/api/deliveries/payments/${p1.data.data.payment.id}/reject`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "Short cash receipt" },
    }
  );
  assert.equal(p1Reject.response.status, 200);
  assert.equal(
    p1Reject.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.REJECTED
  );
  assert.equal(p1Reject.data.data.financialSummary.outstandingPaise, 12000);
  assert.equal(p1Reject.data.data.financialSummary.availableHeadroomPaise, 12000);

  // Submit P2 (5000) -> PENDING_VERIFICATION (takes precedence over REJECTED)
  const p2 = await requestJson(`/api/deliveries/${del2Id}/payments`, {
    method: "POST",
    jar: driverDJar,
    body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 5000 },
  });
  assert.equal(p2.response.status, 201);
  assert.equal(
    p2.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION
  );

  // Concurrent Verify vs Reject race on P2 -> strictly [200, 409]
  const [vrVerify, vrReject] = await Promise.all([
    requestJson(`/api/deliveries/payments/${p2.data.data.payment.id}/verify`, {
      method: "POST",
      jar: adminJar,
      body: { notes: "Admin 1 verify" },
    }),
    requestJson(`/api/deliveries/payments/${p2.data.data.payment.id}/reject`, {
      method: "POST",
      jar: admin2Jar,
      body: { reason: "Admin 2 concurrent reject" },
    }),
  ]);
  assert.deepEqual(
    [vrVerify.response.status, vrReject.response.status].sort(),
    [200, 409]
  );

  // Ensure verified partial baseline (verify P2 if reject won race)
  if (vrReject.response.status === 200) {
    const p2Replacement = await requestJson(`/api/deliveries/${del2Id}/payments`, {
      method: "POST",
      jar: driverDJar,
      body: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 5000 },
    });
    assert.equal(p2Replacement.response.status, 201);
    assert.equal(
      (
        await requestJson(
          `/api/deliveries/payments/${p2Replacement.data.data.payment.id}/verify`,
          { method: "POST", jar: adminJar, body: {} }
        )
      ).response.status,
      200
    );
  }

  // After partial verification with 0 pending -> PARTIALLY_PAID
  ov = await requestJson(`/api/deliveries/${del2Id}/payments`, {
    jar: driverDJar,
  });
  assert.equal(
    ov.data.data.financialSummary.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID
  );
  assert.equal(ov.data.data.financialSummary.verifiedPaidPaise, 5000);

  // Submit P3 (3000) while P2 already verified -> MUST become PENDING_VERIFICATION (precedence over PARTIALLY_PAID)
  const p3 = await requestJson(`/api/deliveries/${del2Id}/payments`, {
    method: "POST",
    jar: driverDJar,
    body: {
      paymentMethod: PAYMENT_METHODS.UPI,
      amountPaise: 3000,
      transactionReference: "UTR-AUDIT-P3",
    },
  });
  assert.equal(p3.response.status, 201);
  assert.equal(
    p3.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION
  );
  assert.equal(p3.data.data.financialSummary.availableHeadroomPaise, 4000);

  // Reject P3 -> MUST return to PARTIALLY_PAID (and retain 5000 verified, free P3's 3000 headroom)
  const p3Reject = await requestJson(
    `/api/deliveries/payments/${p3.data.data.payment.id}/reject`,
    {
      method: "POST",
      jar: adminJar,
      body: { reason: "UTR mismatch on statement" },
    }
  );
  assert.equal(p3Reject.response.status, 200);
  assert.equal(
    p3Reject.data.data.delivery.paymentStatus,
    DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID
  );
  assert.equal(p3Reject.data.data.financialSummary.verifiedPaidPaise, 5000);
  assert.equal(p3Reject.data.data.financialSummary.availableHeadroomPaise, 7000);
  assert.equal(
    p3Reject.data.data.delivery.deliveryStatus,
    DELIVERY_STATUSES.RECONCILED
  );

  // Verify Delivery fields strictly equal raw PaymentRecord aggregation in MongoDB
  const [dbDel2, dbPayments2] = await Promise.all([
    Delivery.findById(del2Id).lean(),
    PaymentRecord.find({ delivery: del2Id }).lean(),
  ]);
  const expectedVerified = dbPayments2
    .filter((p) => p.verificationStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED)
    .reduce((s, p) => s + p.amountPaise, 0);
  const expectedPending = dbPayments2
    .filter(
      (p) =>
        p.verificationStatus === PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION
    )
    .reduce((s, p) => s + p.amountPaise, 0);
  const expectedRejected = dbPayments2
    .filter((p) => p.verificationStatus === PAYMENT_VERIFICATION_STATUSES.REJECTED)
    .reduce((s, p) => s + p.amountPaise, 0);

  assert.equal(dbDel2.verifiedPaidPaise, expectedVerified);
  assert.equal(dbDel2.pendingVerificationPaise, expectedPending);
  assert.equal(dbDel2.rejectedPaymentPaise, expectedRejected);
  assert.equal(dbDel2.outstandingPaise, 12000 - expectedVerified);

  // 3) Simulate Cloudinary deletion failure during DB transaction rollback:
  // Original DB error surfaces cleanly AND orphan asset metadata is logged safely without secrets/URLs
  const orphanEvents = [];
  const uploadedOrphanIds = [];
  setEvidenceStorageAdapter({
    async uploadEvidence({ buffer, deliveryId: dId, validatedMeta }) {
      const publicId = `green-valley-eggs/test/payment-evidence/${dId}/orphan-${crypto.randomUUID()}`;
      uploadedOrphanIds.push(publicId);
      return {
        storageProvider: "CLOUDINARY",
        publicId,
        assetId: `asset_orphan_${buffer.length}`,
        originalFilename: validatedMeta.originalFilename,
        format: validatedMeta.format,
        mimeType: validatedMeta.mimeType,
        bytes: validatedMeta.bytes,
        width: 400,
        height: 400,
        resourceType: "image",
        deliveryType: "authenticated",
      };
    },
    async fetchEvidenceBuffer() {
      throw new Error("Unused");
    },
    async destroyEvidence() {
      throw new Error("Simulated Cloudinary destroy outage");
    },
  });
  setOrphanCleanupFailureObserver((payload) => {
    orphanEvents.push(payload);
  });

  try {
    await assert.rejects(
      submitDeliveryPayment({
        deliveryId: del2Id,
        payload: { paymentMethod: PAYMENT_METHODS.CASH, amountPaise: 2000 },
        file: {
          buffer: VALID_PNG_BYTES,
          mimetype: "image/png",
          originalname: "orphan-test.png",
        },
        actingUser: driverD,
        beforeCommitHook: async () => {
          throw new Error("Simulated DB failure with destroy outage");
        },
      }),
      /Simulated DB failure with destroy outage/
    );

    assert.equal(orphanEvents.length, 1);
    assert.equal(orphanEvents[0].orphanCleanupRequired, true);
    assert.equal(orphanEvents[0].publicId, uploadedOrphanIds[0]);
    assert.equal(orphanEvents[0].deliveryId, del2Id);
    assert.equal(orphanEvents[0].errorMessage, "Simulated Cloudinary destroy outage");
    assert.equal("signedUrl" in orphanEvents[0], false);
    assert.equal("api_secret" in orphanEvents[0], false);
  } finally {
    resetEvidenceStorageAdapter();
  }
});
