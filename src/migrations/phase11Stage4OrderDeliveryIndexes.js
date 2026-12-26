import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import connectDatabase, { disconnectDatabase } from "../config/db.js";
import Delivery from "../models/Delivery.js";
import Order from "../models/Order.js";
import logger from "../utils/logger.js";

export const PHASE11_STAGE4_INDEX_SPECS = [
  {
    model: Delivery,
    collectionName: Delivery.collection.collectionName,
    indexes: [
      {
        name: "delivery_source_order_unique",
        keys: { sourceOrder: 1 },
        options: {
          unique: true,
          partialFilterExpression: {
            sourceOrder: { $type: "objectId" },
          },
        },
      },
    ],
  },
  {
    model: Order,
    collectionName: Order.collection.collectionName,
    indexes: [
      {
        name: "order_linked_delivery_unique",
        keys: { linkedDelivery: 1 },
        options: {
          unique: true,
          partialFilterExpression: {
            linkedDelivery: { $type: "objectId" },
          },
        },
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
  return keysA.every((k, idx) => k === keysB[idx] && a[k] === b[k]);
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
  const db = mongoose.connection.db;

  if (await collectionExists(Delivery.collection.collectionName)) {
    const dupDeliveries = await db
      .collection(Delivery.collection.collectionName)
      .aggregate([
        { $match: { sourceOrder: { $type: "objectId" } } },
        { $group: { _id: "$sourceOrder", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 10 },
      ])
      .toArray();

    if (dupDeliveries.length > 0) {
      duplicateConflicts.push({
        collection: Delivery.collection.collectionName,
        index: "delivery_source_order_unique",
        field: "sourceOrder",
        reason:
          "Duplicate non-null ObjectId sourceOrder references found in deliveries collection",
        sampleCount: dupDeliveries.length,
        samples: dupDeliveries,
      });
    }
  }

  if (await collectionExists(Order.collection.collectionName)) {
    const dupOrders = await db
      .collection(Order.collection.collectionName)
      .aggregate([
        { $match: { linkedDelivery: { $type: "objectId" } } },
        { $group: { _id: "$linkedDelivery", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 10 },
      ])
      .toArray();

    if (dupOrders.length > 0) {
      duplicateConflicts.push({
        collection: Order.collection.collectionName,
        index: "order_linked_delivery_unique",
        field: "linkedDelivery",
        reason:
          "Duplicate non-null ObjectId linkedDelivery references found in orders collection",
        sampleCount: dupOrders.length,
        samples: dupOrders,
      });
    }
  }

  return duplicateConflicts;
};

/**
 * Safely ensures additive partial unique indexes for Order <-> Delivery linkage.
 * Never drops unrelated indexes, never calls syncIndexes(), and never backfills data.
 */
export const migratePhase11Stage4OrderDeliveryIndexes = async ({
  dryRun = false,
  loggerInstance = logger,
} = {}) => {
  loggerInstance.info(
    { dryRun: Boolean(dryRun) },
    "Inspecting Phase 11 Stage 4 Order-to-Delivery indexes"
  );

  const duplicateConflicts = await inspectDuplicates();

  const report = {
    dryRun: Boolean(dryRun),
    existing: [],
    missing: [],
    conflicts: [],
    duplicateConflicts,
    created: [],
  };

  for (const group of PHASE11_STAGE4_INDEX_SPECS) {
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

      if (sameNameIdx && (!sameKeyIdx || sameNameIdx.name !== sameKeyIdx.name)) {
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

      report.missing.push({
        collection: group.collectionName,
        name: spec.name,
        keys: spec.keys,
        options: spec.options,
      });
    }
  }

  if (dryRun) {
    loggerInstance.info(
      {
        dryRun: true,
        existingCount: report.existing.length,
        missingCount: report.missing.length,
        conflictCount: report.conflicts.length,
        duplicateConflictCount: report.duplicateConflicts.length,
      },
      "Phase 11 Stage 4 index migration dry-run completed"
    );
    return report;
  }

  if (report.conflicts.length > 0 || report.duplicateConflicts.length > 0) {
    const err = new Error(
      `Phase 11 Stage 4 index migration aborted safely: ${report.conflicts.length} index conflict(s), ${report.duplicateConflicts.length} duplicate-data conflict(s)`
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

  loggerInstance.info(
    {
      existingCount: report.existing.length,
      createdCount: report.created.length,
    },
    "Phase 11 Stage 4 Order-to-Delivery indexes verified and applied"
  );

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
      // Prevent Mongoose autoIndex from creating indexes behind --dry-run or duplicate checks
      mongoose.set("autoIndex", false);
      await connectDatabase();
      const result = await migratePhase11Stage4OrderDeliveryIndexes({ dryRun });
      logger.info(
        {
          dryRun: result.dryRun,
          existingCount: result.existing.length,
          missingCount: result.missing.length,
          createdCount: result.created.length,
          conflictCount: result.conflicts.length,
          duplicateConflictCount: result.duplicateConflicts.length,
        },
        "Phase 11 Stage 4 Order-to-Delivery index migration report"
      );
      if (result.conflicts.length > 0 || result.duplicateConflicts.length > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      logger.error(
        { err: error, report: error?.report || null },
        "Phase 11 Stage 4 Order-to-Delivery index migration failed"
      );
      process.exitCode = 1;
    } finally {
      await disconnectDatabase();
    }
  })();
}
