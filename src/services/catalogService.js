import {
  CATALOG_PRICE_SOURCES,
  DEFAULT_SHOP_ORDER_CAP_BASE_EGGS,
  STOCK_AVAILABILITY_STATUSES,
} from "../constants/catalog.js";
import InventoryItem from "../models/InventoryItem.js";
import ProductCategory from "../models/ProductCategory.js";
import ProductPriceHistory from "../models/ProductPriceHistory.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import ShopCatalogOverride from "../models/ShopCatalogOverride.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import {
  convertToBaseEggs,
  getConversionFactor,
} from "../utils/inventoryConversions.js";
import { recordAuditLog } from "./auditService.js";
import { runTransaction, serializeInventoryItem } from "./inventoryService.js";
import { recordPriceHistoryTransition } from "./priceHistoryHelper.js";

export const serializeCategory = (doc) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: plain._id.toString(),
    name: plain.name,
    eggTypeKey: plain.eggTypeKey,
    description: plain.description ?? "",
    displayOrder: plain.displayOrder ?? 0,
    isActive: Boolean(plain.isActive),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

export const serializePriceHistory = (doc) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: plain._id.toString(),
    inventoryItem:
      plain.inventoryItem?.toString?.() || plain.inventoryItem || null,
    shop: plain.shop?._id
      ? {
          id: plain.shop._id.toString(),
          shopName: plain.shop.shopName,
        }
      : plain.shop?.toString?.() || null,
    scope: plain.shop ? "SHOP_CONTRACT" : "GLOBAL_CATALOG",
    previousPricePerEggPaise: plain.previousPricePerEggPaise ?? null,
    newPricePerEggPaise: plain.newPricePerEggPaise ?? null,
    effectiveFrom: plain.effectiveFrom,
    effectiveTo: plain.effectiveTo ?? null,
    changeReason: plain.changeReason,
    changedBy: plain.changedBy?._id
      ? {
          id: plain.changedBy._id.toString(),
          fullName: plain.changedBy.fullName,
          email: plain.changedBy.email,
        }
      : plain.changedBy?.toString?.() || null,
    createdAt: plain.createdAt,
  };
};

export const serializeShopOverride = (doc) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: plain._id.toString(),
    shop: plain.shop?.toString?.() || plain.shop,
    inventoryItem: plain.inventoryItem?._id
      ? {
          id: plain.inventoryItem._id.toString(),
          itemName: plain.inventoryItem.itemName,
          eggType: plain.inventoryItem.eggType,
          grade: plain.inventoryItem.grade,
          sku: plain.inventoryItem.sku ?? null,
          pricePerEggPaise: plain.inventoryItem.pricePerEggPaise ?? null,
          isActive: Boolean(plain.inventoryItem.isActive),
          catalogVisible:
            plain.inventoryItem.catalogVisible === undefined
              ? true
              : Boolean(plain.inventoryItem.catalogVisible),
        }
      : plain.inventoryItem?.toString?.() || plain.inventoryItem,
    isVisible: Boolean(plain.isVisible),
    contractPricePerEggPaise: plain.contractPricePerEggPaise ?? null,
    notes: plain.notes ?? "",
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

export const computeSafeAvailabilityAndCap = (item) => {
  const { baseEggs: minOrderBaseEggs } = convertToBaseEggs(
    item.minOrderQuantity ?? 1,
    item.minOrderUnit ?? "INDIVIDUAL_EGGS",
    item.packagingConfig
  );

  const available = Number(item.availableBaseEggs || 0);
  const minimumStock = Number(item.minimumStockBaseEggs || 0);

  let availabilityStatus;
  if (available < minOrderBaseEggs) {
    availabilityStatus = STOCK_AVAILABILITY_STATUSES.OUT_OF_STOCK;
  } else if (available <= minimumStock) {
    availabilityStatus = STOCK_AVAILABILITY_STATUSES.LOW_STOCK;
  } else {
    availabilityStatus = STOCK_AVAILABILITY_STATUSES.IN_STOCK;
  }

  const configuredCap =
    item.maxOrderBaseEggs ?? DEFAULT_SHOP_ORDER_CAP_BASE_EGGS;
  let orderableCapBaseEggs = 0;

  if (availabilityStatus !== STOCK_AVAILABILITY_STATUSES.OUT_OF_STOCK) {
    if (available > configuredCap) {
      orderableCapBaseEggs = configuredCap;
    } else {
      const trayStep = Math.max(10, Number(item.packagingConfig?.eggsPerTray || 30));
      const step = available >= trayStep ? trayStep : 5;
      orderableCapBaseEggs = Math.max(
        minOrderBaseEggs,
        Math.floor((available - 1) / step) * step
      );
    }
  }

  return {
    availabilityStatus,
    minOrderBaseEggs,
    orderableCapBaseEggs,
  };
};

/**
 * Serializes a catalog product exclusively for an authenticated Shopkeeper.
 * Never exposes exact warehouse stock counts (`totalBaseEggs`, `availableBaseEggs`,
 * `reservedBaseEggs`, or `minimumStockBaseEggs`).
 */
export const buildShopCatalogItemView = ({
  item,
  override = null,
  shopIsActive = true,
}) => {
  if (!item || !item.isActive || item.catalogVisible === false) {
    return null;
  }

  if (item.category && typeof item.category === "object" && !item.category.isActive) {
    return null;
  }

  if (override && override.isVisible === false) {
    return null;
  }

  const hasContractPrice =
    override &&
    Number.isInteger(override.contractPricePerEggPaise) &&
    override.contractPricePerEggPaise >= 1;

  const effectivePricePerEggPaise = hasContractPrice
    ? override.contractPricePerEggPaise
    : Number.isInteger(item.pricePerEggPaise) && item.pricePerEggPaise >= 1
    ? item.pricePerEggPaise
    : null;

  if (effectivePricePerEggPaise === null) {
    return null;
  }

  const priceSource = hasContractPrice
    ? CATALOG_PRICE_SOURCES.SHOP_CONTRACT
    : CATALOG_PRICE_SOURCES.CATALOG;

  const {
    availabilityStatus,
    minOrderBaseEggs,
    orderableCapBaseEggs,
  } = computeSafeAvailabilityAndCap(item);

  const allowedUnits =
    Array.isArray(item.allowedOrderUnits) && item.allowedOrderUnits.length > 0
      ? item.allowedOrderUnits
      : ["INDIVIDUAL_EGGS", "TRAYS", "BOXES", "RACKS"];

  const unitPricesPaise = {};
  const maxOrderByUnit = {};

  for (const unit of allowedUnits) {
    const factor = getConversionFactor(item.packagingConfig, unit);
    unitPricesPaise[unit] = effectivePricePerEggPaise * factor;
    maxOrderByUnit[unit] = Math.floor(orderableCapBaseEggs / factor);
  }

  return {
    id: item._id.toString(),
    sku: item.sku ?? null,
    itemName: item.itemName,
    eggType: item.eggType,
    grade: item.grade ?? null,
    catalogDescription: item.catalogDescription ?? "",
    displayOrder: item.displayOrder ?? 0,
    category:
      item.category && typeof item.category === "object" && item.category._id
        ? {
            id: item.category._id.toString(),
            name: item.category.name,
            eggTypeKey: item.category.eggTypeKey,
          }
        : null,
    packaging: {
      eggsPerTray: item.packagingConfig.eggsPerTray,
      traysPerBox: item.packagingConfig.traysPerBox,
      traysPerRack: item.packagingConfig.traysPerRack,
      allowedOrderUnits: allowedUnits,
    },
    pricing: {
      currency: "INR",
      pricePerEggPaise: effectivePricePerEggPaise,
      priceSource,
      unitPricesPaise,
    },
    availability: {
      status: availabilityStatus,
      isOrderable:
        Boolean(shopIsActive) &&
        availabilityStatus !== STOCK_AVAILABILITY_STATUSES.OUT_OF_STOCK,
      minOrderQuantity: item.minOrderQuantity ?? 1,
      minOrderUnit: item.minOrderUnit ?? "INDIVIDUAL_EGGS",
      minOrderBaseEggs,
      maxOrderBaseEggs: orderableCapBaseEggs,
      maxOrderByUnit,
    },
  };
};

/**
 * Loads live inventory items and optional shop-specific catalog overrides
 * sequentially (transaction-safe for Mongoose 9 / MongoDB Driver 6) and maps
 * each requested ID to its raw inventory doc, shop override, and safe catalog view.
 */
export const resolveShopCatalogItemsMap = async ({
  shopId,
  shopIsActive = true,
  inventoryItemIds = [],
  session = null,
}) => {
  const uniqueIds = [
    ...new Set(
      inventoryItemIds
        .map((id) => id?.toString?.() || String(id || ""))
        .filter(Boolean)
    ),
  ];

  const resultMap = new Map();
  if (uniqueIds.length === 0) {
    return resultMap;
  }

  const itemQuery = InventoryItem.find({ _id: { $in: uniqueIds } }).populate(
    "category",
    "name eggTypeKey isActive displayOrder"
  );
  if (session) {
    itemQuery.session(session);
  }
  const rawItems = await itemQuery.lean();

  const overrideQuery = ShopCatalogOverride.find({
    shop: shopId,
    inventoryItem: { $in: uniqueIds },
  });
  if (session) {
    overrideQuery.session(session);
  }
  const overrides = await overrideQuery.lean();

  const itemById = new Map(rawItems.map((doc) => [doc._id.toString(), doc]));
  const overrideByItemId = new Map(
    overrides.map((ov) => [ov.inventoryItem.toString(), ov])
  );

  for (const id of uniqueIds) {
    const rawItem = itemById.get(id) || null;
    const override = overrideByItemId.get(id) || null;
    const catalogView = rawItem
      ? buildShopCatalogItemView({
          item: rawItem,
          override,
          shopIsActive,
        })
      : null;

    resultMap.set(id, {
      rawItem,
      override,
      catalogView,
    });
  }

  return resultMap;
};

// ── Admin Category Operations ────────────────────────────────────────────────

export const listCategories = async ({
  isActive,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (isActive === "true") filter.isActive = true;
  if (isActive === "false") filter.isActive = false;
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { name: pattern },
      { eggTypeKey: pattern },
      { description: pattern },
    ];
  }

  const skip = (page - 1) * limit;
  const [categories, total] = await Promise.all([
    ProductCategory.find(filter)
      .sort({ displayOrder: 1, name: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    ProductCategory.countDocuments(filter),
  ]);

  return {
    categories: categories.map(serializeCategory),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const createCategory = async ({
  payload,
  actingUser,
  ipAddress = null,
}) => {
  const normalizedName = payload.name.trim().toLowerCase();
  const eggTypeKey = payload.eggTypeKey.trim().toLowerCase();

  const existing = await ProductCategory.findOne({
    $or: [{ eggTypeKey }, { normalizedName }],
  })
    .select("_id eggTypeKey normalizedName")
    .lean();

  if (existing) {
    const conflictField =
      existing.eggTypeKey === eggTypeKey ? "eggTypeKey" : "name";
    throw AppError.conflict(
      conflictField === "eggTypeKey"
        ? "A category with this egg type key already exists"
        : "A category with this name already exists",
      "DUPLICATE_CATEGORY",
      [{ field: conflictField, message: "Already exists" }]
    );
  }

  try {
    const created = await ProductCategory.create({
      name: payload.name,
      normalizedName,
      eggTypeKey,
      description: payload.description ?? "",
      displayOrder: payload.displayOrder ?? 0,
      isActive: payload.isActive ?? true,
      createdBy: actingUser._id,
      updatedBy: actingUser._id,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "CATALOG_CATEGORY_CREATED",
      module: "CATALOG",
      entityType: "ProductCategory",
      entityId: created._id,
      description: `Created product category "${created.name}" (${created.eggTypeKey})`,
      metadata: {
        eggTypeKey: created.eggTypeKey,
        displayOrder: created.displayOrder,
        isActive: created.isActive,
      },
      ipAddress,
    });

    return serializeCategory(created);
  } catch (error) {
    if (error?.code === 11000) {
      throw AppError.conflict(
        "A category with this name or egg type key already exists",
        "DUPLICATE_CATEGORY"
      );
    }
    throw error;
  }
};

export const getCategoryById = async ({ categoryId }) => {
  const category = await ProductCategory.findById(categoryId).lean();
  if (!category) {
    throw AppError.notFound("Product category not found", "CATEGORY_NOT_FOUND");
  }
  return serializeCategory(category);
};

export const updateCategory = async ({
  categoryId,
  payload,
  actingUser,
  ipAddress = null,
}) => {
  const category = await ProductCategory.findById(categoryId);
  if (!category) {
    throw AppError.notFound("Product category not found", "CATEGORY_NOT_FOUND");
  }

  if (payload.name !== undefined) {
    const nextNormalized = payload.name.trim().toLowerCase();
    const dupName = await ProductCategory.findOne({
      normalizedName: nextNormalized,
      _id: { $ne: category._id },
    })
      .select("_id")
      .lean();
    if (dupName) {
      throw AppError.conflict(
        "Another category already uses this name",
        "DUPLICATE_CATEGORY",
        [{ field: "name", message: "Category name must be unique" }]
      );
    }
    category.name = payload.name;
    category.normalizedName = nextNormalized;
  }

  if (payload.eggTypeKey !== undefined) {
    const nextKey = payload.eggTypeKey.trim().toLowerCase();
    const dupKey = await ProductCategory.findOne({
      eggTypeKey: nextKey,
      _id: { $ne: category._id },
    })
      .select("_id")
      .lean();
    if (dupKey) {
      throw AppError.conflict(
        "Another category already uses this egg type key",
        "DUPLICATE_CATEGORY",
        [{ field: "eggTypeKey", message: "Egg type key must be unique" }]
      );
    }
    category.eggTypeKey = nextKey;
  }

  if (payload.description !== undefined) category.description = payload.description;
  if (payload.displayOrder !== undefined) category.displayOrder = payload.displayOrder;
  if (payload.isActive !== undefined) category.isActive = payload.isActive;
  category.updatedBy = actingUser._id;

  await category.save();

  await recordAuditLog({
    userId: actingUser._id,
    action: "CATALOG_CATEGORY_UPDATED",
    module: "CATALOG",
    entityType: "ProductCategory",
    entityId: category._id,
    description: `Updated product category "${category.name}"`,
    metadata: { updatedFields: Object.keys(payload) },
    ipAddress,
  });

  return serializeCategory(category);
};

// ── Admin Catalog Configuration & Pricing ────────────────────────────────────

export const listAdminCatalogItems = async ({
  categoryId,
  eggType,
  isActive,
  catalogVisible,
  pricedOnly,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (categoryId) filter.category = categoryId;
  if (eggType) filter.eggType = new RegExp(`^${escapeRegex(eggType)}$`, "i");
  if (isActive === "true") filter.isActive = true;
  if (isActive === "false") filter.isActive = false;
  if (catalogVisible === "true") filter.catalogVisible = true;
  if (catalogVisible === "false") filter.catalogVisible = false;
  if (pricedOnly === "true") filter.pricePerEggPaise = { $gte: 1 };
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { itemName: pattern },
      { eggType: pattern },
      { grade: pattern },
      { sku: pattern },
    ];
  }

  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    InventoryItem.find(filter)
      .populate("category", "name eggTypeKey isActive")
      .sort({ displayOrder: 1, itemName: 1 })
      .skip(skip)
      .limit(limit),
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

export const updateCatalogItemConfig = async ({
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
          "Catalog product not found",
          "INVENTORY_ITEM_NOT_FOUND"
        );
      }

      if (payload.category !== undefined) {
        if (payload.category !== null) {
          const catExists = await ProductCategory.exists({
            _id: payload.category,
          }).session(session);
          if (!catExists) {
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
              "Another catalog product already uses this SKU",
              "DUPLICATE_SKU",
              [{ field: "sku", message: "SKU must be unique" }]
            );
          }
        }
        item.sku = payload.sku;
      }

      if (payload.catalogDescription !== undefined) {
        item.catalogDescription = payload.catalogDescription;
      }
      if (payload.catalogVisible !== undefined) {
        item.catalogVisible = payload.catalogVisible;
      }
      if (payload.isActive !== undefined) {
        item.isActive = payload.isActive;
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

      if (!item.allowedOrderUnits.includes(item.minOrderUnit)) {
        throw AppError.badRequest(
          "Minimum order unit must be included in allowedOrderUnits",
          "INVALID_ORDER_UNIT_CONFIG"
        );
      }

      const { baseEggs: minOrderBaseEggs } = convertToBaseEggs(
        item.minOrderQuantity,
        item.minOrderUnit,
        item.packagingConfig
      );
      if (
        item.maxOrderBaseEggs !== null &&
        item.maxOrderBaseEggs < minOrderBaseEggs
      ) {
        throw AppError.badRequest(
          "Maximum order base eggs cannot be less than minimum order base eggs",
          "INVALID_ORDER_QUANTITY_BOUNDS"
        );
      }

      item.lastUpdatedBy = actingUser._id;
      await item.save({ session });

      await recordAuditLog({
        userId: actingUser._id,
        action: "CATALOG_ITEM_UPDATED",
        module: "CATALOG",
        entityType: "InventoryItem",
        entityId: item._id,
        description: `Updated catalog configuration for "${item.itemName}"`,
        metadata: { updatedFields: Object.keys(payload) },
        ipAddress,
        session,
        throwOnError: true,
      });

      const populated = await InventoryItem.findById(item._id)
        .populate("category", "name eggTypeKey isActive")
        .session(session);

      return serializeInventoryItem(populated);
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.sku) {
      throw AppError.conflict(
        "Another catalog product already uses this SKU",
        "DUPLICATE_SKU",
        [{ field: "sku", message: "SKU must be unique" }]
      );
    }
    throw error;
  }
};

export const updateCatalogItemPrice = async ({
  itemId,
  pricePerEggPaise,
  changeReason,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const item = await InventoryItem.findById(itemId).session(session);
    if (!item) {
      throw AppError.notFound(
        "Catalog product not found",
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    const previousPrice = item.pricePerEggPaise ?? null;
    if (previousPrice === pricePerEggPaise) {
      throw AppError.badRequest(
        "New price must differ from the current catalog price",
        "PRICE_UNCHANGED"
      );
    }

    const now = new Date();
    item.pricePerEggPaise = pricePerEggPaise;
    item.priceUpdatedAt = now;
    item.priceUpdatedBy = actingUser._id;
    item.lastUpdatedBy = actingUser._id;

    await item.save({ session });

    const priceHistory = await recordPriceHistoryTransition({
      inventoryItemId: item._id,
      shopId: null,
      previousPricePerEggPaise: previousPrice,
      newPricePerEggPaise: pricePerEggPaise,
      changeReason,
      changedBy: actingUser._id,
      effectiveFrom: now,
      session,
    });

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, item, priceHistory });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "INVENTORY_PRICE_UPDATED",
      module: "CATALOG",
      entityType: "InventoryItem",
      entityId: item._id,
      description: `Updated catalog price per egg for "${item.itemName}" from ${previousPrice ?? "UNSET"} to ${pricePerEggPaise ?? "UNSET"} paise`,
      metadata: {
        previousPricePerEggPaise: previousPrice,
        newPricePerEggPaise: pricePerEggPaise,
        changeReason,
        priceHistoryId: priceHistory._id,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    return {
      item: serializeInventoryItem(item),
      priceHistory: serializePriceHistory(priceHistory),
    };
  });
};

export const listItemPriceHistory = async ({
  itemId,
  shopId,
  globalOnly,
  page = 1,
  limit = 20,
}) => {
  const exists = await InventoryItem.exists({ _id: itemId });
  if (!exists) {
    throw AppError.notFound(
      "Catalog product not found",
      "INVENTORY_ITEM_NOT_FOUND"
    );
  }

  const filter = { inventoryItem: itemId };
  if (globalOnly === "true") {
    filter.shop = null;
  } else if (shopId) {
    filter.shop = shopId;
  }

  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    ProductPriceHistory.find(filter)
      .populate("changedBy", "fullName email")
      .populate("shop", "shopName")
      .sort({ effectiveFrom: -1, createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    ProductPriceHistory.countDocuments(filter),
  ]);

  return {
    history: rows.map(serializePriceHistory),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

// ── Admin Shop Catalog Overrides (D2) ────────────────────────────────────────

export const listShopCatalogOverrides = async ({ shopId }) => {
  const shop = await Shop.findById(shopId).select("shopName status").lean();
  if (!shop) {
    throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
  }

  const overrides = await ShopCatalogOverride.find({ shop: shop._id })
    .populate(
      "inventoryItem",
      "itemName eggType grade sku pricePerEggPaise isActive catalogVisible"
    )
    .sort({ updatedAt: -1 })
    .lean();

  return {
    shop: {
      id: shop._id.toString(),
      shopName: shop.shopName,
      status: shop.status,
    },
    overrides: overrides.map(serializeShopOverride),
  };
};

export const upsertShopCatalogOverride = async ({
  shopId,
  itemId,
  payload,
  actingUser,
  ipAddress = null,
}) => {
  return runTransaction(async (session) => {
    const shop = await Shop.findById(shopId).session(session);
    const item = await InventoryItem.findById(itemId).session(session);

    if (!shop) {
      throw AppError.notFound("Shop not found", "SHOP_NOT_FOUND");
    }
    if (!item) {
      throw AppError.notFound(
        "Catalog product not found",
        "INVENTORY_ITEM_NOT_FOUND"
      );
    }

    const existing = await ShopCatalogOverride.findOne({
      shop: shop._id,
      inventoryItem: item._id,
    }).session(session);

    const prevPrice = existing?.contractPricePerEggPaise ?? null;
    const nextPrice =
      payload.contractPricePerEggPaise !== undefined
        ? payload.contractPricePerEggPaise
        : prevPrice;
    const priceChanged = nextPrice !== prevPrice;

    if (priceChanged && (payload.changeReason || "").trim().length < 3) {
      throw AppError.badRequest(
        "A change reason (minimum 3 characters) is required when setting or changing shop contract pricing",
        "PRICE_CHANGE_REASON_REQUIRED"
      );
    }

    const now = new Date();
    let overrideDoc;
    if (existing) {
      existing.isVisible = payload.isVisible;
      existing.contractPricePerEggPaise = nextPrice;
      existing.notes = payload.notes ?? existing.notes;
      existing.updatedBy = actingUser._id;
      overrideDoc = await existing.save({ session });
    } else {
      const [created] = await ShopCatalogOverride.create(
        [
          {
            shop: shop._id,
            inventoryItem: item._id,
            isVisible: payload.isVisible,
            contractPricePerEggPaise: nextPrice,
            notes: payload.notes ?? "",
            createdBy: actingUser._id,
            updatedBy: actingUser._id,
          },
        ],
        { session }
      );
      overrideDoc = created;
    }

    let priceHistory = null;
    if (priceChanged) {
      priceHistory = await recordPriceHistoryTransition({
        inventoryItemId: item._id,
        shopId: shop._id,
        previousPricePerEggPaise: prevPrice,
        newPricePerEggPaise: nextPrice,
        changeReason: payload.changeReason.trim(),
        changedBy: actingUser._id,
        effectiveFrom: now,
        session,
      });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "SHOP_CATALOG_OVERRIDE_UPDATED",
      module: "CATALOG",
      entityType: "ShopCatalogOverride",
      entityId: overrideDoc._id,
      description: `Updated catalog override for shop "${shop.shopName}" on "${item.itemName}"`,
      metadata: {
        shopId: shop._id,
        inventoryItemId: item._id,
        isVisible: overrideDoc.isVisible,
        previousContractPricePaise: prevPrice,
        newContractPricePaise: overrideDoc.contractPricePerEggPaise,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await ShopCatalogOverride.findById(overrideDoc._id)
      .populate(
        "inventoryItem",
        "itemName eggType grade sku pricePerEggPaise isActive catalogVisible"
      )
      .session(session);

    return {
      override: serializeShopOverride(populated),
      priceHistory: priceHistory ? serializePriceHistory(priceHistory) : null,
    };
  });
};

export const deleteShopCatalogOverride = async ({
  shopId,
  itemId,
  reason = "Removed shop catalog override",
  actingUser,
  ipAddress = null,
}) => {
  return runTransaction(async (session) => {
    const existing = await ShopCatalogOverride.findOne({
      shop: shopId,
      inventoryItem: itemId,
    }).session(session);

    if (!existing) {
      throw AppError.notFound(
        "Shop catalog override not found",
        "SHOP_OVERRIDE_NOT_FOUND"
      );
    }

    const prevPrice = existing.contractPricePerEggPaise ?? null;
    if (prevPrice !== null) {
      await recordPriceHistoryTransition({
        inventoryItemId: itemId,
        shopId,
        previousPricePerEggPaise: prevPrice,
        newPricePerEggPaise: null,
        changeReason: reason,
        changedBy: actingUser._id,
        effectiveFrom: new Date(),
        session,
      });
    }

    await ShopCatalogOverride.deleteOne({ _id: existing._id }, { session });

    await recordAuditLog({
      userId: actingUser._id,
      action: "SHOP_CATALOG_OVERRIDE_REMOVED",
      module: "CATALOG",
      entityType: "ShopCatalogOverride",
      entityId: existing._id,
      description: `Removed catalog override for shop ${shopId} on item ${itemId}`,
      metadata: { shopId, inventoryItemId: itemId, reason, prevPrice },
      ipAddress,
      session,
      throwOnError: true,
    });

    return { deleted: true };
  });
};

// ── Shopkeeper Read-Only Catalog APIs ────────────────────────────────────────

const buildShopStatusInfo = (shop) => {
  const isInactive = shop.status !== SHOP_STATUSES.ACTIVE;
  return {
    status: shop.status,
    isInactive,
    readOnlyMode: isInactive,
    orderingEnabled: !isInactive,
    readOnlyNotice: isInactive
      ? "This shop is currently INACTIVE. Catalog browsing is read-only and ordering is disabled."
      : null,
  };
};

export const listShopkeeperCatalog = async ({
  linkedShop,
  query = {},
}) => {
  const {
    categoryId,
    eggType,
    availability,
    search,
    page = 1,
    limit = 20,
  } = query;

  const filter = {
    isActive: true,
    catalogVisible: true,
  };

  if (categoryId) filter.category = categoryId;
  if (eggType) filter.eggType = new RegExp(`^${escapeRegex(eggType)}$`, "i");
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { itemName: pattern },
      { eggType: pattern },
      { grade: pattern },
      { sku: pattern },
      { catalogDescription: pattern },
    ];
  }

  const [rawItems, overrides] = await Promise.all([
    InventoryItem.find(filter)
      .populate("category", "name eggTypeKey isActive displayOrder")
      .sort({ displayOrder: 1, itemName: 1 })
      .lean(),
    ShopCatalogOverride.find({ shop: linkedShop._id }).lean(),
  ]);

  const overrideMap = new Map(
    overrides.map((ov) => [ov.inventoryItem.toString(), ov])
  );
  const shopIsActive = linkedShop.status === SHOP_STATUSES.ACTIVE;

  const eligibleItems = [];
  for (const rawItem of rawItems) {
    const override = overrideMap.get(rawItem._id.toString()) || null;
    const view = buildShopCatalogItemView({
      item: rawItem,
      override,
      shopIsActive,
    });
    if (!view) continue;

    if (availability === "ORDERABLE") {
      if (view.availability.status === STOCK_AVAILABILITY_STATUSES.OUT_OF_STOCK) {
        continue;
      }
    } else if (availability && view.availability.status !== availability) {
      continue;
    }

    eligibleItems.push(view);
  }

  const totalItems = eligibleItems.length;
  const pagedItems = eligibleItems.slice((page - 1) * limit, page * limit);

  return {
    shopStatusInfo: buildShopStatusInfo(linkedShop),
    items: pagedItems,
    pagination: {
      page,
      limit,
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / limit)),
    },
  };
};

export const getShopkeeperCatalogItem = async ({ linkedShop, itemId }) => {
  const [rawItem, override] = await Promise.all([
    InventoryItem.findOne({
      _id: itemId,
      isActive: true,
      catalogVisible: true,
    })
      .populate("category", "name eggTypeKey isActive displayOrder")
      .lean(),
    ShopCatalogOverride.findOne({
      shop: linkedShop._id,
      inventoryItem: itemId,
    }).lean(),
  ]);

  const view = buildShopCatalogItemView({
    item: rawItem,
    override,
    shopIsActive: linkedShop.status === SHOP_STATUSES.ACTIVE,
  });

  if (!view) {
    throw AppError.notFound(
      "Catalog product is not available",
      "CATALOG_ITEM_NOT_FOUND"
    );
  }

  return {
    shopStatusInfo: buildShopStatusInfo(linkedShop),
    item: view,
  };
};
