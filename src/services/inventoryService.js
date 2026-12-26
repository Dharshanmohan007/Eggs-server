import mongoose from "mongoose";
import { NOTIFICATION_TYPES } from "../constants/auth.js";
import {
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNITS,
  REASON_CATEGORIES,
} from "../constants/inventory.js";
import InventoryItem from "../models/InventoryItem.js";
import InventoryMovement from "../models/InventoryMovement.js";
import ProductCategory from "../models/ProductCategory.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import {
  buildPackEquivalents,
  convertToBaseEggs,
  getConversionFactor,
} from "../utils/inventoryConversions.js";
import { recordAuditLog } from "./auditService.js";
import { notifyActiveAdmins } from "./notificationService.js";
import { recordPriceHistoryTransition } from "./priceHistoryHelper.js";

const ORDER_RELEASE_MOVEMENT_TYPES = Object.freeze([
  INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE,
  INVENTORY_MOVEMENT_TYPES.ORDER_REJECTION_RELEASE,
  INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
]);

export const serializeInventoryItem = (item) => {
  const plain = typeof item.toObject === "function" ? item.toObject() : item;
  const isLowStock = plain.availableBaseEggs <= plain.minimumStockBaseEggs;

  return {
    id: plain._id.toString(),
    itemName: plain.itemName,
    eggType: plain.eggType,
    grade: plain.grade,
    baseUnit: plain.baseUnit,
    packagingConfig: plain.packagingConfig,
    totalBaseEggs: plain.totalBaseEggs,
    reservedBaseEggs: plain.reservedBaseEggs,
    availableBaseEggs: plain.availableBaseEggs,
    minimumStockBaseEggs: plain.minimumStockBaseEggs,
    minimumStockConfig: plain.minimumStockConfig,
    pricePerEggPaise: plain.pricePerEggPaise ?? null,
    priceUpdatedAt: plain.priceUpdatedAt ?? null,
    category: plain.category?._id
      ? {
          id: plain.category._id.toString(),
          name: plain.category.name,
          eggTypeKey: plain.category.eggTypeKey,
          isActive: Boolean(plain.category.isActive),
        }
      : plain.category?.toString?.() || null,
    sku: plain.sku ?? null,
    catalogDescription: plain.catalogDescription ?? "",
    catalogVisible:
      plain.catalogVisible === undefined ? true : Boolean(plain.catalogVisible),
    allowedOrderUnits:
      Array.isArray(plain.allowedOrderUnits) && plain.allowedOrderUnits.length
        ? plain.allowedOrderUnits
        : Object.values(INVENTORY_UNITS),
    minOrderQuantity: plain.minOrderQuantity ?? 1,
    minOrderUnit: plain.minOrderUnit ?? INVENTORY_UNITS.INDIVIDUAL_EGGS,
    maxOrderBaseEggs: plain.maxOrderBaseEggs ?? null,
    displayOrder: plain.displayOrder ?? 0,
    isLowStock,
    equivalents: {
      total: buildPackEquivalents(plain.totalBaseEggs, plain.packagingConfig),
      available: buildPackEquivalents(
        plain.availableBaseEggs,
        plain.packagingConfig
      ),
      reserved: buildPackEquivalents(
        plain.reservedBaseEggs,
        plain.packagingConfig
      ),
    },
    isActive: Boolean(plain.isActive),
    notes: plain.notes,
    lastMovementAt: plain.lastMovementAt,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

export const serializeMovement = (movement) => ({
  id: movement._id.toString(),
  inventoryItem: movement.inventoryItem?.toString?.() || movement.inventoryItem,
  movementType: movement.movementType,
  adjustmentDirection: movement.adjustmentDirection,
  enteredQuantity: movement.enteredQuantity,
  enteredUnit: movement.enteredUnit,
  conversionFactorUsed: movement.conversionFactorUsed,
  packagingSnapshot: movement.packagingSnapshot,
  baseQuantityDelta: movement.baseQuantityDelta,
  affectedBaseEggs:
    movement.affectedBaseEggs ?? Math.abs(movement.baseQuantityDelta),
  previousBaseQuantity: movement.previousBaseQuantity,
  newBaseQuantity: movement.newBaseQuantity,
  reasonCategory: movement.reasonCategory,
  reason: movement.reason,
  referenceType: movement.referenceType,
  referenceId: movement.referenceId?.toString?.() || null,
  deliveryReference: movement.deliveryReference || null,
  orderReference: movement.orderReference || null,
  itemSnapshot: movement.itemSnapshot || null,
  operationKey: movement.operationKey || null,
  performedBy: movement.performedBy?._id
    ? {
        id: movement.performedBy._id.toString(),
        fullName: movement.performedBy.fullName,
        email: movement.performedBy.email,
      }
    : movement.performedBy?.toString?.() || null,
  createdAt: movement.createdAt,
});

export const runTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};

const maybeNotifyLowStock = async ({
  item,
  previousAvailable,
  session,
}) => {
  if (
    item.availableBaseEggs <= item.minimumStockBaseEggs &&
    (previousAvailable > item.minimumStockBaseEggs ||
      item.availableBaseEggs < previousAvailable)
  ) {
    await notifyActiveAdmins({
      title: `Low Stock Alert: ${item.itemName}`,
      message: `${item.itemName} available stock is ${item.availableBaseEggs} eggs (threshold: ${item.minimumStockBaseEggs} eggs).`,
      type: NOTIFICATION_TYPES.LOW_STOCK,
      relatedEntityType: "InventoryItem",
      relatedEntityId: item._id,
      session,
      throwOnError: true,
    });
  }
};

export const listInventoryItems = async ({
  eggType,
  isActive,
  lowStockOnly,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (eggType) filter.eggType = new RegExp(`^${escapeRegex(eggType)}$`, "i");
  if (isActive === "true") filter.isActive = true;
  if (isActive === "false") filter.isActive = false;
  if (lowStockOnly === "true") {
    filter.$expr = { $lte: ["$availableBaseEggs", "$minimumStockBaseEggs"] };
  }
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ itemName: pattern }, { eggType: pattern }, { grade: pattern }];
  }

  const skip = (page - 1) * limit;

  const [items, total] = await Promise.all([
    InventoryItem.find(filter).sort({ itemName: 1 }).skip(skip).limit(limit),
    InventoryItem.countDocuments(filter),
  ]);

  return {
    items: items.map(serializeInventoryItem),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const createInventoryProduct = async ({
  payload,
  actingUser,
  ipAddress = null,
}) => {
  const normalizedName = payload.itemName.trim().toLowerCase();
  const duplicate = await InventoryItem.findOne({ normalizedName })
    .select("_id")
    .lean();

  if (duplicate) {
    throw AppError.conflict(
      "An inventory product with this name already exists",
      "DUPLICATE_INVENTORY_ITEM",
      [{ field: "itemName", message: "Product name must be unique" }]
    );
  }

  const { baseEggs: minimumStockBaseEggs } = convertToBaseEggs(
    payload.minimumStockInputQuantity,
    payload.minimumStockInputUnit,
    payload.packagingConfig
  );

  const hasOpeningStock =
    payload.openingStock && payload.openingStock.quantity > 0;

  const openingConversion = hasOpeningStock
    ? convertToBaseEggs(
        payload.openingStock.quantity,
        payload.openingStock.unit,
        payload.packagingConfig
      )
    : { baseEggs: 0, conversionFactor: 1 };

  return runTransaction(async (session) => {
    const [createdItem] = await InventoryItem.create(
      [
        {
          itemName: payload.itemName,
          normalizedName,
          eggType: payload.eggType,
          grade: payload.grade ?? null,
          baseUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
          packagingConfig: payload.packagingConfig,
          totalBaseEggs: openingConversion.baseEggs,
          reservedBaseEggs: 0,
          availableBaseEggs: openingConversion.baseEggs,
          minimumStockBaseEggs,
          minimumStockConfig: {
            inputQuantity: payload.minimumStockInputQuantity,
            inputUnit: payload.minimumStockInputUnit,
          },
          pricePerEggPaise: payload.pricePerEggPaise ?? null,
          priceUpdatedAt:
            payload.pricePerEggPaise !== undefined &&
            payload.pricePerEggPaise !== null
              ? new Date()
              : null,
          priceUpdatedBy:
            payload.pricePerEggPaise !== undefined &&
            payload.pricePerEggPaise !== null
              ? actingUser._id
              : null,
          isActive: true,
          notes: payload.notes ?? null,
          lastMovementAt: hasOpeningStock ? new Date() : null,
          createdBy: actingUser._id,
          lastUpdatedBy: actingUser._id,
        },
      ],
      { session }
    );

    if (hasOpeningStock) {
      await InventoryMovement.create(
        [
          {
            inventoryItem: createdItem._id,
            movementType: INVENTORY_MOVEMENT_TYPES.OPENING_STOCK,
            adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
            enteredQuantity: payload.openingStock.quantity,
            enteredUnit: payload.openingStock.unit,
            conversionFactorUsed: openingConversion.conversionFactor,
            packagingSnapshot: { ...payload.packagingConfig },
            baseQuantityDelta: openingConversion.baseEggs,
            previousBaseQuantity: 0,
            newBaseQuantity: openingConversion.baseEggs,
            reasonCategory: REASON_CATEGORIES.OPENING_BALANCE,
            reason: payload.openingStock.reason || "Initial opening stock",
            referenceType: "OPENING_STOCK",
            referenceId: createdItem._id,
            idempotencyKey: payload.idempotencyKey || null,
            performedBy: actingUser._id,
          },
        ],
        { session }
      );
    }

    if (
      createdItem.pricePerEggPaise !== null &&
      createdItem.pricePerEggPaise !== undefined
    ) {
      await recordPriceHistoryTransition({
        inventoryItemId: createdItem._id,
        shopId: null,
        previousPricePerEggPaise: null,
        newPricePerEggPaise: createdItem.pricePerEggPaise,
        changeReason: "Initial catalog price on product creation",
        changedBy: actingUser._id,
        effectiveFrom: createdItem.priceUpdatedAt || new Date(),
        session,
      });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "INVENTORY_PRODUCT_CREATED",
      module: "INVENTORY",
      entityType: "InventoryItem",
      entityId: createdItem._id,
      description: `Created product "${createdItem.itemName}" with opening stock ${openingConversion.baseEggs} eggs`,
      metadata: {
        packagingConfig: payload.packagingConfig,
        openingBaseEggs: openingConversion.baseEggs,
        minimumStockBaseEggs,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    if (
      hasOpeningStock &&
      createdItem.availableBaseEggs <= createdItem.minimumStockBaseEggs
    ) {
      await maybeNotifyLowStock({
        item: createdItem,
        previousAvailable: Number.MAX_SAFE_INTEGER,
        session,
      });
    }

    return serializeInventoryItem(createdItem);
  });
};

export const getInventoryItemById = async ({ itemId }) => {
  const item = await InventoryItem.findById(itemId);
  if (!item) {
    throw AppError.notFound(
      "Inventory product not found",
      "INVENTORY_ITEM_NOT_FOUND"
    );
  }

  return serializeInventoryItem(item);
};

export const updateInventoryMetadata = async ({
  itemId,
  payload,
  actingUser,
  ipAddress = null,
}) => {
  try {
    return await runTransaction(async (session) => {
      const item = await InventoryItem.findById(itemId).session(session);
      if (!item) {
        throw AppError.notFound(
          "Inventory product not found",
          "INVENTORY_ITEM_NOT_FOUND"
        );
      }

      if (payload.itemName) {
        const nextNormalized = payload.itemName.trim().toLowerCase();
        const duplicate = await InventoryItem.findOne({
          normalizedName: nextNormalized,
          _id: { $ne: item._id },
        })
          .session(session)
          .select("_id")
          .lean();

        if (duplicate) {
          throw AppError.conflict(
            "Another inventory product already uses this name",
            "DUPLICATE_INVENTORY_ITEM",
            [{ field: "itemName", message: "Product name must be unique" }]
          );
        }
        item.itemName = payload.itemName;
        item.normalizedName = nextNormalized;
      }

      if (payload.category !== undefined) {
        if (payload.category !== null) {
          const categoryExists = await ProductCategory.exists({
            _id: payload.category,
          }).session(session);
          if (!categoryExists) {
            throw AppError.notFound(
              "Referenced product category was not found",
              "CATEGORY_NOT_FOUND"
            );
          }
        }
        item.category = payload.category;
      }

      if (payload.sku !== undefined) {
        if (payload.sku !== null) {
          const duplicateSku = await InventoryItem.findOne({
            sku: payload.sku,
            _id: { $ne: item._id },
          })
            .session(session)
            .select("_id")
            .lean();
          if (duplicateSku) {
            throw AppError.conflict(
              "Another inventory product already uses this SKU",
              "DUPLICATE_SKU",
              [{ field: "sku", message: "SKU must be unique" }]
            );
          }
        }
        item.sku = payload.sku;
      }

      if (payload.eggType !== undefined) item.eggType = payload.eggType;
      if (payload.grade !== undefined) item.grade = payload.grade;
      if (payload.isActive !== undefined) item.isActive = payload.isActive;
      if (payload.notes !== undefined) item.notes = payload.notes;
      if (payload.catalogDescription !== undefined) {
        item.catalogDescription = payload.catalogDescription;
      }
      if (payload.catalogVisible !== undefined) {
        item.catalogVisible = payload.catalogVisible;
      }
      if (payload.allowedOrderUnits !== undefined) {
        item.allowedOrderUnits = payload.allowedOrderUnits;
      }
      if (payload.minOrderQuantity !== undefined) {
        item.minOrderQuantity = payload.minOrderQuantity;
      }
      if (payload.minOrderUnit !== undefined) {
        item.minOrderUnit = payload.minOrderUnit;
      }
      if (payload.maxOrderBaseEggs !== undefined) {
        item.maxOrderBaseEggs = payload.maxOrderBaseEggs;
      }
      if (payload.displayOrder !== undefined) {
        item.displayOrder = payload.displayOrder;
      }

      const nextPackaging = payload.packagingConfig || item.packagingConfig;
      if (payload.packagingConfig) {
        // Only applies to future transactions; existing total/available/reserved eggs and movement snapshots stay intact.
        item.packagingConfig = payload.packagingConfig;
      }

      if (!item.allowedOrderUnits.includes(item.minOrderUnit)) {
        throw AppError.badRequest(
          "Minimum order unit must be included in allowedOrderUnits",
          "INVALID_ORDER_UNIT_CONFIG"
        );
      }

      const { baseEggs: minOrderBaseEggs } = convertToBaseEggs(
        item.minOrderQuantity,
        item.minOrderUnit,
        nextPackaging
      );
      if (
        item.maxOrderBaseEggs !== null &&
        item.maxOrderBaseEggs < minOrderBaseEggs
      ) {
        throw AppError.badRequest(
          "Maximum order base eggs cannot be less than minimum order quantity in base eggs",
          "INVALID_ORDER_QUANTITY_BOUNDS"
        );
      }

      if (
        payload.minimumStockInputQuantity !== undefined &&
        payload.minimumStockInputUnit !== undefined
      ) {
        const { baseEggs } = convertToBaseEggs(
          payload.minimumStockInputQuantity,
          payload.minimumStockInputUnit,
          nextPackaging
        );
        item.minimumStockBaseEggs = baseEggs;
        item.minimumStockConfig = {
          inputQuantity: payload.minimumStockInputQuantity,
          inputUnit: payload.minimumStockInputUnit,
        };
      }

      const now = new Date();
      const previousPrice = item.pricePerEggPaise ?? null;
      const priceChanged =
        payload.pricePerEggPaise !== undefined &&
        payload.pricePerEggPaise !== previousPrice;

      if (priceChanged) {
        item.pricePerEggPaise = payload.pricePerEggPaise;
        item.priceUpdatedAt = now;
        item.priceUpdatedBy = actingUser._id;
      }

      item.lastUpdatedBy = actingUser._id;
      await item.save({ session });

      if (priceChanged) {
        const reason =
          (payload.priceChangeReason || "").trim() ||
          "Catalog price updated via inventory configuration";
        await recordPriceHistoryTransition({
          inventoryItemId: item._id,
          shopId: null,
          previousPricePerEggPaise: previousPrice,
          newPricePerEggPaise: item.pricePerEggPaise,
          changeReason: reason,
          changedBy: actingUser._id,
          effectiveFrom: now,
          session,
        });
      }

      await recordAuditLog({
        userId: actingUser._id,
        action: "INVENTORY_METADATA_UPDATED",
        module: "INVENTORY",
        entityType: "InventoryItem",
        entityId: item._id,
        description: `Updated configuration for "${item.itemName}"`,
        metadata: { updatedFields: Object.keys(payload) },
        ipAddress,
        session,
        throwOnError: true,
      });

      if (priceChanged) {
        await recordAuditLog({
          userId: actingUser._id,
          action: "INVENTORY_PRICE_UPDATED",
          module: "INVENTORY",
          entityType: "InventoryItem",
          entityId: item._id,
          description: `Updated catalog price per egg for "${item.itemName}" from ${previousPrice ?? "UNSET"} to ${item.pricePerEggPaise ?? "UNSET"} paise`,
          metadata: {
            previousPricePerEggPaise: previousPrice,
            newPricePerEggPaise: item.pricePerEggPaise,
          },
          ipAddress,
          session,
          throwOnError: true,
        });
      }

      return serializeInventoryItem(item);
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.sku) {
      throw AppError.conflict(
        "Another inventory product already uses this SKU",
        "DUPLICATE_SKU",
        [{ field: "sku", message: "SKU must be unique" }]
      );
    }
    throw error;
  }
};

export const applyStockMutation = async ({
  itemId,
  movementType,
  direction,
  quantity,
  unit,
  reasonCategory,
  reason,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    if (idempotencyKey) {
      const existingMovement = await InventoryMovement.findOne({
        inventoryItem: itemId,
        idempotencyKey,
      })
        .session(session)
        .lean();

      if (existingMovement) {
        throw AppError.conflict(
          "Duplicate stock operation request detected",
          "DUPLICATE_REQUEST"
        );
      }
    }

    const item = await InventoryItem.findById(itemId).session(session);
    if (!item) {
      throw AppError.notFound(
        "Inventory product not found",
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    if (!item.isActive) {
      throw AppError.badRequest(
        "Cannot modify stock on an inactive product",
        "INACTIVE_INVENTORY_ITEM"
      );
    }

    const { baseEggs, conversionFactor } = convertToBaseEggs(
      quantity,
      unit,
      item.packagingConfig
    );

    if (baseEggs <= 0) {
      throw AppError.badRequest(
        "Stock operation quantity must be greater than zero",
        "INVALID_QUANTITY"
      );
    }

    const isDecrease = direction === ADJUSTMENT_DIRECTIONS.DECREASE;
    const baseDelta = isDecrease ? -baseEggs : baseEggs;
    const previousTotal = item.totalBaseEggs;
    const previousAvailable = item.availableBaseEggs;

    if (isDecrease && item.availableBaseEggs < baseEggs) {
      throw AppError.badRequest(
        `Insufficient available stock (${item.availableBaseEggs} eggs available, attempted to deduct ${baseEggs} eggs). Negative stock is not permitted.`,
        "NEGATIVE_STOCK_NOT_ALLOWED"
      );
    }

    const updateFilter = {
      _id: item._id,
      isActive: true,
      __v: item.__v,
      ...(isDecrease ? { availableBaseEggs: { $gte: baseEggs } } : {}),
    };

    const updatedItem = await InventoryItem.findOneAndUpdate(
      updateFilter,
      {
        $inc: {
          totalBaseEggs: baseDelta,
          availableBaseEggs: baseDelta,
          __v: 1,
        },
        $set: {
          lastUpdatedBy: actingUser._id,
          lastMovementAt: new Date(),
        },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedItem) {
      throw AppError.conflict(
        "Stock changed concurrently or became insufficient. Please retry.",
        "CONCURRENT_STOCK_MODIFICATION"
      );
    }

    const [movement] = await InventoryMovement.create(
      [
        {
          inventoryItem: updatedItem._id,
          movementType,
          adjustmentDirection: direction,
          enteredQuantity: quantity,
          enteredUnit: unit,
          conversionFactorUsed: conversionFactor,
          packagingSnapshot: {
            eggsPerTray: item.packagingConfig.eggsPerTray,
            traysPerBox: item.packagingConfig.traysPerBox,
            traysPerRack: item.packagingConfig.traysPerRack,
          },
          baseQuantityDelta: baseDelta,
          previousBaseQuantity: previousTotal,
          newBaseQuantity: updatedItem.totalBaseEggs,
          reasonCategory,
          reason,
          referenceType: movementType,
          referenceId: updatedItem._id,
          idempotencyKey: idempotencyKey || null,
          performedBy: actingUser._id,
        },
      ],
      { session }
    );

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedItem, movement });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action:
        movementType === INVENTORY_MOVEMENT_TYPES.STOCK_IN
          ? "INVENTORY_STOCK_IN"
          : "INVENTORY_STOCK_ADJUSTED",
      module: "INVENTORY",
      entityType: "InventoryItem",
      entityId: updatedItem._id,
      description: `${movementType} (${direction}) on "${updatedItem.itemName}": ${quantity} ${unit} (${baseDelta > 0 ? "+" : ""}${baseDelta} eggs)`,
      metadata: {
        movementId: movement._id,
        enteredQuantity: quantity,
        enteredUnit: unit,
        conversionFactorUsed: conversionFactor,
        baseQuantityDelta: baseDelta,
        previousBaseQuantity: previousTotal,
        newBaseQuantity: updatedItem.totalBaseEggs,
        reasonCategory,
        reason,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    await maybeNotifyLowStock({
      item: updatedItem,
      previousAvailable,
      session,
    });

    return {
      item: serializeInventoryItem(updatedItem),
      movement: serializeMovement(movement),
    };
  });
};

export const listInventoryMovements = async ({
  itemId,
  movementType,
  page = 1,
  limit = 20,
}) => {
  const exists = await InventoryItem.exists({ _id: itemId });
  if (!exists) {
    throw AppError.notFound(
      "Inventory product not found",
      "INVENTORY_ITEM_NOT_FOUND"
    );
  }

  const filter = { inventoryItem: itemId };
  if (movementType) filter.movementType = movementType;

  const skip = (page - 1) * limit;

  const [movements, total] = await Promise.all([
    InventoryMovement.find(filter)
      .populate("performedBy", "fullName email")
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    InventoryMovement.countDocuments(filter),
  ]);

  return {
    movements: movements.map(serializeMovement),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

const reserveSingleItemLine = async ({
  inventoryItemId,
  requestedQuantity,
  requestedUnit,
  presetNeededEggs = null,
  presetConversionFactor = null,
  presetPackagingSnapshot = null,
  presetSnapshotMeta = null,
  overridePricePerEggPaise = null,
  priceOverrideReason = null,
  deliveryId,
  deliveryReference,
  assignmentCycle,
  actingUserId,
  session,
}) => {
  const item = await InventoryItem.findById(inventoryItemId).session(session);
  if (!item) {
    throw AppError.notFound(
      "Referenced inventory product was not found",
      "INVENTORY_ITEM_NOT_FOUND"
    );
  }

  if (!item.isActive) {
    throw AppError.badRequest(
      `Cannot reserve inactive inventory product "${item.itemName}"`,
      "INACTIVE_INVENTORY_ITEM"
    );
  }

  const conversion =
    presetNeededEggs !== null
      ? {
          baseEggs: presetNeededEggs,
          conversionFactor: presetConversionFactor,
        }
      : convertToBaseEggs(
          requestedQuantity,
          requestedUnit,
          item.packagingConfig
        );

  const neededEggs = conversion.baseEggs;
  const conversionFactorUsed = conversion.conversionFactor;

  if (!Number.isInteger(neededEggs) || neededEggs <= 0) {
    throw AppError.badRequest(
      `Invalid reservation quantity for "${item.itemName}"`,
      "INVALID_QUANTITY"
    );
  }

  const previousAvailable = item.availableBaseEggs;
  if (previousAvailable < neededEggs) {
    throw AppError.badRequest(
      `Insufficient available stock for "${item.itemName}": ${previousAvailable} eggs available, ${neededEggs} eggs required`,
      "INSUFFICIENT_STOCK"
    );
  }

  const updatedItem = await InventoryItem.findOneAndUpdate(
    {
      _id: item._id,
      isActive: true,
      __v: item.__v,
      availableBaseEggs: { $gte: neededEggs },
    },
    {
      $inc: {
        availableBaseEggs: -neededEggs,
        reservedBaseEggs: neededEggs,
        __v: 1,
      },
      $set: {
        lastUpdatedBy: actingUserId,
        lastMovementAt: new Date(),
      },
    },
    { session, returnDocument: "after" }
  );

  if (!updatedItem) {
    throw AppError.conflict(
      `Stock for "${item.itemName}" changed concurrently or became insufficient. Please retry.`,
      "CONCURRENT_STOCK_MODIFICATION"
    );
  }

  const operationKey = `${deliveryId.toString()}:cycle-${assignmentCycle}:${INVENTORY_MOVEMENT_TYPES.STOCK_RESERVED}:${item._id.toString()}`;
  const existingMovement = await InventoryMovement.findOne({ operationKey })
    .session(session)
    .select("_id")
    .lean();

  if (existingMovement) {
    throw AppError.conflict(
      `Duplicate reservation movement prevented for "${item.itemName}"`,
      "DUPLICATE_INVENTORY_MOVEMENT"
    );
  }

  const packagingSnapshot = presetPackagingSnapshot || {
    eggsPerTray: item.packagingConfig.eggsPerTray,
    traysPerBox: item.packagingConfig.traysPerBox,
    traysPerRack: item.packagingConfig.traysPerRack,
  };

  await InventoryMovement.create(
    [
      {
        inventoryItem: updatedItem._id,
        movementType: INVENTORY_MOVEMENT_TYPES.STOCK_RESERVED,
        adjustmentDirection: ADJUSTMENT_DIRECTIONS.DECREASE,
        enteredQuantity: requestedQuantity,
        enteredUnit: requestedUnit,
        conversionFactorUsed,
        packagingSnapshot,
        baseQuantityDelta: -neededEggs,
        previousBaseQuantity: previousAvailable,
        newBaseQuantity: updatedItem.availableBaseEggs,
        reasonCategory: REASON_CATEGORIES.OTHER,
        reason: `Reserved for delivery ${deliveryReference} (cycle ${assignmentCycle})`,
        referenceType: "DELIVERY",
        referenceId: deliveryId,
        deliveryReference,
        itemSnapshot: {
          itemName: presetSnapshotMeta?.itemNameSnapshot ?? item.itemName,
          eggType: presetSnapshotMeta?.eggTypeSnapshot ?? item.eggType,
          grade: presetSnapshotMeta?.gradeSnapshot ?? item.grade ?? "",
        },
        operationKey,
        performedBy: actingUserId,
      },
    ],
    { session }
  );

  await maybeNotifyLowStock({
    item: updatedItem,
    previousAvailable,
    session,
  });

  const now = new Date();
  let priceSnapshot;

  if (
    overridePricePerEggPaise !== null &&
    overridePricePerEggPaise !== undefined
  ) {
    const cleanedOverrideReason = (priceOverrideReason || "").trim();
    if (
      !Number.isInteger(overridePricePerEggPaise) ||
      overridePricePerEggPaise < 1
    ) {
      throw AppError.badRequest(
        `Override price per egg (paise) must be a positive whole integer for "${item.itemName}"`,
        "INVALID_PRICE_OVERRIDE"
      );
    }
    if (cleanedOverrideReason.length < 3) {
      throw AppError.badRequest(
        `A price override reason (minimum 3 characters) is required for "${item.itemName}"`,
        "PRICE_OVERRIDE_REASON_REQUIRED"
      );
    }
    priceSnapshot = {
      pricePerEggPaise: overridePricePerEggPaise,
      priceSource: "ADMIN_OVERRIDE",
      priceOverrideReason: cleanedOverrideReason,
      priceOverriddenBy: actingUserId,
      priceOverriddenAt: now,
    };
  } else if (presetSnapshotMeta && presetSnapshotMeta.priceSource) {
    priceSnapshot = {
      pricePerEggPaise: presetSnapshotMeta.pricePerEggPaise ?? null,
      priceSource: presetSnapshotMeta.priceSource,
      priceOverrideReason: presetSnapshotMeta.priceOverrideReason ?? null,
      priceOverriddenBy: presetSnapshotMeta.priceOverriddenBy ?? null,
      priceOverriddenAt: presetSnapshotMeta.priceOverriddenAt ?? null,
    };
  } else if (
    item.pricePerEggPaise !== null &&
    Number.isInteger(item.pricePerEggPaise) &&
    item.pricePerEggPaise >= 1
  ) {
    priceSnapshot = {
      pricePerEggPaise: item.pricePerEggPaise,
      priceSource: "CATALOG",
      priceOverrideReason: null,
      priceOverriddenBy: null,
      priceOverriddenAt: null,
    };
  } else {
    priceSnapshot = {
      pricePerEggPaise: null,
      priceSource: "UNPRICED",
      priceOverrideReason: null,
      priceOverriddenBy: null,
      priceOverriddenAt: null,
    };
  }

  return {
    inventoryItem: item._id,
    itemNameSnapshot: presetSnapshotMeta?.itemNameSnapshot ?? item.itemName,
    eggTypeSnapshot: presetSnapshotMeta?.eggTypeSnapshot ?? item.eggType,
    gradeSnapshot: presetSnapshotMeta?.gradeSnapshot ?? item.grade ?? "",
    requestedQuantity,
    requestedUnit,
    conversionFactorUsed,
    packagingSnapshot,
    neededEggs,
    ...priceSnapshot,
  };
};

export const reserveStockForNewDelivery = async ({
  requestedItems,
  deliveryId,
  deliveryReference,
  assignmentCycle = 1,
  actingUserId,
  session,
}) => {
  const seenIds = new Set();
  const reservedItems = [];

  for (const line of requestedItems) {
    const idKey = line.inventoryItemId.toString();
    if (seenIds.has(idKey)) {
      throw AppError.badRequest(
        "Duplicate inventory product lines are not allowed in a delivery",
        "DUPLICATE_DELIVERY_ITEMS"
      );
    }
    seenIds.add(idKey);

    const snapshotLine = await reserveSingleItemLine({
      inventoryItemId: line.inventoryItemId,
      requestedQuantity: line.requestedQuantity,
      requestedUnit: line.requestedUnit,
      overridePricePerEggPaise: line.overridePricePerEggPaise ?? null,
      priceOverrideReason: line.priceOverrideReason ?? null,
      deliveryId,
      deliveryReference,
      assignmentCycle,
      actingUserId,
      session,
    });
    reservedItems.push(snapshotLine);
  }

  return reservedItems;
};

export const reReserveStockForDelivery = async ({
  deliveryItems,
  deliveryId,
  deliveryReference,
  assignmentCycle,
  actingUserId,
  session,
}) => {
  const reservedItems = [];

  for (const item of deliveryItems) {
    const snapshotLine = await reserveSingleItemLine({
      inventoryItemId: item.inventoryItem,
      requestedQuantity: item.requestedQuantity,
      requestedUnit: item.requestedUnit,
      presetNeededEggs: item.neededEggs,
      presetConversionFactor: item.conversionFactorUsed,
      presetPackagingSnapshot: {
        eggsPerTray: item.packagingSnapshot.eggsPerTray,
        traysPerBox: item.packagingSnapshot.traysPerBox,
        traysPerRack: item.packagingSnapshot.traysPerRack,
      },
      presetSnapshotMeta: {
        itemNameSnapshot: item.itemNameSnapshot,
        eggTypeSnapshot: item.eggTypeSnapshot,
        gradeSnapshot: item.gradeSnapshot ?? "",
        pricePerEggPaise: item.pricePerEggPaise ?? null,
        priceSource: item.priceSource || "UNPRICED",
        priceOverrideReason: item.priceOverrideReason ?? null,
        priceOverriddenBy: item.priceOverriddenBy ?? null,
        priceOverriddenAt: item.priceOverriddenAt ?? null,
      },
      deliveryId,
      deliveryReference,
      assignmentCycle,
      actingUserId,
      session,
    });
    reservedItems.push(snapshotLine);
  }

  return reservedItems;
};

export const releaseStockForDelivery = async ({
  deliveryItems,
  deliveryId,
  deliveryReference,
  assignmentCycle,
  reason,
  actingUserId,
  session,
  orderId = null,
  orderReference = null,
  operationKeyPrefix = null,
}) => {
  for (const item of deliveryItems) {
    const neededEggs = item.neededEggs;
    const inventoryDoc = await InventoryItem.findById(item.inventoryItem).session(
      session
    );

    if (!inventoryDoc) {
      throw AppError.notFound(
        `Inventory item for snapshot "${item.itemNameSnapshot}" was not found`,
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    const operationKey = operationKeyPrefix
      ? `${operationKeyPrefix}:${INVENTORY_MOVEMENT_TYPES.STOCK_RELEASED}:${inventoryDoc._id.toString()}`
      : `${deliveryId.toString()}:cycle-${assignmentCycle}:${INVENTORY_MOVEMENT_TYPES.STOCK_RELEASED}:${inventoryDoc._id.toString()}`;

    const duplicateChecks = [{ operationKey }];
    if (orderId) {
      duplicateChecks.push({
        referenceType: "ORDER",
        referenceId: orderId,
        inventoryItem: inventoryDoc._id,
        movementType: { $in: ORDER_RELEASE_MOVEMENT_TYPES },
      });
      duplicateChecks.push({
        referenceType: "DELIVERY",
        referenceId: deliveryId,
        inventoryItem: inventoryDoc._id,
        movementType: INVENTORY_MOVEMENT_TYPES.STOCK_RELEASED,
      });
    }

    const existingMovement = await InventoryMovement.findOne({
      $or: duplicateChecks,
    })
      .session(session)
      .select("_id")
      .lean();

    if (existingMovement) {
      throw AppError.conflict(
        `Duplicate release movement prevented for "${inventoryDoc.itemName}"`,
        "DUPLICATE_INVENTORY_MOVEMENT"
      );
    }

    if (inventoryDoc.reservedBaseEggs < neededEggs) {
      throw AppError.conflict(
        `Reserved stock invariant mismatch for "${inventoryDoc.itemName}": reserved ${inventoryDoc.reservedBaseEggs} eggs, attempted to release ${neededEggs} eggs`,
        "RESERVATION_INVARIANT_MISMATCH"
      );
    }

    const previousAvailable = inventoryDoc.availableBaseEggs;
    const updatedItem = await InventoryItem.findOneAndUpdate(
      {
        _id: inventoryDoc._id,
        __v: inventoryDoc.__v,
        reservedBaseEggs: { $gte: neededEggs },
      },
      {
        $inc: {
          availableBaseEggs: neededEggs,
          reservedBaseEggs: -neededEggs,
          __v: 1,
        },
        $set: {
          lastUpdatedBy: actingUserId,
          lastMovementAt: new Date(),
        },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedItem) {
      throw AppError.conflict(
        `Reserved stock for "${inventoryDoc.itemName}" changed concurrently. Please retry.`,
        "CONCURRENT_STOCK_MODIFICATION"
      );
    }

    if (
      updatedItem.availableBaseEggs + updatedItem.reservedBaseEggs !==
      updatedItem.totalBaseEggs
    ) {
      throw AppError.conflict(
        `Inventory accounting invariant violated for "${inventoryDoc.itemName}"`,
        "INVENTORY_INVARIANT_VIOLATION"
      );
    }

    await InventoryMovement.create(
      [
        {
          inventoryItem: updatedItem._id,
          movementType: INVENTORY_MOVEMENT_TYPES.STOCK_RELEASED,
          adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
          enteredQuantity: item.requestedQuantity,
          enteredUnit: item.requestedUnit,
          conversionFactorUsed: item.conversionFactorUsed,
          packagingSnapshot: {
            eggsPerTray: item.packagingSnapshot.eggsPerTray,
            traysPerBox: item.packagingSnapshot.traysPerBox,
            traysPerRack: item.packagingSnapshot.traysPerRack,
          },
          baseQuantityDelta: neededEggs,
          previousBaseQuantity: previousAvailable,
          newBaseQuantity: updatedItem.availableBaseEggs,
          reasonCategory: REASON_CATEGORIES.OTHER,
          reason:
            reason ||
            `Released reservation for delivery ${deliveryReference} (cycle ${assignmentCycle})`,
          referenceType: "DELIVERY",
          referenceId: deliveryId,
          deliveryReference,
          orderReference: orderReference || null,
          itemSnapshot: {
            itemName: item.itemNameSnapshot,
            eggType: item.eggTypeSnapshot,
            grade: item.gradeSnapshot ?? "",
          },
          operationKey,
          performedBy: actingUserId,
        },
      ],
      { session }
    );
  }
};

export const dispatchReservedStockForDelivery = async ({
  deliveryItems,
  deliveryId,
  deliveryReference,
  assignmentCycle,
  actingUserId,
  session,
  orderReference = null,
}) => {
  const dispatchedItems = [];

  for (const item of deliveryItems) {
    const dispatchedBaseEggs = item.neededEggs;
    if (!Number.isInteger(dispatchedBaseEggs) || dispatchedBaseEggs <= 0) {
      throw AppError.badRequest(
        `Invalid dispatch quantity for "${item.itemNameSnapshot}"`,
        "INVALID_DISPATCH_QUANTITY"
      );
    }

    const inventoryDoc = await InventoryItem.findById(
      item.inventoryItem
    ).session(session);

    if (!inventoryDoc) {
      throw AppError.notFound(
        `Inventory item for snapshot "${item.itemNameSnapshot}" was not found`,
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    if (
      inventoryDoc.reservedBaseEggs < dispatchedBaseEggs ||
      inventoryDoc.totalBaseEggs < dispatchedBaseEggs
    ) {
      throw AppError.conflict(
        `Reserved stock invariant mismatch for "${inventoryDoc.itemName}": reserved ${inventoryDoc.reservedBaseEggs} eggs, attempted to dispatch ${dispatchedBaseEggs} eggs`,
        "RESERVATION_INVARIANT_MISMATCH"
      );
    }

    const previousTotal = inventoryDoc.totalBaseEggs;
    const updatedItem = await InventoryItem.findOneAndUpdate(
      {
        _id: inventoryDoc._id,
        __v: inventoryDoc.__v,
        reservedBaseEggs: { $gte: dispatchedBaseEggs },
        totalBaseEggs: { $gte: dispatchedBaseEggs },
      },
      {
        $inc: {
          reservedBaseEggs: -dispatchedBaseEggs,
          totalBaseEggs: -dispatchedBaseEggs,
          __v: 1,
        },
        $set: {
          lastUpdatedBy: actingUserId,
          lastMovementAt: new Date(),
        },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedItem) {
      throw AppError.conflict(
        `Reserved stock for "${inventoryDoc.itemName}" changed concurrently during dispatch. Please retry.`,
        "CONCURRENT_STOCK_MODIFICATION"
      );
    }

    if (
      updatedItem.availableBaseEggs + updatedItem.reservedBaseEggs !==
      updatedItem.totalBaseEggs
    ) {
      throw AppError.conflict(
        `Inventory invariant violated after dispatch for "${inventoryDoc.itemName}"`,
        "INVENTORY_INVARIANT_VIOLATION"
      );
    }

    const operationKey = `${deliveryId.toString()}:cycle-${assignmentCycle}:${INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED}:${inventoryDoc._id.toString()}`;
    const existingMovement = await InventoryMovement.findOne({ operationKey })
      .session(session)
      .select("_id")
      .lean();

    if (existingMovement) {
      throw AppError.conflict(
        `Duplicate dispatch movement prevented for "${inventoryDoc.itemName}"`,
        "DUPLICATE_INVENTORY_MOVEMENT"
      );
    }

    await InventoryMovement.create(
      [
        {
          inventoryItem: updatedItem._id,
          movementType: INVENTORY_MOVEMENT_TYPES.STOCK_DISPATCHED,
          adjustmentDirection: ADJUSTMENT_DIRECTIONS.DECREASE,
          enteredQuantity: item.requestedQuantity,
          enteredUnit: item.requestedUnit,
          conversionFactorUsed: item.conversionFactorUsed,
          packagingSnapshot: {
            eggsPerTray: item.packagingSnapshot.eggsPerTray,
            traysPerBox: item.packagingSnapshot.traysPerBox,
            traysPerRack: item.packagingSnapshot.traysPerRack,
          },
          baseQuantityDelta: -dispatchedBaseEggs,
          previousBaseQuantity: previousTotal,
          newBaseQuantity: updatedItem.totalBaseEggs,
          reasonCategory: REASON_CATEGORIES.OTHER,
          reason: `Dispatched delivery ${deliveryReference} from warehouse (cycle ${assignmentCycle})`,
          referenceType: "DELIVERY",
          referenceId: deliveryId,
          deliveryReference,
          orderReference: orderReference || null,
          itemSnapshot: {
            itemName: item.itemNameSnapshot,
            eggType: item.eggTypeSnapshot,
            grade: item.gradeSnapshot ?? "",
          },
          operationKey,
          performedBy: actingUserId,
        },
      ],
      { session }
    );

    const plainItem =
      typeof item.toObject === "function" ? item.toObject() : { ...item };
    dispatchedItems.push({
      ...plainItem,
      dispatchedEggs: dispatchedBaseEggs,
    });
  }

  return dispatchedItems;
};

const recordNonBalanceWriteOffMovement = async ({
  inventoryDoc,
  packagingSnapshot,
  itemSnapshot,
  movementType,
  quantity,
  reasonCategory,
  reason,
  deliveryId,
  deliveryReference,
  operationKey,
  actingUserId,
  session,
}) => {
  const existingMovement = await InventoryMovement.findOne({ operationKey })
    .session(session)
    .select("_id")
    .lean();

  if (existingMovement) {
    throw AppError.conflict(
      `Duplicate write-off ledger movement prevented for "${itemSnapshot.itemName}"`,
      "DUPLICATE_INVENTORY_MOVEMENT"
    );
  }

  const [movement] = await InventoryMovement.create(
    [
      {
        inventoryItem: inventoryDoc._id,
        movementType,
        adjustmentDirection: ADJUSTMENT_DIRECTIONS.NONE,
        enteredQuantity: quantity,
        enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
        conversionFactorUsed: 1,
        packagingSnapshot,
        baseQuantityDelta: 0,
        affectedBaseEggs: quantity,
        previousBaseQuantity: inventoryDoc.totalBaseEggs,
        newBaseQuantity: inventoryDoc.totalBaseEggs,
        reasonCategory,
        reason,
        referenceType: "DELIVERY",
        referenceId: deliveryId,
        deliveryReference,
        itemSnapshot,
        operationKey,
        performedBy: actingUserId,
      },
    ],
    { session }
  );

  return movement;
};

export const processWarehouseReturnInventory = async ({
  inspectionLines,
  deliveryItemsById,
  deliveryId,
  deliveryReference,
  actingUserId,
  session,
}) => {
  const createdMovements = [];

  for (const line of inspectionLines) {
    const dItem = deliveryItemsById.get(line.inventoryItem.toString());
    if (!dItem) {
      throw AppError.badRequest(
        `Missing delivery snapshot for item "${line.itemNameSnapshot}"`,
        "MISSING_DELIVERY_ITEM_SNAPSHOT"
      );
    }

    let inventoryDoc = await InventoryItem.findById(
      line.inventoryItem
    ).session(session);
    if (!inventoryDoc) {
      throw AppError.notFound(
        `Inventory item for snapshot "${line.itemNameSnapshot}" was not found`,
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    const packagingSnapshot = {
      eggsPerTray: dItem.packagingSnapshot.eggsPerTray,
      traysPerBox: dItem.packagingSnapshot.traysPerBox,
      traysPerRack: dItem.packagingSnapshot.traysPerRack,
    };
    const itemSnapshot = {
      itemName: line.itemNameSnapshot,
      eggType: line.eggTypeSnapshot,
      grade: line.gradeSnapshot ?? "",
    };

    // 1. Restore warehouse-confirmed sound returned eggs (+totalBaseEggs, +availableBaseEggs)
    if (line.acceptedSoundEggs > 0) {
      if (
        line.acceptedSoundEggs > line.approvedUndeliveredEggs ||
        line.acceptedSoundEggs > line.warehouseReceivedEggs
      ) {
        throw AppError.badRequest(
          `Sound return restoration (${line.acceptedSoundEggs}) cannot exceed physically confirmed or authorized undelivered quantity (${line.approvedUndeliveredEggs}) for "${line.itemNameSnapshot}"`,
          "RESTORATION_EXCEEDS_AUTHORIZED"
        );
      }

      const returnOpKey = `${deliveryId.toString()}:return-confirm:${INVENTORY_MOVEMENT_TYPES.RETURN_IN}:${inventoryDoc._id.toString()}`;
      const existingReturn = await InventoryMovement.findOne({
        operationKey: returnOpKey,
      })
        .session(session)
        .select("_id")
        .lean();

      if (existingReturn) {
        throw AppError.conflict(
          `Duplicate sound return restoration prevented for "${line.itemNameSnapshot}"`,
          "DUPLICATE_INVENTORY_MOVEMENT"
        );
      }

      const previousTotal = inventoryDoc.totalBaseEggs;
      const updatedItem = await InventoryItem.findOneAndUpdate(
        {
          _id: inventoryDoc._id,
          __v: inventoryDoc.__v,
        },
        {
          $inc: {
            totalBaseEggs: line.acceptedSoundEggs,
            availableBaseEggs: line.acceptedSoundEggs,
            __v: 1,
          },
          $set: {
            lastUpdatedBy: actingUserId,
            lastMovementAt: new Date(),
          },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedItem) {
        throw AppError.conflict(
          `Stock for "${inventoryDoc.itemName}" changed concurrently during warehouse return confirmation. Please retry.`,
          "CONCURRENT_STOCK_MODIFICATION"
        );
      }

      if (
        updatedItem.availableBaseEggs + updatedItem.reservedBaseEggs !==
        updatedItem.totalBaseEggs
      ) {
        throw AppError.conflict(
          `Inventory invariant violated after warehouse return for "${inventoryDoc.itemName}"`,
          "INVENTORY_INVARIANT_VIOLATION"
        );
      }

      const [returnMovement] = await InventoryMovement.create(
        [
          {
            inventoryItem: updatedItem._id,
            movementType: INVENTORY_MOVEMENT_TYPES.RETURN_IN,
            adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
            enteredQuantity: line.acceptedSoundEggs,
            enteredUnit: INVENTORY_UNITS.INDIVIDUAL_EGGS,
            conversionFactorUsed: 1,
            packagingSnapshot,
            baseQuantityDelta: line.acceptedSoundEggs,
            affectedBaseEggs: line.acceptedSoundEggs,
            previousBaseQuantity: previousTotal,
            newBaseQuantity: updatedItem.totalBaseEggs,
            reasonCategory:
              line.warehouseSurplusEggs > 0
                ? REASON_CATEGORIES.COUNT_CORRECTION
                : REASON_CATEGORIES.OTHER,
            reason:
              line.warehouseSurplusEggs > 0
                ? `Warehouse inspection confirmed ${line.acceptedSoundEggs} sound returned eggs for delivery ${deliveryReference} [Authorized Surplus +${line.warehouseSurplusEggs} over driver count ${line.driverReturnedEggs} — ${line.surplusClassification}: ${line.surplusReason}]`
                : `Warehouse inspection confirmed ${line.acceptedSoundEggs} sound returned eggs for delivery ${deliveryReference}`,
            referenceType: "DELIVERY",
            referenceId: deliveryId,
            deliveryReference,
            itemSnapshot,
            operationKey: returnOpKey,
            performedBy: actingUserId,
          },
        ],
        { session }
      );

      createdMovements.push(returnMovement);
      inventoryDoc = updatedItem;
    }

    // 2. Append-only write-off for damaged eggs rejected at warehouse dock (zero balance change)
    if (line.rejectedDamagedEggs > 0) {
      const dmgOpKey = `${deliveryId.toString()}:return-confirm:${INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF}:WAREHOUSE:${inventoryDoc._id.toString()}`;
      const dmgMovement = await recordNonBalanceWriteOffMovement({
        inventoryDoc,
        packagingSnapshot,
        itemSnapshot,
        movementType: INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
        quantity: line.rejectedDamagedEggs,
        reasonCategory: REASON_CATEGORIES.BREAKAGE_DAMAGE,
        reason: `Warehouse return inspection damage write-off (${deliveryReference}): ${line.damageInspectionReason}`,
        deliveryId,
        deliveryReference,
        operationKey: dmgOpKey,
        actingUserId,
        session,
      });
      createdMovements.push(dmgMovement);
    }

    // 3. Append-only write-off for final missing/shortage eggs (zero balance change, zero double-count)
    if (line.finalMissingEggs > 0) {
      const shortageOpKey = `${deliveryId.toString()}:return-confirm:${INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF}:${inventoryDoc._id.toString()}`;
      const shortageReason =
        line.warehouseSurplusEggs > 0
          ? `Warehouse return net shortage write-off (${deliveryReference}): ${line.discrepancyReason} [Net ${line.finalMissingEggs} missing after +${line.warehouseSurplusEggs} authorized dock surplus recovery]`
          : `Warehouse return shortage write-off (${deliveryReference}): ${line.discrepancyReason}`;
      const shortageMovement = await recordNonBalanceWriteOffMovement({
        inventoryDoc,
        packagingSnapshot,
        itemSnapshot,
        movementType: INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF,
        quantity: line.finalMissingEggs,
        reasonCategory: REASON_CATEGORIES.COUNT_CORRECTION,
        reason: shortageReason,
        deliveryId,
        deliveryReference,
        operationKey: shortageOpKey,
        actingUserId,
        session,
      });
      createdMovements.push(shortageMovement);
    }
  }

  return createdMovements;
};

export const recordReconciledDamageWriteOffs = async ({
  reconciliationItems,
  deliveryItemsById,
  deliveryId,
  deliveryReference,
  actingUserId,
  session,
}) => {
  const createdMovements = [];

  for (const recItem of reconciliationItems) {
    if (!recItem.damagedEggs || recItem.damagedEggs <= 0) {
      continue;
    }

    const dItem = deliveryItemsById.get(recItem.inventoryItem.toString());
    if (!dItem) {
      throw AppError.badRequest(
        `Missing delivery snapshot for reconciled item "${recItem.itemNameSnapshot}"`,
        "MISSING_DELIVERY_ITEM_SNAPSHOT"
      );
    }

    const inventoryDoc = await InventoryItem.findById(
      recItem.inventoryItem
    ).session(session);
    if (!inventoryDoc) {
      throw AppError.notFound(
        `Inventory item for snapshot "${recItem.itemNameSnapshot}" was not found`,
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    const opKey = `${deliveryId.toString()}:closure:${INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF}:RECONCILED:${inventoryDoc._id.toString()}`;
    const existing = await InventoryMovement.findOne({ operationKey: opKey })
      .session(session)
      .select("_id")
      .lean();
    if (existing) {
      continue;
    }

    const movement = await recordNonBalanceWriteOffMovement({
      inventoryDoc,
      packagingSnapshot: {
        eggsPerTray: dItem.packagingSnapshot.eggsPerTray,
        traysPerBox: dItem.packagingSnapshot.traysPerBox,
        traysPerRack: dItem.packagingSnapshot.traysPerRack,
      },
      itemSnapshot: {
        itemName: recItem.itemNameSnapshot,
        eggType: recItem.eggTypeSnapshot,
        grade: recItem.gradeSnapshot ?? "",
      },
      movementType: INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
      quantity: recItem.damagedEggs,
      reasonCategory: REASON_CATEGORIES.BREAKAGE_DAMAGE,
      reason: `Delivery reconciliation damaged eggs write-off (${deliveryReference}): ${
        recItem.damagedReason || "Damaged during transport/unloading"
      }`,
      deliveryId,
      deliveryReference,
      operationKey: opKey,
      actingUserId,
      session,
    });
    createdMovements.push(movement);
  }

  return createdMovements;
};

/**
 * Atomically reserves inventory for a submitted shop order inside a MongoDB transaction.
 * Sorts items deterministically by inventoryItemId to reduce write conflicts and never
 * leaks exact warehouse stock counts in error messages.
 */
export const reserveStockForOrder = async ({
  orderItems,
  orderId,
  orderReference,
  actingUserId,
  session,
}) => {
  const sortedItems = [...orderItems].sort((a, b) =>
    a.inventoryItemId.toString().localeCompare(b.inventoryItemId.toString())
  );

  for (const line of sortedItems) {
    const item = await InventoryItem.findById(line.inventoryItemId).session(
      session
    );

    if (!item) {
      throw AppError.notFound(
        "Referenced catalog product was not found",
        "PRODUCT_NOT_FOUND"
      );
    }

    if (!item.isActive || item.catalogVisible === false) {
      throw AppError.badRequest(
        `Product "${item.itemName}" is currently unavailable for ordering`,
        "PRODUCT_UNAVAILABLE"
      );
    }

    const conversion = convertToBaseEggs(
      line.requestedQuantity,
      line.requestedUnit,
      item.packagingConfig
    );
    const neededEggs = conversion.baseEggs;
    const conversionFactorUsed = conversion.conversionFactor;

    if (neededEggs !== line.baseEggs) {
      throw AppError.conflict(
        `Packaging conversion changed for "${item.itemName}". Please refresh your cart and retry.`,
        "CART_NEEDS_REFRESH"
      );
    }

    const previousAvailable = item.availableBaseEggs;
    if (previousAvailable < neededEggs) {
      throw AppError.badRequest(
        `Requested quantity for "${item.itemName}" exceeds currently orderable stock. Please refresh your cart.`,
        "INSUFFICIENT_STOCK"
      );
    }

    const updatedItem = await InventoryItem.findOneAndUpdate(
      {
        _id: item._id,
        isActive: true,
        __v: item.__v,
        availableBaseEggs: { $gte: neededEggs },
      },
      {
        $inc: {
          availableBaseEggs: -neededEggs,
          reservedBaseEggs: neededEggs,
          __v: 1,
        },
        $set: {
          lastUpdatedBy: actingUserId,
          lastMovementAt: new Date(),
        },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedItem) {
      throw AppError.conflict(
        `Availability for "${item.itemName}" changed concurrently. Please retry checkout.`,
        "CONCURRENT_STOCK_MODIFICATION"
      );
    }

    if (
      updatedItem.availableBaseEggs + updatedItem.reservedBaseEggs !==
      updatedItem.totalBaseEggs
    ) {
      throw AppError.conflict(
        `Inventory accounting invariant violated for "${item.itemName}"`,
        "INVENTORY_INVARIANT_VIOLATION"
      );
    }

    const operationKey = `order:${orderId.toString()}:${INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION}:${updatedItem._id.toString()}`;
    const existingMovement = await InventoryMovement.findOne({ operationKey })
      .session(session)
      .select("_id")
      .lean();

    if (existingMovement) {
      throw AppError.conflict(
        `Duplicate order reservation prevented for "${updatedItem.itemName}"`,
        "DUPLICATE_INVENTORY_MOVEMENT"
      );
    }

    await InventoryMovement.create(
      [
        {
          inventoryItem: updatedItem._id,
          movementType: INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION,
          adjustmentDirection: ADJUSTMENT_DIRECTIONS.DECREASE,
          enteredQuantity: line.requestedQuantity,
          enteredUnit: line.requestedUnit,
          conversionFactorUsed,
          packagingSnapshot: {
            eggsPerTray: updatedItem.packagingConfig.eggsPerTray,
            traysPerBox: updatedItem.packagingConfig.traysPerBox,
            traysPerRack: updatedItem.packagingConfig.traysPerRack,
          },
          baseQuantityDelta: -neededEggs,
          previousBaseQuantity: previousAvailable,
          newBaseQuantity: updatedItem.availableBaseEggs,
          reasonCategory: REASON_CATEGORIES.OTHER,
          reason: `Reserved for shop order ${orderReference}`,
          referenceType: "ORDER",
          referenceId: orderId,
          orderReference,
          itemSnapshot: {
            itemName: line.itemName,
            eggType: line.eggType,
            grade: line.grade ?? "",
          },
          operationKey,
          performedBy: actingUserId,
        },
      ],
      { session }
    );

    await maybeNotifyLowStock({
      item: updatedItem,
      previousAvailable,
      session,
    });
  }
};

/**
 * Atomically releases reserved inventory for an order (cancellation, admin rejection,
 * or 24-hour expiry) inside a MongoDB transaction. Guards against double-release via
 * atomic version/reserved checks and persistent unique operationKey + release check.
 */
export const releaseStockForOrder = async ({
  orderItems,
  orderId,
  orderReference,
  movementType,
  reason,
  actingUserId,
  session,
}) => {
  if (!ORDER_RELEASE_MOVEMENT_TYPES.includes(movementType)) {
    throw AppError.badRequest(
      `Unsupported order release movement type: ${movementType}`,
      "INVALID_MOVEMENT_TYPE"
    );
  }

  const sortedItems = [...orderItems].sort((a, b) =>
    a.inventoryItem.toString().localeCompare(b.inventoryItem.toString())
  );

  for (const item of sortedItems) {
    const neededEggs = item.baseEggs;
    const inventoryDoc = await InventoryItem.findById(item.inventoryItem).session(
      session
    );

    if (!inventoryDoc) {
      throw AppError.notFound(
        `Inventory item for order item "${item.itemName}" was not found`,
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    const existingRelease = await InventoryMovement.findOne({
      referenceType: "ORDER",
      referenceId: orderId,
      inventoryItem: inventoryDoc._id,
      movementType: { $in: ORDER_RELEASE_MOVEMENT_TYPES },
    })
      .session(session)
      .select("_id")
      .lean();

    if (existingRelease) {
      throw AppError.conflict(
        `Duplicate order release prevented for "${inventoryDoc.itemName}"`,
        "DUPLICATE_INVENTORY_MOVEMENT"
      );
    }

    if (inventoryDoc.reservedBaseEggs < neededEggs) {
      throw AppError.conflict(
        `Reserved stock invariant mismatch for "${inventoryDoc.itemName}": reserved ${inventoryDoc.reservedBaseEggs} eggs, attempted to release ${neededEggs} eggs`,
        "RESERVATION_INVARIANT_MISMATCH"
      );
    }

    const previousAvailable = inventoryDoc.availableBaseEggs;
    const updatedItem = await InventoryItem.findOneAndUpdate(
      {
        _id: inventoryDoc._id,
        __v: inventoryDoc.__v,
        reservedBaseEggs: { $gte: neededEggs },
      },
      {
        $inc: {
          availableBaseEggs: neededEggs,
          reservedBaseEggs: -neededEggs,
          __v: 1,
        },
        $set: {
          lastUpdatedBy: actingUserId,
          lastMovementAt: new Date(),
        },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedItem) {
      throw AppError.conflict(
        `Reserved stock for "${inventoryDoc.itemName}" changed concurrently. Please retry.`,
        "CONCURRENT_STOCK_MODIFICATION"
      );
    }

    if (
      updatedItem.availableBaseEggs + updatedItem.reservedBaseEggs !==
      updatedItem.totalBaseEggs
    ) {
      throw AppError.conflict(
        `Inventory accounting invariant violated for "${updatedItem.itemName}"`,
        "INVENTORY_INVARIANT_VIOLATION"
      );
    }

    const conversionFactorUsed = getConversionFactor(
      item.packagingSnapshot,
      item.requestedUnit
    );
    const operationKey = `order:${orderId.toString()}:${movementType}:${updatedItem._id.toString()}`;

    await InventoryMovement.create(
      [
        {
          inventoryItem: updatedItem._id,
          movementType,
          adjustmentDirection: ADJUSTMENT_DIRECTIONS.INCREASE,
          enteredQuantity: item.requestedQuantity,
          enteredUnit: item.requestedUnit,
          conversionFactorUsed,
          packagingSnapshot: {
            eggsPerTray: item.packagingSnapshot.eggsPerTray,
            traysPerBox: item.packagingSnapshot.traysPerBox,
            traysPerRack: item.packagingSnapshot.traysPerRack,
          },
          baseQuantityDelta: neededEggs,
          previousBaseQuantity: previousAvailable,
          newBaseQuantity: updatedItem.availableBaseEggs,
          reasonCategory: REASON_CATEGORIES.OTHER,
          reason: reason || `Released reservation for shop order ${orderReference}`,
          referenceType: "ORDER",
          referenceId: orderId,
          orderReference,
          itemSnapshot: {
            itemName: item.itemName,
            eggType: item.eggType,
            grade: item.grade ?? "",
          },
          operationKey,
          performedBy: actingUserId,
        },
      ],
      { session }
    );
  }
};
