import ProductPriceHistory from "../models/ProductPriceHistory.js";

/**
 * Closes any currently open price window for (inventoryItem, shop) and appends
 * an immutable ProductPriceHistory record within the caller's MongoDB transaction.
 */
export const recordPriceHistoryTransition = async ({
  inventoryItemId,
  shopId = null,
  previousPricePerEggPaise = null,
  newPricePerEggPaise = null,
  changeReason,
  changedBy,
  effectiveFrom = new Date(),
  session = null,
}) => {
  if (previousPricePerEggPaise === newPricePerEggPaise) {
    return null;
  }

  await ProductPriceHistory.updateMany(
    {
      inventoryItem: inventoryItemId,
      shop: shopId,
      effectiveTo: null,
    },
    {
      $set: { effectiveTo: effectiveFrom },
    },
    session ? { session } : undefined
  );

  const [created] = await ProductPriceHistory.create(
    [
      {
        inventoryItem: inventoryItemId,
        shop: shopId,
        previousPricePerEggPaise: previousPricePerEggPaise ?? null,
        newPricePerEggPaise: newPricePerEggPaise ?? null,
        effectiveFrom,
        effectiveTo: null,
        changeReason,
        changedBy,
      },
    ],
    session ? { session } : undefined
  );

  return created;
};
