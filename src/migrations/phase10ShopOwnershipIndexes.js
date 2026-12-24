import path from "node:path";
import { fileURLToPath } from "node:url";
import connectDatabase, { disconnectDatabase } from "../config/db.js";
import "../config/env.js";
import Shop from "../models/Shop.js";
import User from "../models/User.js";
import logger from "../utils/logger.js";

const hasExpectedPartialUniqueIndex = (idx, fieldName) =>
  Boolean(idx) &&
  idx.unique === true &&
  Boolean(idx.key && idx.key[fieldName] === 1 && Object.keys(idx.key).length === 1) &&
  idx.partialFilterExpression?.[fieldName]?.$type === "objectId";

/**
 * Targeted, idempotent Phase 10 index migration for 1-to-1 Shop <-> Shopkeeper ownership.
 * Never calls unrestricted syncIndexes(); inspects existing indexes, guards against duplicates,
 * drops only conflicting legacy `ownerUser_1`, and creates exact unique partial indexes.
 */
export const migratePhase10ShopOwnershipIndexes = async ({
  loggerInstance = logger,
} = {}) => {
  loggerInstance.info("Inspecting Shop and User indexes for Phase 10 migration");

  const [shopIndexesBefore, userIndexesBefore] = await Promise.all([
    Shop.collection.indexes(),
    User.collection.indexes(),
  ]);

  const [duplicateShopOwners, duplicateUserShops] = await Promise.all([
    Shop.aggregate([
      { $match: { ownerUser: { $type: "objectId" } } },
      { $group: { _id: "$ownerUser", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ]),
    User.aggregate([
      { $match: { linkedShop: { $type: "objectId" } } },
      { $group: { _id: "$linkedShop", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ]),
  ]);

  if (duplicateShopOwners.length > 0) {
    throw new Error(
      `Phase 10 migration aborted: duplicate non-null Shop.ownerUser links detected (${duplicateShopOwners.length} conflicting owner group(s))`
    );
  }

  if (duplicateUserShops.length > 0) {
    throw new Error(
      `Phase 10 migration aborted: duplicate non-null User.linkedShop links detected (${duplicateUserShops.length} conflicting shop group(s))`
    );
  }

  const existingShopOwnerIdx = shopIndexesBefore.find(
    (idx) => idx.key && idx.key.ownerUser === 1 && Object.keys(idx.key).length === 1
  );

  let droppedLegacyOwnerIndex = false;
  if (
    existingShopOwnerIdx &&
    !hasExpectedPartialUniqueIndex(existingShopOwnerIdx, "ownerUser")
  ) {
    loggerInstance.info(
      { indexName: existingShopOwnerIdx.name },
      "Dropping conflicting legacy non-unique Shop.ownerUser index"
    );
    await Shop.collection.dropIndex(existingShopOwnerIdx.name);
    droppedLegacyOwnerIndex = true;
  }

  const existingUserLinkedShopIdx = userIndexesBefore.find(
    (idx) =>
      idx.key && idx.key.linkedShop === 1 && Object.keys(idx.key).length === 1
  );

  if (
    existingUserLinkedShopIdx &&
    !hasExpectedPartialUniqueIndex(existingUserLinkedShopIdx, "linkedShop")
  ) {
    throw new Error(
      `Phase 10 migration aborted: unexpected conflicting User.linkedShop index "${existingUserLinkedShopIdx.name}" exists`
    );
  }

  if (
    !existingShopOwnerIdx ||
    !hasExpectedPartialUniqueIndex(existingShopOwnerIdx, "ownerUser")
  ) {
    await Shop.collection.createIndex(
      { ownerUser: 1 },
      {
        unique: true,
        partialFilterExpression: { ownerUser: { $type: "objectId" } },
        name: "ownerUser_1",
      }
    );
    loggerInstance.info("Created unique partial Shop.ownerUser index");
  }

  if (!existingUserLinkedShopIdx) {
    await User.collection.createIndex(
      { linkedShop: 1 },
      {
        unique: true,
        partialFilterExpression: { linkedShop: { $type: "objectId" } },
        name: "linkedShop_1",
      }
    );
    loggerInstance.info("Created unique partial User.linkedShop index");
  }

  const [shopIndexesAfter, userIndexesAfter] = await Promise.all([
    Shop.collection.indexes(),
    User.collection.indexes(),
  ]);

  const verifiedShopIdx = shopIndexesAfter.find((idx) =>
    hasExpectedPartialUniqueIndex(idx, "ownerUser")
  );
  const verifiedUserIdx = userIndexesAfter.find((idx) =>
    hasExpectedPartialUniqueIndex(idx, "linkedShop")
  );

  if (!verifiedShopIdx || !verifiedUserIdx) {
    throw new Error(
      "Phase 10 migration verification failed: expected unique partial ownership indexes were not found"
    );
  }

  loggerInstance.info(
    {
      droppedLegacyOwnerIndex,
      shopIndexCount: shopIndexesAfter.length,
      userIndexCount: userIndexesAfter.length,
    },
    "Phase 10 Shop <-> Shopkeeper index migration verified successfully"
  );

  return {
    droppedLegacyOwnerIndex,
    shopOwnerIndexName: verifiedShopIdx.name,
    userLinkedShopIndexName: verifiedUserIdx.name,
    shopIndexCount: shopIndexesAfter.length,
    userIndexCount: userIndexesAfter.length,
  };
};

const isDirectExecution = () => {
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
  return currentFile === invokedFile;
};

if (isDirectExecution()) {
  (async () => {
    try {
      await connectDatabase();
      await migratePhase10ShopOwnershipIndexes();
      await disconnectDatabase();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "Phase 10 index migration failed");
      await disconnectDatabase();
      process.exit(1);
    }
  })();
}
