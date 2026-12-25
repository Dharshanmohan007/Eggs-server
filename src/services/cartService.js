import crypto from "crypto";
import {
  DEFAULT_SHOP_ORDER_CAP_BASE_EGGS,
  STOCK_AVAILABILITY_STATUSES,
} from "../constants/catalog.js";
import Cart from "../models/Cart.js";
import { SHOP_STATUSES } from "../models/Shop.js";
import AppError from "../utils/AppError.js";
import { calculateLineBillablePaise, sumPaise } from "../utils/currency.js";
import { convertToBaseEggs } from "../utils/inventoryConversions.js";
import { resolveShopCatalogItemsMap } from "./catalogService.js";

/**
 * Computes a deterministic SHA-256 checksum across priced order/cart lines.
 * Item order in the cart does not alter the checksum.
 */
export const computeOrderPriceChecksum = (pricedLines = []) => {
  const canonical = [...pricedLines]
    .map((line) => ({
      inventoryItemId: (
        line.inventoryItemId ||
        line.inventoryItem
      ).toString(),
      requestedUnit: line.requestedUnit,
      requestedQuantity: line.requestedQuantity,
      pricePerEggPaise: line.pricePerEggPaise,
      unitPricePaise: line.unitPricePaise,
      lineTotalPaise: line.lineTotalPaise,
      priceSource: line.priceSource,
    }))
    .sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId));

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex");
};

/**
 * Validates one requested item line against live inventory, catalog visibility,
 * category status, shop contract/visibility overrides, allowed packaging units,
 * min/max caps, and non-leaking orderable stock bounds.
 */
export const validateCatalogLineForShop = ({
  inventoryItemId,
  rawItem,
  override,
  catalogView,
  requestedUnit,
  requestedQuantity,
}) => {
  if (!rawItem) {
    throw AppError.notFound(
      "Referenced catalog product was not found",
      "PRODUCT_NOT_FOUND"
    );
  }

  if (!rawItem.isActive) {
    throw AppError.badRequest(
      `Product "${rawItem.itemName}" is inactive and cannot be ordered`,
      "PRODUCT_INACTIVE"
    );
  }

  if (rawItem.catalogVisible === false) {
    throw AppError.badRequest(
      `Product "${rawItem.itemName}" is not available in the catalog`,
      "PRODUCT_HIDDEN"
    );
  }

  if (
    rawItem.category &&
    typeof rawItem.category === "object" &&
    !rawItem.category.isActive
  ) {
    throw AppError.badRequest(
      `Product category for "${rawItem.itemName}" is currently inactive`,
      "CATEGORY_INACTIVE"
    );
  }

  if (override && override.isVisible === false) {
    throw AppError.badRequest(
      `Product "${rawItem.itemName}" is not enabled for your shop catalog`,
      "PRODUCT_UNAVAILABLE_FOR_SHOP"
    );
  }

  if (
    !catalogView ||
    !Number.isInteger(catalogView.pricing?.pricePerEggPaise) ||
    catalogView.pricing.pricePerEggPaise < 1
  ) {
    throw AppError.badRequest(
      `Product "${rawItem.itemName}" does not have an active price configured`,
      "UNPRICED_PRODUCT"
    );
  }

  const allowedUnits = catalogView.packaging.allowedOrderUnits || [];
  if (!allowedUnits.includes(requestedUnit)) {
    throw AppError.badRequest(
      `Packaging unit ${requestedUnit} is not supported for "${rawItem.itemName}"`,
      "UNSUPPORTED_ORDER_UNIT"
    );
  }

  if (!Number.isInteger(requestedQuantity) || requestedQuantity < 1) {
    throw AppError.badRequest(
      `Requested quantity for "${rawItem.itemName}" must be a positive whole number`,
      "INVALID_ORDER_QUANTITY"
    );
  }

  const { baseEggs, conversionFactor } = convertToBaseEggs(
    requestedQuantity,
    requestedUnit,
    rawItem.packagingConfig
  );

  if (baseEggs < catalogView.availability.minOrderBaseEggs) {
    throw AppError.badRequest(
      `Minimum order quantity for "${rawItem.itemName}" is ${catalogView.availability.minOrderQuantity} ${catalogView.availability.minOrderUnit} (${catalogView.availability.minOrderBaseEggs} eggs)`,
      "BELOW_MIN_ORDER_QUANTITY"
    );
  }

  const configuredCap =
    rawItem.maxOrderBaseEggs ?? DEFAULT_SHOP_ORDER_CAP_BASE_EGGS;
  if (baseEggs > configuredCap) {
    throw AppError.badRequest(
      `Requested quantity for "${rawItem.itemName}" exceeds the maximum order limit of ${configuredCap} eggs`,
      "EXCEEDS_MAX_ORDER_QUANTITY"
    );
  }

  if (
    catalogView.availability.status === STOCK_AVAILABILITY_STATUSES.OUT_OF_STOCK ||
    baseEggs > catalogView.availability.maxOrderBaseEggs
  ) {
    throw AppError.badRequest(
      `Requested quantity for "${rawItem.itemName}" exceeds currently orderable stock`,
      "INSUFFICIENT_STOCK"
    );
  }

  const pricePerEggPaise = catalogView.pricing.pricePerEggPaise;
  const unitPricePaise = calculateLineBillablePaise(
    conversionFactor,
    pricePerEggPaise
  );
  const lineTotalPaise = calculateLineBillablePaise(baseEggs, pricePerEggPaise);

  return {
    inventoryItemId: inventoryItemId.toString(),
    rawItem,
    override,
    catalogView,
    requestedUnit,
    requestedQuantity,
    conversionFactor,
    baseEggs,
    pricePerEggPaise,
    priceSource: catalogView.pricing.priceSource,
    unitPricePaise,
    lineTotalPaise,
  };
};

const evaluateCartLinesAgainstCatalog = async ({
  cartItems,
  linkedShop,
  session = null,
}) => {
  const shopIsActive = linkedShop.status === SHOP_STATUSES.ACTIVE;
  const ids = cartItems.map((line) => line.inventoryItem);
  const catalogMap = await resolveShopCatalogItemsMap({
    shopId: linkedShop._id,
    shopIsActive,
    inventoryItemIds: ids,
    session,
  });

  const evaluatedItems = [];
  let hasUnavailableItems = false;
  let hasPriceChanges = false;
  let totalBaseEggs = 0;

  for (const line of cartItems) {
    const idStr = line.inventoryItem.toString();
    const resolved = catalogMap.get(idStr) || {
      rawItem: null,
      override: null,
      catalogView: null,
    };

    try {
      const validated = validateCatalogLineForShop({
        inventoryItemId: idStr,
        rawItem: resolved.rawItem,
        override: resolved.override,
        catalogView: resolved.catalogView,
        requestedUnit: line.requestedUnit,
        requestedQuantity: line.requestedQuantity,
      });

      const priceChanged =
        line.lineUnitPricePaise !== validated.unitPricePaise ||
        line.unitPricePerEggPaise !== validated.pricePerEggPaise ||
        line.lineTotalPaise !== validated.lineTotalPaise ||
        line.priceSource !== validated.priceSource;

      if (priceChanged) {
        hasPriceChanges = true;
      }

      totalBaseEggs += validated.baseEggs;

      evaluatedItems.push({
        itemId: line._id.toString(),
        inventoryItemId: idStr,
        sku: validated.catalogView.sku,
        itemName: validated.catalogView.itemName,
        eggType: validated.catalogView.eggType,
        grade: validated.catalogView.grade,
        category: validated.catalogView.category,
        packaging: validated.catalogView.packaging,
        requestedUnit: validated.requestedUnit,
        requestedQuantity: validated.requestedQuantity,
        conversionFactor: validated.conversionFactor,
        baseEggs: validated.baseEggs,
        pricing: {
          currency: "INR",
          pricePerEggPaise: validated.pricePerEggPaise,
          priceSource: validated.priceSource,
          unitPricePaise: validated.unitPricePaise,
          lineTotalPaise: validated.lineTotalPaise,
        },
        availability: validated.catalogView.availability,
        isEligible: true,
        ineligibilityReason: null,
        ineligibilityCode: null,
        priceChangedSinceAdded: priceChanged,
        validated,
      });
    } catch (error) {
      hasUnavailableItems = true;
      totalBaseEggs += Number.isInteger(line.baseEggs) ? line.baseEggs : 0;

      evaluatedItems.push({
        itemId: line._id.toString(),
        inventoryItemId: idStr,
        sku: resolved.rawItem?.sku ?? null,
        itemName: resolved.rawItem?.itemName || "Unavailable Product",
        eggType: resolved.rawItem?.eggType || "",
        grade: resolved.rawItem?.grade ?? null,
        category: null,
        packaging: resolved.rawItem?.packagingConfig || null,
        requestedUnit: line.requestedUnit,
        requestedQuantity: line.requestedQuantity,
        conversionFactor: null,
        baseEggs: line.baseEggs,
        pricing: {
          currency: "INR",
          pricePerEggPaise: line.unitPricePerEggPaise,
          priceSource: line.priceSource,
          unitPricePaise: line.lineUnitPricePaise,
          lineTotalPaise: line.lineTotalPaise,
        },
        availability: resolved.catalogView?.availability || null,
        isEligible: false,
        ineligibilityReason: error.message,
        ineligibilityCode: error.code || "ITEM_UNAVAILABLE",
        priceChangedSinceAdded: false,
        validated: null,
      });
    }
  }

  const eligibleLines = evaluatedItems.filter((item) => item.isEligible);
  const subtotalPaise = sumPaise(
    eligibleLines.map((item) => item.pricing.lineTotalPaise)
  );
  const totalPaise = subtotalPaise;
  const priceChecksum =
    hasUnavailableItems || evaluatedItems.length === 0
      ? computeOrderPriceChecksum(
          eligibleLines.map((item) => ({
            inventoryItemId: item.inventoryItemId,
            requestedUnit: item.requestedUnit,
            requestedQuantity: item.requestedQuantity,
            pricePerEggPaise: item.pricing.pricePerEggPaise,
            unitPricePaise: item.pricing.unitPricePaise,
            lineTotalPaise: item.pricing.lineTotalPaise,
            priceSource: item.pricing.priceSource,
          }))
        )
      : computeOrderPriceChecksum(
          evaluatedItems.map((item) => ({
            inventoryItemId: item.inventoryItemId,
            requestedUnit: item.requestedUnit,
            requestedQuantity: item.requestedQuantity,
            pricePerEggPaise: item.pricing.pricePerEggPaise,
            unitPricePaise: item.pricing.unitPricePaise,
            lineTotalPaise: item.pricing.lineTotalPaise,
            priceSource: item.pricing.priceSource,
          }))
        );

  return {
    shopIsActive,
    evaluatedItems,
    hasUnavailableItems,
    hasPriceChanges,
    totalBaseEggs,
    subtotalPaise,
    totalPaise,
    priceChecksum,
    canCheckout:
      shopIsActive && evaluatedItems.length > 0 && !hasUnavailableItems,
  };
};

const serializeCartResponse = ({ cartDoc, evaluation, now = new Date() }) => ({
  id: cartDoc?._id?.toString?.() || null,
  shopId: cartDoc?.shop?.toString?.() || null,
  shopkeeperId: cartDoc?.shopkeeper?.toString?.() || null,
  items: evaluation.evaluatedItems.map(({ validated: _v, ...safeItem }) => safeItem),
  itemCount: evaluation.evaluatedItems.length,
  totalBaseEggs: evaluation.totalBaseEggs,
  currency: "INR",
  subtotalPaise: evaluation.subtotalPaise,
  totalPaise: evaluation.totalPaise,
  priceChecksum: evaluation.priceChecksum,
  hasPriceChanges: evaluation.hasPriceChanges,
  hasUnavailableItems: evaluation.hasUnavailableItems,
  canCheckout: evaluation.canCheckout,
  lastSyncedAt: cartDoc?.lastSyncedAt || now,
  updatedAt: cartDoc?.updatedAt || null,
});

const syncStoredCartFromEvaluation = async ({ cartDoc, evaluation, actingUserId }) => {
  const now = new Date();
  const nextStoredItems = evaluation.evaluatedItems.map((entry) => ({
    _id: entry.itemId,
    inventoryItem: entry.inventoryItemId,
    requestedUnit: entry.requestedUnit,
    requestedQuantity: entry.requestedQuantity,
    unitPricePerEggPaise: entry.pricing.pricePerEggPaise,
    lineUnitPricePaise: entry.pricing.unitPricePaise,
    lineTotalPaise: entry.pricing.lineTotalPaise,
    baseEggs: entry.baseEggs,
    priceSource: entry.pricing.priceSource,
  }));

  cartDoc.items = nextStoredItems;
  if (actingUserId) {
    cartDoc.shopkeeper = actingUserId;
  }
  cartDoc.subtotalPaise = evaluation.subtotalPaise;
  cartDoc.totalPaise = evaluation.totalPaise;
  cartDoc.priceChecksum = evaluation.priceChecksum;
  cartDoc.lastSyncedAt = now;
  await cartDoc.save();
  return cartDoc;
};

const findOrCreateShopCart = async ({ linkedShop, actingUser }) => {
  const existing = await Cart.findOne({ shop: linkedShop._id });
  if (existing) {
    return existing;
  }

  try {
    return await Cart.findOneAndUpdate(
      { shop: linkedShop._id },
      {
        $setOnInsert: {
          shop: linkedShop._id,
          shopkeeper: actingUser._id,
          items: [],
          currency: "INR",
          subtotalPaise: 0,
          totalPaise: 0,
          priceChecksum: computeOrderPriceChecksum([]),
          lastSyncedAt: new Date(),
        },
      },
      {
        upsert: true,
        returnDocument: "after",
      }
    );
  } catch (error) {
    if (error?.code === 11000) {
      const raced = await Cart.findOne({ shop: linkedShop._id });
      if (raced) return raced;
    }
    throw error;
  }
};

const locateCartItemIndex = (items, targetItemId) => {
  const target = targetItemId.toString();
  return items.findIndex(
    (line) =>
      line._id?.toString?.() === target ||
      line.inventoryItem?.toString?.() === target
  );
};

export const getShopkeeperCart = async ({ linkedShop }) => {
  const cartDoc = await Cart.findOne({ shop: linkedShop._id });
  if (!cartDoc) {
    return {
      id: null,
      shopId: linkedShop._id.toString(),
      shopkeeperId: linkedShop.ownerUser?.toString?.() || null,
      items: [],
      itemCount: 0,
      totalBaseEggs: 0,
      currency: "INR",
      subtotalPaise: 0,
      totalPaise: 0,
      priceChecksum: computeOrderPriceChecksum([]),
      hasPriceChanges: false,
      hasUnavailableItems: false,
      canCheckout: false,
      lastSyncedAt: null,
      updatedAt: null,
    };
  }

  const evaluation = await evaluateCartLinesAgainstCatalog({
    cartItems: cartDoc.items,
    linkedShop,
  });

  if (
    evaluation.hasPriceChanges ||
    cartDoc.subtotalPaise !== evaluation.subtotalPaise ||
    cartDoc.totalPaise !== evaluation.totalPaise ||
    cartDoc.priceChecksum !== evaluation.priceChecksum
  ) {
    await syncStoredCartFromEvaluation({
      cartDoc,
      evaluation,
      actingUserId: null,
    });
  }

  return serializeCartResponse({ cartDoc, evaluation });
};

export const addCartItem = async ({ linkedShop, actingUser, payload }) => {
  const cartDoc = await findOrCreateShopCart({ linkedShop, actingUser });
  const existingIdx = locateCartItemIndex(cartDoc.items, payload.inventoryItemId);

  let targetQuantity = payload.quantity;
  if (existingIdx !== -1) {
    const existingLine = cartDoc.items[existingIdx];
    if (existingLine.requestedUnit !== payload.unit) {
      throw AppError.conflict(
        `Product is already in your cart using unit ${existingLine.requestedUnit}. Update or remove the existing item before changing unit.`,
        "CART_ITEM_UNIT_CONFLICT"
      );
    }
    targetQuantity = existingLine.requestedQuantity + payload.quantity;
  }

  const catalogMap = await resolveShopCatalogItemsMap({
    shopId: linkedShop._id,
    shopIsActive: linkedShop.status === SHOP_STATUSES.ACTIVE,
    inventoryItemIds: [payload.inventoryItemId],
  });
  const resolved = catalogMap.get(payload.inventoryItemId.toString());

  const validatedLine = validateCatalogLineForShop({
    inventoryItemId: payload.inventoryItemId,
    rawItem: resolved?.rawItem || null,
    override: resolved?.override || null,
    catalogView: resolved?.catalogView || null,
    requestedUnit: payload.unit,
    requestedQuantity: targetQuantity,
  });

  const storedLineData = {
    inventoryItem: validatedLine.inventoryItemId,
    requestedUnit: validatedLine.requestedUnit,
    requestedQuantity: validatedLine.requestedQuantity,
    unitPricePerEggPaise: validatedLine.pricePerEggPaise,
    lineUnitPricePaise: validatedLine.unitPricePaise,
    lineTotalPaise: validatedLine.lineTotalPaise,
    baseEggs: validatedLine.baseEggs,
    priceSource: validatedLine.priceSource,
  };

  if (existingIdx !== -1) {
    cartDoc.items[existingIdx].set(storedLineData);
  } else {
    cartDoc.items.push(storedLineData);
  }

  const evaluation = await evaluateCartLinesAgainstCatalog({
    cartItems: cartDoc.items,
    linkedShop,
  });

  await syncStoredCartFromEvaluation({
    cartDoc,
    evaluation,
    actingUserId: actingUser._id,
  });

  return serializeCartResponse({ cartDoc, evaluation });
};

export const updateCartItem = async ({
  linkedShop,
  actingUser,
  itemId,
  payload,
}) => {
  const cartDoc = await Cart.findOne({ shop: linkedShop._id });
  if (!cartDoc) {
    throw AppError.notFound("Cart not found for your shop", "CART_NOT_FOUND");
  }

  const idx = locateCartItemIndex(cartDoc.items, itemId);
  if (idx === -1) {
    throw AppError.notFound(
      "Referenced cart item was not found",
      "CART_ITEM_NOT_FOUND"
    );
  }

  const targetLine = cartDoc.items[idx];
  const nextUnit = payload.unit ?? targetLine.requestedUnit;
  const nextQuantity = payload.quantity ?? targetLine.requestedQuantity;
  const inventoryItemId = targetLine.inventoryItem.toString();

  const catalogMap = await resolveShopCatalogItemsMap({
    shopId: linkedShop._id,
    shopIsActive: linkedShop.status === SHOP_STATUSES.ACTIVE,
    inventoryItemIds: [inventoryItemId],
  });
  const resolved = catalogMap.get(inventoryItemId);

  const validatedLine = validateCatalogLineForShop({
    inventoryItemId,
    rawItem: resolved?.rawItem || null,
    override: resolved?.override || null,
    catalogView: resolved?.catalogView || null,
    requestedUnit: nextUnit,
    requestedQuantity: nextQuantity,
  });

  targetLine.set({
    inventoryItem: inventoryItemId,
    requestedUnit: validatedLine.requestedUnit,
    requestedQuantity: validatedLine.requestedQuantity,
    unitPricePerEggPaise: validatedLine.pricePerEggPaise,
    lineUnitPricePaise: validatedLine.unitPricePaise,
    lineTotalPaise: validatedLine.lineTotalPaise,
    baseEggs: validatedLine.baseEggs,
    priceSource: validatedLine.priceSource,
  });

  const evaluation = await evaluateCartLinesAgainstCatalog({
    cartItems: cartDoc.items,
    linkedShop,
  });

  await syncStoredCartFromEvaluation({
    cartDoc,
    evaluation,
    actingUserId: actingUser._id,
  });

  return serializeCartResponse({ cartDoc, evaluation });
};

export const removeCartItem = async ({ linkedShop, actingUser, itemId }) => {
  const cartDoc = await Cart.findOne({ shop: linkedShop._id });
  if (!cartDoc) {
    throw AppError.notFound("Cart not found for your shop", "CART_NOT_FOUND");
  }

  const idx = locateCartItemIndex(cartDoc.items, itemId);
  if (idx === -1) {
    throw AppError.notFound(
      "Referenced cart item was not found",
      "CART_ITEM_NOT_FOUND"
    );
  }

  cartDoc.items.splice(idx, 1);

  const evaluation = await evaluateCartLinesAgainstCatalog({
    cartItems: cartDoc.items,
    linkedShop,
  });

  await syncStoredCartFromEvaluation({
    cartDoc,
    evaluation,
    actingUserId: actingUser._id,
  });

  return serializeCartResponse({ cartDoc, evaluation });
};

export const clearShopkeeperCart = async ({ linkedShop, actingUser }) => {
  const cartDoc = await Cart.findOne({ shop: linkedShop._id });
  const now = new Date();

  if (!cartDoc) {
    return {
      id: null,
      shopId: linkedShop._id.toString(),
      shopkeeperId: actingUser._id.toString(),
      items: [],
      itemCount: 0,
      totalBaseEggs: 0,
      currency: "INR",
      subtotalPaise: 0,
      totalPaise: 0,
      priceChecksum: computeOrderPriceChecksum([]),
      hasPriceChanges: false,
      hasUnavailableItems: false,
      canCheckout: false,
      lastSyncedAt: now,
      updatedAt: null,
    };
  }

  cartDoc.items = [];
  cartDoc.subtotalPaise = 0;
  cartDoc.totalPaise = 0;
  cartDoc.priceChecksum = computeOrderPriceChecksum([]);
  cartDoc.lastSyncedAt = now;
  cartDoc.shopkeeper = actingUser._id;
  await cartDoc.save();

  const evaluation = await evaluateCartLinesAgainstCatalog({
    cartItems: [],
    linkedShop,
  });

  return serializeCartResponse({ cartDoc, evaluation, now });
};
