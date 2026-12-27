import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import connectDatabase, { disconnectDatabase } from "../config/db.js";
import "../config/env.js";
import InventoryItem from "../models/InventoryItem.js";
import ProductCategory from "../models/ProductCategory.js";
import ProductPriceHistory from "../models/ProductPriceHistory.js";
import ShopCatalogOverride from "../models/ShopCatalogOverride.js";
import logger from "../utils/logger.js";

export const PHASE11_CATALOG_INDEX_SPECS = [
  {
    model: ProductCategory,
    collectionName: ProductCategory.collection.name,
    indexes: [
      {
        name: "eggTypeKey_1",
        key: { eggTypeKey: 1 },
        options: { unique: true },
      },
      {
        name: "normalizedName_1",
        key: { normalizedName: 1 },
        options: { unique: true },
      },
      {
        name: "isActive_1_displayOrder_1_name_1",
        key: { isActive: 1, displayOrder: 1, name: 1 },
        options: {},
      },
    ],
  },
  {
    model: InventoryItem,
    collectionName: InventoryItem.collection.name,
    indexes: [
      {
        name: "isActive_1_catalogVisible_1_displayOrder_1",
        key: { isActive: 1, catalogVisible: 1, displayOrder: 1 },
        options: {},
      },
      {
        name: "category_1_isActive_1_catalogVisible_1",
        key: { category: 1, isActive: 1, catalogVisible: 1 },
        options: {},
      },
      {
        name: "sku_1",
        key: { sku: 1 },
        options: {
          unique: true,
          partialFilterExpression: { sku: { $type: "string" } },
        },
      },
    ],
  },
  {
    model: ProductPriceHistory,
    collectionName: ProductPriceHistory.collection.name,
    indexes: [
      {
        name: "inventoryItem_1_shop_1_effectiveFrom_-1",
        key: { inventoryItem: 1, shop: 1, effectiveFrom: -1 },
        options: {},
      },
      {
        name: "inventoryItem_1_shop_1_effectiveTo_1",
        key: { inventoryItem: 1, shop: 1, effectiveTo: 1 },
        options: {},
      },
      {
        name: "changedBy_1_createdAt_-1",
        key: { changedBy: 1, createdAt: -1 },
        options: {},
      },
    ],
  },
  {
    model: ShopCatalogOverride,
    collectionName: ShopCatalogOverride.collection.name,
    indexes: [
      {
        name: "shop_1_inventoryItem_1",
        key: { shop: 1, inventoryItem: 1 },
        options: { unique: true },
      },
      {
        name: "inventoryItem_1_isVisible_1",
        key: { inventoryItem: 1, isVisible: 1 },
        options: {},
      },
    ],
  },
];

const stableJson = (obj) => {
  if (obj === null || obj === undefined) return "null";
  if (typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableJson).join(",")}]`;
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
  if (!existingIdx || !keysMatchInOrder(existingIdx.key, spec.key)) {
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
  const conflicts = [];

  if (await collectionExists(ProductCategory.collection.name)) {
    const [dupKeys, dupNames] = await Promise.all([
      ProductCategory.aggregate([
        { $group: { _id: "$eggTypeKey", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 5 },
      ]),
      ProductCategory.aggregate([
        { $group: { _id: "$normalizedName", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 5 },
      ]),
    ]);
    if (dupKeys.length > 0) {
      conflicts.push(
        `Duplicate ProductCategory.eggTypeKey values detected (${dupKeys.length} group(s))`
      );
    }
    if (dupNames.length > 0) {
      conflicts.push(
        `Duplicate ProductCategory.normalizedName values detected (${dupNames.length} group(s))`
      );
    }
  }

  if (await collectionExists(InventoryItem.collection.name)) {
    const dupSkus = await InventoryItem.aggregate([
      { $match: { sku: { $type: "string" } } },
      { $group: { _id: "$sku", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ]);
    if (dupSkus.length > 0) {
      conflicts.push(
        `Duplicate non-null InventoryItem.sku values detected (${dupSkus.length} group(s))`
      );
    }
  }

  if (await collectionExists(ShopCatalogOverride.collection.name)) {
    const dupOverrides = await ShopCatalogOverride.aggregate([
      {
        $group: {
          _id: { shop: "$shop", inventoryItem: "$inventoryItem" },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ]);
    if (dupOverrides.length > 0) {
      conflicts.push(
        `Duplicate ShopCatalogOverride (shop, inventoryItem) records detected (${dupOverrides.length} group(s))`
      );
    }
  }

  return conflicts;
};

/**
 * Targeted, additive, idempotent Phase 11 Stage 2 index migration.
 * Never calls unrestricted syncIndexes() and never drops unrelated indexes.
 */
export const migratePhase11CatalogIndexes = async ({
  dryRun = false,
  loggerInstance = logger,
} = {}) => {
  loggerInstance.info(
    { dryRun },
    "Inspecting Phase 11 Stage 2 catalog collections and indexes"
  );

  const duplicateConflicts = await inspectDuplicates();

  const report = {
    dryRun: Boolean(dryRun),
    databaseName: mongoose.connection.name || null,
    existing: [],
    missing: [],
    conflicting: [],
    duplicateDataConflicts: duplicateConflicts,
    created: [],
  };

  for (const group of PHASE11_CATALOG_INDEX_SPECS) {
    const exists = await collectionExists(group.collectionName);
    const liveIndexes = exists ? await group.model.collection.indexes() : [];

    for (const spec of group.indexes) {
      const sameKeyIdx = liveIndexes.find((idx) =>
        keysMatchInOrder(idx.key, spec.key)
      );
      const sameNameIdx = liveIndexes.find((idx) => idx.name === spec.name);

      if (sameKeyIdx) {
        if (isCompatibleExistingIndex(sameKeyIdx, spec)) {
          report.existing.push({
            collection: group.collectionName,
            indexName: sameKeyIdx.name,
            key: spec.key,
          });
        } else {
          report.conflicting.push({
            collection: group.collectionName,
            expectedName: spec.name,
            existingName: sameKeyIdx.name,
            reason:
              "Index with identical key has incompatible unique or partialFilterExpression options",
            existingIndex: sameKeyIdx,
          });
        }
        continue;
      }

      if (sameNameIdx) {
        report.conflicting.push({
          collection: group.collectionName,
          expectedName: spec.name,
          existingName: sameNameIdx.name,
          reason: "Index name already exists with a different key specification",
          existingIndex: sameNameIdx,
        });
        continue;
      }

      report.missing.push({
        collection: group.collectionName,
        indexName: spec.name,
        key: spec.key,
        options: spec.options,
        collectionExists: exists,
      });
    }
  }

  if (dryRun) {
    loggerInstance.info(
      {
        existingCount: report.existing.length,
        missingCount: report.missing.length,
        conflictingCount: report.conflicting.length,
        duplicateDataConflictCount: report.duplicateDataConflicts.length,
      },
      "Phase 11 Stage 2 index migration dry-run completed"
    );
    return report;
  }

  if (report.conflicting.length > 0) {
    throw new Error(
      `Phase 11 catalog migration aborted: ${report.conflicting.length} conflicting existing index(es) detected (${report.conflicting
        .map((c) => `${c.collection}.${c.existingName}`)
        .join(", ")})`
    );
  }

  if (report.duplicateDataConflicts.length > 0) {
    throw new Error(
      `Phase 11 catalog migration aborted: ${report.duplicateDataConflicts.join("; ")}`
    );
  }

  for (const group of PHASE11_CATALOG_INDEX_SPECS) {
    const missingForGroup = report.missing.filter(
      (m) => m.collection === group.collectionName
    );
    if (missingForGroup.length === 0) continue;

    if (!(await collectionExists(group.collectionName))) {
      await mongoose.connection.db.createCollection(group.collectionName);
    }

    for (const item of missingForGroup) {
      await group.model.collection.createIndex(item.key, {
        ...item.options,
        name: item.indexName,
      });
      report.created.push({
        collection: group.collectionName,
        indexName: item.indexName,
      });
    }
  }

  loggerInstance.info(
    {
      existingCount: report.existing.length,
      createdCount: report.created.length,
    },
    "Phase 11 Stage 2 catalog indexes verified and applied"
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
      await connectDatabase();
      const result = await migratePhase11CatalogIndexes({ dryRun });
      logger.info({ report: result }, "Phase 11 catalog index migration completed");
      await disconnectDatabase();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "Phase 11 catalog index migration failed");
      await disconnectDatabase();
      process.exit(1);
    }
  })();
}
