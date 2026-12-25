import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import connectDatabase, { disconnectDatabase } from "../config/db.js";
import "../config/env.js";
import Cart from "../models/Cart.js";
import Order from "../models/Order.js";
import logger from "../utils/logger.js";

export const PHASE11_ORDER_INDEX_SPECS = [
  {
    model: Cart,
    collectionName: Cart.collection.collectionName,
    indexes: [
      {
        name: "cart_shop_unique",
        keys: { shop: 1 },
        options: { unique: true },
      },
      {
        name: "cart_shopkeeper_updated",
        keys: { shopkeeper: 1, updatedAt: -1 },
        options: {},
      },
    ],
  },
  {
    model: Order,
    collectionName: Order.collection.collectionName,
    indexes: [
      {
        name: "order_reference_unique",
        keys: { orderReference: 1 },
        options: { unique: true },
      },
      {
        name: "order_shop_idempotency_unique",
        keys: { shop: 1, idempotencyKey: 1 },
        options: {
          unique: true,
          partialFilterExpression: { idempotencyKey: { $type: "string" } },
        },
      },
      {
        name: "order_shop_created",
        keys: { shop: 1, createdAt: -1 },
        options: {},
      },
      {
        name: "order_shop_status_created",
        keys: { shop: 1, orderStatus: 1, createdAt: -1 },
        options: {},
      },
      {
        name: "order_status_review_deadline",
        keys: { orderStatus: 1, reviewDeadline: 1 },
        options: {},
      },
      {
        name: "order_status_submitted",
        keys: { orderStatus: 1, submittedAt: -1 },
        options: {},
      },
      {
        name: "order_shopkeeper_created",
        keys: { shopkeeper: 1, createdAt: -1 },
        options: {},
      },
    ],
  },
];

const stableJson = (obj) => {
  if (obj === null || obj === undefined || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map(stableJson).join(",")}]`;
  }
  const entries = Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`);
  return `{${entries.join(",")}}`;
};

const keysMatchInOrder = (a = {}, b = {}) => {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && a[k] === b[k]);
};

const isCompatibleExistingIndex = (existingIdx, spec) => {
  if (!keysMatchInOrder(existingIdx.key, spec.keys)) {
    return false;
  }

  const expectedUnique = Boolean(spec.options?.unique);
  const actualUnique = Boolean(existingIdx.unique);
  if (expectedUnique !== actualUnique) {
    return false;
  }

  const expectedPartial = spec.options?.partialFilterExpression || null;
  const actualPartial = existingIdx.partialFilterExpression || null;
  return stableJson(expectedPartial) === stableJson(actualPartial);
};

const collectionExists = async (collectionName) => {
  const db = mongoose.connection.db;
  const matches = await db
    .listCollections({ name: collectionName }, { nameOnly: true })
    .toArray();
  return matches.length > 0;
};

const inspectDuplicates = async () => {
  const duplicateConflicts = [];

  if (await collectionExists(Cart.collection.collectionName)) {
    const dupCarts = await mongoose.connection.db
      .collection(Cart.collection.collectionName)
      .aggregate([
        {
          $group: {
            _id: "$shop",
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
        { $limit: 10 },
      ])
      .toArray();

    if (dupCarts.length > 0) {
      duplicateConflicts.push({
        collection: Cart.collection.collectionName,
        index: "cart_shop_unique",
        reason: "Duplicate carts found for the same shop",
        sampleCount: dupCarts.length,
        samples: dupCarts,
      });
    }
  }

  if (await collectionExists(Order.collection.collectionName)) {
    const orderCol = mongoose.connection.db.collection(
      Order.collection.collectionName
    );

    const dupRefs = await orderCol
      .aggregate([
        {
          $group: {
            _id: "$orderReference",
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
        { $limit: 10 },
      ])
      .toArray();

    if (dupRefs.length > 0) {
      duplicateConflicts.push({
        collection: Order.collection.collectionName,
        index: "order_reference_unique",
        reason: "Duplicate orderReference values found in orders collection",
        sampleCount: dupRefs.length,
        samples: dupRefs,
      });
    }

    const dupIdemp = await orderCol
      .aggregate([
        {
          $match: {
            idempotencyKey: { $type: "string" },
          },
        },
        {
          $group: {
            _id: { shop: "$shop", idempotencyKey: "$idempotencyKey" },
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
        { $limit: 10 },
      ])
      .toArray();

    if (dupIdemp.length > 0) {
      duplicateConflicts.push({
        collection: Order.collection.collectionName,
        index: "order_shop_idempotency_unique",
        reason:
          "Duplicate (shop, idempotencyKey) pairs found in orders collection",
        sampleCount: dupIdemp.length,
        samples: dupIdemp,
      });
    }
  }

  return duplicateConflicts;
};

/**
 * Safely ensures additive indexes for Cart and Order collections.
 * Never drops unrelated indexes and never calls unrestricted syncIndexes().
 */
export const migratePhase11OrderIndexes = async ({ dryRun = false } = {}) => {
  const duplicateConflicts = await inspectDuplicates();

  const report = {
    dryRun: Boolean(dryRun),
    existing: [],
    missing: [],
    conflicts: [],
    duplicateConflicts,
    created: [],
  };

  for (const group of PHASE11_ORDER_INDEX_SPECS) {
    const exists = await collectionExists(group.collectionName);
    const liveIndexes = exists
      ? await mongoose.connection.db
          .collection(group.collectionName)
          .indexes()
      : [];

    for (const spec of group.indexes) {
      const sameKeyIdx = liveIndexes.find((idx) =>
        keysMatchInOrder(idx.key, spec.keys)
      );
      const sameNameIdx = liveIndexes.find((idx) => idx.name === spec.name);

      if (sameKeyIdx) {
        if (isCompatibleExistingIndex(sameKeyIdx, spec)) {
          report.existing.push({
            collection: group.collectionName,
            requestedName: spec.name,
            existingName: sameKeyIdx.name,
            keys: spec.keys,
          });
        } else {
          report.conflicts.push({
            collection: group.collectionName,
            requestedName: spec.name,
            existingName: sameKeyIdx.name,
            reason:
              "Existing index with identical keys has incompatible unique or partialFilterExpression options",
            existingSpec: sameKeyIdx,
            requestedSpec: spec,
          });
        }
        continue;
      }

      if (sameNameIdx) {
        report.conflicts.push({
          collection: group.collectionName,
          requestedName: spec.name,
          existingName: sameNameIdx.name,
          reason:
            "Existing index shares requested name but has different key definition",
          existingSpec: sameNameIdx,
          requestedSpec: spec,
        });
        continue;
      }

      report.missing.push({
        collection: group.collectionName,
        name: spec.name,
        keys: spec.keys,
        options: spec.options,
      });
    }
  }

  if (dryRun) {
    return report;
  }

  if (report.conflicts.length > 0 || report.duplicateConflicts.length > 0) {
    const err = new Error(
      `Phase 11 order index migration aborted safely: ${report.conflicts.length} index conflict(s), ${report.duplicateConflicts.length} duplicate-data conflict(s)`
    );
    err.report = report;
    throw err;
  }

  for (const item of report.missing) {
    const col = mongoose.connection.db.collection(item.collection);
    await col.createIndex(item.keys, {
      name: item.name,
      ...item.options,
    });
    report.created.push({
      collection: item.collection,
      name: item.name,
      keys: item.keys,
    });
  }

  return report;
};

const isDirectExecution = () => {
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return currentFile === invokedFile;
};

if (isDirectExecution()) {
  const dryRun = process.argv.includes("--dry-run");
  (async () => {
    try {
      await connectDatabase();
      const result = await migratePhase11OrderIndexes({ dryRun });
      logger.info(
        {
          dryRun: result.dryRun,
          existingCount: result.existing.length,
          missingCount: result.missing.length,
          createdCount: result.created.length,
          conflictCount: result.conflicts.length,
          duplicateConflictCount: result.duplicateConflicts.length,
        },
        "Phase 11 order index migration report"
      );
      if (result.conflicts.length > 0 || result.duplicateConflicts.length > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      logger.error(
        { err: error, report: error?.report || null },
        "Phase 11 order index migration failed"
      );
      process.exitCode = 1;
    } finally {
      await disconnectDatabase();
    }
  })();
}
