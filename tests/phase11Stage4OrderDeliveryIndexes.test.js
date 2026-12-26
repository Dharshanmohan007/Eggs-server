import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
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

const TEST_DB_NAME = "green_valley_eggs_test_s4_idx";
const originalMongoUri = process.env.MONGODB_URI;

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = buildTestMongoUri(originalMongoUri, TEST_DB_NAME);
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FRONTEND_URL = "http://localhost:5173";

const mongoose = (await import("mongoose")).default;

// Import migration BEFORE connecting to verify importing does not connect to MongoDB
const {
  migratePhase11Stage4OrderDeliveryIndexes,
  PHASE11_STAGE4_INDEX_SPECS,
} = await import("../src/migrations/phase11Stage4OrderDeliveryIndexes.js");

const { default: connectDatabase, disconnectDatabase } = await import(
  "../src/config/db.js"
);
const Delivery = (await import("../src/models/Delivery.js")).default;
const Order = (await import("../src/models/Order.js")).default;

const silentLogger = pino({ level: "silent" }, new PassThrough());

const makeRawDeliveryDoc = (extra = {}) => {
  const now = new Date();
  return {
    _id: new mongoose.Types.ObjectId(),
    deliveryReference: `DEL-MIG-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
    shop: new mongoose.Types.ObjectId(),
    shopSnapshot: {
      shopName: "Migration Test Shop",
      ownerName: "Owner",
      phone: "+919800001111",
      address: "1 Test Lane",
      city: "Bengaluru",
    },
    createdBy: new mongoose.Types.ObjectId(),
    lastUpdatedBy: new mongoose.Types.ObjectId(),
    items: [
      {
        inventoryItem: new mongoose.Types.ObjectId(),
        itemNameSnapshot: "White Eggs",
        eggTypeSnapshot: "WHITE_STD",
        requestedQuantity: 1,
        requestedUnit: "TRAYS",
        conversionFactorUsed: 30,
        packagingSnapshot: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
        neededEggs: 30,
        dispatchedEggs: 0,
        pricePerEggPaise: 600,
        priceSource: "CATALOG",
      },
    ],
    totalRequestedBaseEggs: 30,
    deliveryStatus: "ASSIGNED",
    assignmentStatus: "PENDING_ACCEPTANCE",
    reservationStatus: "RESERVED",
    assignmentCycle: 1,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
};

const makeRawOrderDoc = (extra = {}) => {
  const now = new Date();
  const orderId = new mongoose.Types.ObjectId();
  return {
    _id: orderId,
    orderReference: `ORD-MIG-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
    shop: new mongoose.Types.ObjectId(),
    shopSnapshot: {
      shopName: "Migration Test Shop",
      ownerName: "Owner",
      phone: "+919800001111",
      address: "1 Test Lane",
      city: "Bengaluru",
    },
    shopkeeper: new mongoose.Types.ObjectId(),
    items: [
      {
        inventoryItem: new mongoose.Types.ObjectId(),
        itemName: "White Eggs",
        eggType: "WHITE_STD",
        packagingSnapshot: { eggsPerTray: 30, traysPerBox: 10, traysPerRack: 12 },
        requestedUnit: "TRAYS",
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
    orderStatus: "APPROVED",
    reservationStatus: "RESERVED",
    reservationMetadata: {
      reservedAt: now,
      operationKeyPrefix: `order:${orderId.toString()}`,
    },
    submittedAt: now,
    reviewDeadline: new Date(now.getTime() + 86400000),
    createdBy: new mongoose.Types.ObjectId(),
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
};

test("Importing Stage 4 migration module does not connect to MongoDB", () => {
  assert.equal(mongoose.connection.readyState, 0);
  assert.equal(PHASE11_STAGE4_INDEX_SPECS.length, 2);
});

test("Stage 4 index migration lifecycle on isolated test database", async (t) => {
  assert.notEqual(
    process.env.MONGODB_URI,
    originalMongoUri,
    "Test suite must target an isolated database URI"
  );

  mongoose.set("autoIndex", false);
  await connectDatabase();
  assert.equal(mongoose.connection.name, TEST_DB_NAME);
  await mongoose.connection.dropDatabase();

  t.after(async () => {
    try {
      if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase();
      }
    } finally {
      await disconnectDatabase();
    }
  });

  const db = mongoose.connection.db;
  const deliveryColName = Delivery.collection.collectionName;
  const orderColName = Order.collection.collectionName;

  await db.createCollection(deliveryColName);
  await db.createCollection(orderColName);

  // Add an unrelated custom index to confirm migration never drops unrelated indexes
  await db
    .collection(deliveryColName)
    .createIndex({ deliveryInstructions: 1 }, { name: "custom_unrelated_del_idx" });
  await db
    .collection(orderColName)
    .createIndex({ notes: 1 }, { name: "custom_unrelated_ord_idx" });

  // 1. Dry-run creates zero indexes
  const dryReport = await migratePhase11Stage4OrderDeliveryIndexes({
    dryRun: true,
    loggerInstance: silentLogger,
  });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.missing.length, 2);
  assert.equal(dryReport.created.length, 0);
  assert.equal(dryReport.conflicts.length, 0);
  assert.equal(dryReport.duplicateConflicts.length, 0);

  const delIndexesAfterDry = await db.collection(deliveryColName).indexes();
  const ordIndexesAfterDry = await db.collection(orderColName).indexes();
  assert.equal(
    delIndexesAfterDry.some((i) => i.name === "delivery_source_order_unique"),
    false
  );
  assert.equal(
    ordIndexesAfterDry.some((i) => i.name === "order_linked_delivery_unique"),
    false
  );

  // 2. First execution creates both required indexes
  const firstRun = await migratePhase11Stage4OrderDeliveryIndexes({
    dryRun: false,
    loggerInstance: silentLogger,
  });
  assert.equal(firstRun.created.length, 2);
  assert.equal(firstRun.missing.length, 2);
  assert.equal(firstRun.existing.length, 0);

  const delIndexesAfterRun = await db.collection(deliveryColName).indexes();
  const ordIndexesAfterRun = await db.collection(orderColName).indexes();

  const srcOrderIdx = delIndexesAfterRun.find(
    (i) => i.name === "delivery_source_order_unique"
  );
  assert.ok(srcOrderIdx);
  assert.equal(srcOrderIdx.unique, true);
  assert.deepEqual(srcOrderIdx.key, { sourceOrder: 1 });
  assert.deepEqual(srcOrderIdx.partialFilterExpression, {
    sourceOrder: { $type: "objectId" },
  });

  const linkedDelIdx = ordIndexesAfterRun.find(
    (i) => i.name === "order_linked_delivery_unique"
  );
  assert.ok(linkedDelIdx);
  assert.equal(linkedDelIdx.unique, true);
  assert.deepEqual(linkedDelIdx.key, { linkedDelivery: 1 });
  assert.deepEqual(linkedDelIdx.partialFilterExpression, {
    linkedDelivery: { $type: "objectId" },
  });

  // Unrelated indexes untouched
  assert.ok(
    delIndexesAfterRun.some((i) => i.name === "custom_unrelated_del_idx")
  );
  assert.ok(
    ordIndexesAfterRun.some((i) => i.name === "custom_unrelated_ord_idx")
  );

  // 3. Second execution is idempotent
  const secondRun = await migratePhase11Stage4OrderDeliveryIndexes({
    dryRun: false,
    loggerInstance: silentLogger,
  });
  assert.equal(secondRun.created.length, 0);
  assert.equal(secondRun.missing.length, 0);
  assert.equal(secondRun.existing.length, 2);

  // 4, 5 & 6. Multiple null and missing sourceOrder / linkedDelivery documents coexist
  await db.collection(deliveryColName).insertMany([
    makeRawDeliveryDoc({ sourceOrder: null }),
    makeRawDeliveryDoc({ sourceOrder: null }),
    (() => {
      const doc = makeRawDeliveryDoc();
      delete doc.sourceOrder;
      return doc;
    })(),
    (() => {
      const doc = makeRawDeliveryDoc();
      delete doc.sourceOrder;
      return doc;
    })(),
  ]);

  await db.collection(orderColName).insertMany([
    makeRawOrderDoc({ linkedDelivery: null }),
    makeRawOrderDoc({ linkedDelivery: null }),
    (() => {
      const doc = makeRawOrderDoc();
      delete doc.linkedDelivery;
      return doc;
    })(),
  ]);

  // Unique constraint blocks duplicate non-null ObjectIds
  const sharedOrderId = new mongoose.Types.ObjectId();
  await db
    .collection(deliveryColName)
    .insertOne(makeRawDeliveryDoc({ sourceOrder: sharedOrderId }));
  await assert.rejects(
    db
      .collection(deliveryColName)
      .insertOne(makeRawDeliveryDoc({ sourceOrder: sharedOrderId })),
    (err) => err?.code === 11000
  );

  const sharedDeliveryId = new mongoose.Types.ObjectId();
  await db
    .collection(orderColName)
    .insertOne(makeRawOrderDoc({ linkedDelivery: sharedDeliveryId }));
  await assert.rejects(
    db
      .collection(orderColName)
      .insertOne(makeRawOrderDoc({ linkedDelivery: sharedDeliveryId })),
    (err) => err?.code === 11000
  );

  // 7. Duplicate non-null sourceOrder references cause safe abort (no record deletion/rewrite)
  await db.collection(deliveryColName).dropIndex("delivery_source_order_unique");
  await db
    .collection(deliveryColName)
    .insertOne(makeRawDeliveryDoc({ sourceOrder: sharedOrderId }));

  const dupSourceDry = await migratePhase11Stage4OrderDeliveryIndexes({
    dryRun: true,
    loggerInstance: silentLogger,
  });
  assert.equal(dupSourceDry.duplicateConflicts.length, 1);
  assert.equal(dupSourceDry.duplicateConflicts[0].field, "sourceOrder");
  assert.equal(dupSourceDry.duplicateConflicts[0].samples[0].count, 2);

  await assert.rejects(
    migratePhase11Stage4OrderDeliveryIndexes({
      dryRun: false,
      loggerInstance: silentLogger,
    }),
    (err) => {
      assert.equal(err.report.duplicateConflicts.length, 1);
      return true;
    }
  );
  assert.equal(
    await db
      .collection(deliveryColName)
      .countDocuments({ sourceOrder: sharedOrderId }),
    2
  );

  // Clean duplicate sourceOrder doc & recreate index cleanly
  await db
    .collection(deliveryColName)
    .deleteMany({ sourceOrder: sharedOrderId });
  await migratePhase11Stage4OrderDeliveryIndexes({
    dryRun: false,
    loggerInstance: silentLogger,
  });

  // 8. Duplicate non-null linkedDelivery references cause safe abort
  await db.collection(orderColName).dropIndex("order_linked_delivery_unique");
  await db
    .collection(orderColName)
    .insertOne(makeRawOrderDoc({ linkedDelivery: sharedDeliveryId }));

  await assert.rejects(
    migratePhase11Stage4OrderDeliveryIndexes({
      dryRun: false,
      loggerInstance: silentLogger,
    }),
    (err) => {
      assert.equal(err.report.duplicateConflicts.length, 1);
      assert.equal(err.report.duplicateConflicts[0].field, "linkedDelivery");
      return true;
    }
  );
  assert.equal(
    await db
      .collection(orderColName)
      .countDocuments({ linkedDelivery: sharedDeliveryId }),
    2
  );

  // Clean duplicate linkedDelivery & restore clean state
  await db
    .collection(orderColName)
    .deleteMany({ linkedDelivery: sharedDeliveryId });
  await migratePhase11Stage4OrderDeliveryIndexes({
    dryRun: false,
    loggerInstance: silentLogger,
  });

  // 9. Incompatible existing same-name and same-key indexes cause safe abort without dropping unrelated indexes
  await db.collection(deliveryColName).dropIndex("delivery_source_order_unique");
  await db
    .collection(deliveryColName)
    .createIndex({ shop: 1 }, { name: "delivery_source_order_unique" });

  await db.collection(orderColName).dropIndex("order_linked_delivery_unique");
  await db
    .collection(orderColName)
    .createIndex({ linkedDelivery: 1 }, { name: "legacy_non_unique_linked_idx" });

  await assert.rejects(
    migratePhase11Stage4OrderDeliveryIndexes({
      dryRun: false,
      loggerInstance: silentLogger,
    }),
    (err) => {
      assert.equal(err.report.conflicts.length, 2);
      assert.ok(
        err.report.conflicts.some(
          (c) => c.requestedName === "delivery_source_order_unique"
        )
      );
      assert.ok(
        err.report.conflicts.some(
          (c) => c.requestedName === "order_linked_delivery_unique"
        )
      );
      return true;
    }
  );

  // Unrelated indexes still intact
  const delIndexesAtEnd = await db.collection(deliveryColName).indexes();
  assert.ok(delIndexesAtEnd.some((i) => i.name === "custom_unrelated_del_idx"));
});
