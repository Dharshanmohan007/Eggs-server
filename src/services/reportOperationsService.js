import { ROLES } from "../constants/auth.js";
import {
  ASSIGNMENT_HISTORY_OUTCOMES,
  DELIVERY_STATUSES,
  RECONCILIATION_STATUSES,
  RETURN_STATUSES,
} from "../constants/delivery.js";
import {
  INVENTORY_MOVEMENT_TYPES,
  PHYSICAL_STOCK_MOVEMENT_TYPES,
  RESERVATION_MOVEMENT_TYPES,
  WRITE_OFF_MOVEMENT_TYPES,
} from "../constants/inventory.js";
import {
  classifyMovementReportCategory,
  DISCREPANCY_FILTER_TYPES,
  MOVEMENT_REPORT_CATEGORIES,
} from "../constants/reports.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import InventoryItem from "../models/InventoryItem.js";
import InventoryMovement from "../models/InventoryMovement.js";
import Shop from "../models/Shop.js";
import User from "../models/User.js";
import WarehouseReturn from "../models/WarehouseReturn.js";
import { escapeRegex } from "../utils/duration.js";
import {
  buildDateWindowFromQuery,
  buildDeliveryBaseMatch,
  computeDeliveryApprovedBillable,
  lookupDeliveryPaymentSummaryStage,
  lookupDeliveryReconciliationStage,
  toObjectId,
} from "./reportQueryHelpers.js";

const buildPackagingBreakdown = (baseEggs, cfg) => {
  if (!cfg || !cfg.eggsPerTray) return null;
  const eggsPerBox = cfg.eggsPerTray * cfg.traysPerBox;
  const eggsPerRack = cfg.eggsPerTray * cfg.traysPerRack;
  return {
    baseEggs,
    fullTrays: Math.floor(baseEggs / cfg.eggsPerTray),
    remainderEggsPerTray: baseEggs % cfg.eggsPerTray,
    approxBoxes: Number((baseEggs / eggsPerBox).toFixed(2)),
    approxRacks: Number((baseEggs / eggsPerRack).toFixed(2)),
  };
};

export const getInventoryReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const { eggType, isActive, lowStockOnly, search } = query;

  const itemFilter = {};
  if (eggType) {
    itemFilter.eggType = new RegExp(`^${escapeRegex(eggType.trim())}$`, "i");
  }
  if (isActive === "true") itemFilter.isActive = true;
  if (isActive === "false") itemFilter.isActive = false;
  if (lowStockOnly === "true") {
    itemFilter.$expr = { $lte: ["$availableBaseEggs", "$minimumStockBaseEggs"] };
  }
  if (search) {
    const regex = new RegExp(escapeRegex(search.trim()), "i");
    itemFilter.$or = [{ itemName: regex }, { eggType: regex }, { grade: regex }];
  }

  const movementMatch = {
    createdAt: { $gte: range.startUtc, $lt: range.endUtc },
  };
  if (eggType) {
    movementMatch["itemSnapshot.eggType"] = new RegExp(
      `^${escapeRegex(eggType.trim())}$`,
      "i"
    );
  }

  const INVENTORY_SORT_FIELDS = new Set([
    "itemName",
    "totalBaseEggs",
    "availableBaseEggs",
    "reservedBaseEggs",
  ]);
  const sortField = INVENTORY_SORT_FIELDS.has(query.sortBy)
    ? query.sortBy
    : "itemName";
  const sortDir = query.sortOrder === "desc" ? -1 : 1;
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const skip = unpaginatedLimit ? 0 : (page - 1) * limit;
  const effectiveLimit = unpaginatedLimit || limit;

  const [allMatchedForSummary, pagedItems, totalItems, movementAgg] =
    await Promise.all([
      InventoryItem.find(itemFilter)
        .select(
          "eggType totalBaseEggs availableBaseEggs reservedBaseEggs minimumStockBaseEggs isActive"
        )
        .lean(),
      InventoryItem.find(itemFilter)
        .sort({ [sortField]: sortDir, _id: sortDir })
        .skip(skip)
        .limit(effectiveLimit)
        .lean(),
      unpaginatedLimit ? Promise.resolve(0) : InventoryItem.countDocuments(itemFilter),
      InventoryMovement.aggregate([
        { $match: movementMatch },
        {
          $group: {
            _id: "$movementType",
            eventCount: { $sum: 1 },
            totalBaseDelta: { $sum: "$baseQuantityDelta" },
            totalAffectedEggs: {
              $sum: { $ifNull: ["$affectedBaseEggs", "$enteredQuantity"] },
            },
          },
        },
        { $sort: { _id: 1 } },
      ]),
    ]);

  const eggTypeMap = new Map();
  let totalBaseEggs = 0;
  let availableBaseEggs = 0;
  let reservedBaseEggs = 0;
  let lowStockCount = 0;

  for (const item of allMatchedForSummary) {
    totalBaseEggs += item.totalBaseEggs;
    availableBaseEggs += item.availableBaseEggs;
    reservedBaseEggs += item.reservedBaseEggs;
    if (item.availableBaseEggs <= item.minimumStockBaseEggs) lowStockCount += 1;

    const eEntry = eggTypeMap.get(item.eggType) || {
      eggType: item.eggType,
      productCount: 0,
      totalBaseEggs: 0,
      availableBaseEggs: 0,
      reservedBaseEggs: 0,
    };
    eEntry.productCount += 1;
    eEntry.totalBaseEggs += item.totalBaseEggs;
    eEntry.availableBaseEggs += item.availableBaseEggs;
    eEntry.reservedBaseEggs += item.reservedBaseEggs;
    eggTypeMap.set(item.eggType, eEntry);
  }

  const movementSummary = movementAgg.map((m) => ({
    movementType: m._id,
    category: classifyMovementReportCategory(m._id),
    eventCount: m.eventCount,
    totalBaseDelta: m.totalBaseDelta,
    totalAffectedEggs: m.totalAffectedEggs,
  }));

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    stockTotals: {
      productCount: allMatchedForSummary.length,
      totalBaseEggs,
      availableBaseEggs,
      reservedBaseEggs,
      lowStockCount,
    },
    byEggType: Array.from(eggTypeMap.values()),
    movementSummary,
    rows: pagedItems.map((p) => ({
      id: p._id.toString(),
      itemName: p.itemName,
      eggType: p.eggType,
      grade: p.grade || "",
      isActive: Boolean(p.isActive),
      totalBaseEggs: p.totalBaseEggs,
      availableBaseEggs: p.availableBaseEggs,
      reservedBaseEggs: p.reservedBaseEggs,
      minimumStockBaseEggs: p.minimumStockBaseEggs,
      isLowStock: p.availableBaseEggs <= p.minimumStockBaseEggs,
      pricePerEggPaise: p.pricePerEggPaise ?? null,
      packagingConfig: p.packagingConfig,
      availableEquivalent: buildPackagingBreakdown(
        p.availableBaseEggs,
        p.packagingConfig
      ),
      lastMovementAt: p.lastMovementAt || null,
    })),
    pagination: unpaginatedLimit
      ? null
      : {
          page,
          limit,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        },
  };
};

export const getInventoryMovementsReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const {
    inventoryItemId,
    movementType,
    movementCategory,
    actorId,
    orderReference,
    search,
  } = query;

  const match = {
    createdAt: { $gte: range.startUtc, $lt: range.endUtc },
  };
  if (inventoryItemId) match.inventoryItem = toObjectId(inventoryItemId);
  if (actorId) match.performedBy = toObjectId(actorId);
  if (orderReference) {
    match.orderReference = new RegExp(
      `^${escapeRegex(orderReference.trim())}$`,
      "i"
    );
  }

  let allowedTypesByCategory = null;
  if (movementCategory === MOVEMENT_REPORT_CATEGORIES.WRITE_OFF) {
    allowedTypesByCategory = WRITE_OFF_MOVEMENT_TYPES;
  } else if (movementCategory === MOVEMENT_REPORT_CATEGORIES.RESERVATION) {
    allowedTypesByCategory = RESERVATION_MOVEMENT_TYPES;
  } else if (movementCategory === MOVEMENT_REPORT_CATEGORIES.STOCK_MUTATING) {
    allowedTypesByCategory = PHYSICAL_STOCK_MOVEMENT_TYPES;
  }

  if (movementType && allowedTypesByCategory) {
    match.movementType = allowedTypesByCategory.includes(movementType)
      ? movementType
      : { $in: [] };
  } else if (movementType) {
    match.movementType = movementType;
  } else if (allowedTypesByCategory) {
    match.movementType = { $in: allowedTypesByCategory };
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search.trim()), "i");
    match.$or = [
      { deliveryReference: regex },
      { orderReference: regex },
      { reason: regex },
      { operationKey: regex },
      { "itemSnapshot.itemName": regex },
    ];
  }

  const MOVEMENT_SORT_FIELDS = new Set([
    "createdAt",
    "movementType",
    "baseQuantityDelta",
  ]);
  const sortField = MOVEMENT_SORT_FIELDS.has(query.sortBy)
    ? query.sortBy
    : "createdAt";
  const sortDir = query.sortOrder === "asc" ? 1 : -1;
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const skip = unpaginatedLimit ? 0 : (page - 1) * limit;
  const effectiveLimit = unpaginatedLimit || limit;

  const [rows, totalItems, categoryBreakdown] = await Promise.all([
    InventoryMovement.find(match)
      .populate("performedBy", "fullName email role")
      .populate("inventoryItem", "itemName eggType grade")
      .sort({ [sortField]: sortDir, _id: sortDir })
      .skip(skip)
      .limit(effectiveLimit)
      .lean(),
    unpaginatedLimit ? Promise.resolve(0) : InventoryMovement.countDocuments(match),
    InventoryMovement.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$movementType",
          count: { $sum: 1 },
          totalBaseDelta: { $sum: "$baseQuantityDelta" },
          totalAffectedEggs: {
            $sum: { $ifNull: ["$affectedBaseEggs", "$enteredQuantity"] },
          },
        },
      },
    ]),
  ]);

  let stockMutatingCount = 0;
  let reservationCount = 0;
  let writeOffCount = 0;
  let unknownCount = 0;
  for (const b of categoryBreakdown) {
    const cat = classifyMovementReportCategory(b._id);
    if (cat === MOVEMENT_REPORT_CATEGORIES.WRITE_OFF) {
      writeOffCount += b.count;
    } else if (cat === MOVEMENT_REPORT_CATEGORIES.RESERVATION) {
      reservationCount += b.count;
    } else if (cat === MOVEMENT_REPORT_CATEGORIES.STOCK_MUTATING) {
      stockMutatingCount += b.count;
    } else {
      unknownCount += b.count;
    }
  }

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    summary: {
      totalMovements:
        stockMutatingCount + reservationCount + writeOffCount + unknownCount,
      stockMutatingCount,
      reservationCount,
      writeOffCount,
      unknownCount,
      byType: categoryBreakdown.map((b) => ({
        ...b,
        category: classifyMovementReportCategory(b._id),
      })),
    },
    rows: rows.map((m) => {
      const category = classifyMovementReportCategory(m.movementType);
      const isWriteOff = category === MOVEMENT_REPORT_CATEGORIES.WRITE_OFF;
      const isReservation = category === MOVEMENT_REPORT_CATEGORIES.RESERVATION;
      const affectsTotalPhysicalStock =
        category === MOVEMENT_REPORT_CATEGORIES.STOCK_MUTATING;
      return {
        movementId: m._id.toString(),
        movementType: m.movementType,
        movementCategory: category,
        isZeroDeltaWriteOff: isWriteOff,
        isReservationMovement: isReservation,
        affectsTotalPhysicalStock,
        adjustmentDirection: m.adjustmentDirection,
        inventoryItemId: m.inventoryItem?._id?.toString?.() || null,
        itemName:
          m.itemSnapshot?.itemName || m.inventoryItem?.itemName || "Unknown",
        eggType: m.itemSnapshot?.eggType || m.inventoryItem?.eggType || "",
        grade: m.itemSnapshot?.grade || m.inventoryItem?.grade || "",
        enteredQuantity: m.enteredQuantity,
        enteredUnit: m.enteredUnit,
        conversionFactorUsed: m.conversionFactorUsed,
        packagingSnapshot: m.packagingSnapshot || null,
        previousBaseQuantity: m.previousBaseQuantity,
        newBaseQuantity: m.newBaseQuantity,
        baseQuantityDelta: m.baseQuantityDelta,
        affectedBaseEggs:
          m.affectedBaseEggs ?? Math.abs(m.baseQuantityDelta || 0),
        deliveryReference: m.deliveryReference || null,
        orderReference: m.orderReference || null,
        referenceType: m.referenceType,
        actorName: m.performedBy?.fullName || "System",
        actorRole: m.performedBy?.role || "",
        reason: m.reason,
        operationKey: m.operationKey || null,
        createdAt: m.createdAt,
      };
    }),
    pagination: unpaginatedLimit
      ? null
      : {
          page,
          limit,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        },
  };
};

export const getReturnsDiscrepancyReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const {
    shopId,
    deliveryPersonnelId,
    inventoryItemId,
    eggType,
    returnStatus,
    discrepancyType,
    search,
  } = query;

  const match = buildDeliveryBaseMatch({
    shopId,
    deliveryPersonnelId,
    inventoryItemId,
    eggType,
    returnStatus,
    search,
  });
  match.reconciliationStatus = RECONCILIATION_STATUSES.APPROVED;
  match.deliveryStatus = {
    $in: [DELIVERY_STATUSES.RECONCILED, DELIVERY_STATUSES.COMPLETED],
  };
  match.reconciledAt = { $gte: range.startUtc, $lt: range.endUtc };

  const deliveries = await Delivery.aggregate([
    { $match: match },
    lookupDeliveryReconciliationStage(),
    {
      $lookup: {
        from: WarehouseReturn.collection.name,
        localField: "_id",
        foreignField: "delivery",
        as: "_retDoc",
      },
    },
    {
      $lookup: {
        from: InventoryMovement.collection.name,
        let: { delId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$referenceType", "DELIVERY"] },
                  { $eq: ["$referenceId", "$$delId"] },
                  {
                    $in: [
                      "$movementType",
                      [
                        INVENTORY_MOVEMENT_TYPES.RETURN_IN,
                        INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
                        INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF,
                      ],
                    ],
                  },
                ],
              },
            },
          },
          {
            $project: {
              movementType: 1,
              baseQuantityDelta: 1,
              affectedBaseEggs: 1,
              operationKey: 1,
              reason: 1,
              createdAt: 1,
              itemSnapshot: 1,
            },
          },
        ],
        as: "_returnMovements",
      },
    },
    {
      $lookup: {
        from: User.collection.name,
        localField: "assignedDeliveryPersonnel",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1, phone: 1 } }],
        as: "_driver",
      },
    },
  ]);

  let totalShopDamaged = 0;
  let totalWarehouseDamaged = 0;
  let totalDriverShortage = 0;
  let totalWarehouseShortage = 0;
  let totalAuthorizedSurplus = 0;
  let totalFinalMissing = 0;
  let totalSoundReturned = 0;
  let totalApprovedUndelivered = 0;
  let discrepancyDeliveriesCount = 0;
  let surplusDeliveriesCount = 0;

  const rows = [];

  for (const d of deliveries) {
    const rec = d._recDoc?.[0] || null;
    if (!rec || rec.status !== RECONCILIATION_STATUSES.APPROVED) continue;

    const ret = d._retDoc?.[0] || null;
    const isConfirmedReturn = ret?.status === RETURN_STATUSES.CONFIRMED;
    const hasSubmittedReturn = Boolean(ret);

    // Sum per-item filtered cleanly if product/eggType filter active
    const itemMatches = (it) => {
      if (
        inventoryItemId &&
        String(it.inventoryItem) !== String(inventoryItemId)
      ) {
        return false;
      }
      if (
        eggType &&
        String(it.eggTypeSnapshot || "").toLowerCase() !==
          String(eggType).trim().toLowerCase()
      ) {
        return false;
      }
      return true;
    };

    let shopDamagedEggs = 0;
    let approvedUndeliveredEggs = 0;
    for (const ri of rec.items || []) {
      if (!itemMatches(ri)) continue;
      shopDamagedEggs += ri.damagedEggs || 0;
      approvedUndeliveredEggs += ri.undeliveredEggs || 0;
    }

    let driverReturnedEggs = 0;
    let driverShortageEggs = 0;
    let warehouseReceivedEggs = 0;
    let acceptedSoundEggs = 0;
    let warehouseDamagedEggs = 0;
    let warehouseShortageEggs = 0;
    let authorizedSurplusEggs = 0;
    let finalMissingEggs = 0;
    const surplusClassifications = [];

    if (hasSubmittedReturn) {
      for (const wi of ret.items || []) {
        if (!itemMatches(wi)) continue;
        driverReturnedEggs += wi.driverReturnedEggs || 0;
        driverShortageEggs += wi.driverShortageEggs || 0;
        if (isConfirmedReturn) {
          warehouseReceivedEggs += wi.warehouseReceivedEggs || 0;
          acceptedSoundEggs += wi.acceptedSoundEggs || 0;
          warehouseDamagedEggs += wi.rejectedDamagedEggs || 0;
          warehouseShortageEggs += wi.warehouseShortageEggs || 0;
          authorizedSurplusEggs += wi.warehouseSurplusEggs || 0;
          finalMissingEggs += wi.finalMissingEggs || 0;
          if (wi.warehouseSurplusEggs > 0 && wi.surplusClassification) {
            surplusClassifications.push(wi.surplusClassification);
          }
        }
      }
    }

    const totalDamagedEggs = shopDamagedEggs + warehouseDamagedEggs;
    const hasAnyLossOrDiscrepancy =
      totalDamagedEggs > 0 ||
      driverShortageEggs > 0 ||
      warehouseShortageEggs > 0 ||
      authorizedSurplusEggs > 0 ||
      finalMissingEggs > 0;

    if (
      discrepancyType === DISCREPANCY_FILTER_TYPES.DAMAGED &&
      totalDamagedEggs <= 0
    ) {
      continue;
    }
    if (
      discrepancyType === DISCREPANCY_FILTER_TYPES.SHORTAGE &&
      driverShortageEggs <= 0 &&
      warehouseShortageEggs <= 0 &&
      finalMissingEggs <= 0
    ) {
      continue;
    }
    if (
      discrepancyType === DISCREPANCY_FILTER_TYPES.SURPLUS &&
      authorizedSurplusEggs <= 0
    ) {
      continue;
    }
    if (
      discrepancyType === DISCREPANCY_FILTER_TYPES.ANY_DISCREPANCY &&
      !hasAnyLossOrDiscrepancy
    ) {
      continue;
    }

    totalShopDamaged += shopDamagedEggs;
    totalWarehouseDamaged += warehouseDamagedEggs;
    totalDriverShortage += driverShortageEggs;
    totalWarehouseShortage += warehouseShortageEggs;
    totalAuthorizedSurplus += authorizedSurplusEggs;
    totalFinalMissing += finalMissingEggs;
    totalSoundReturned += acceptedSoundEggs;
    totalApprovedUndelivered += approvedUndeliveredEggs;
    if (hasAnyLossOrDiscrepancy) discrepancyDeliveriesCount += 1;
    if (authorizedSurplusEggs > 0) surplusDeliveriesCount += 1;

    rows.push({
      deliveryId: d._id.toString(),
      deliveryReference: d.deliveryReference,
      reconciledAt: d.reconciledAt,
      returnConfirmedAt: d.returnConfirmedAt || null,
      shopName: d.shopSnapshot?.shopName || "—",
      driverName: d._driver?.[0]?.fullName || "Unassigned",
      returnStatus: d.returnStatus,
      varianceType: isConfirmedReturn
        ? ret.totals?.varianceType || "NONE"
        : null,
      approvedUndeliveredEggs,
      driverReturnedEggs: hasSubmittedReturn ? driverReturnedEggs : 0,
      driverShortageEggs: hasSubmittedReturn ? driverShortageEggs : 0,
      warehouseReceivedEggs: isConfirmedReturn ? warehouseReceivedEggs : null,
      acceptedSoundEggs: isConfirmedReturn ? acceptedSoundEggs : 0,
      shopDamagedEggs,
      warehouseDamagedEggs: isConfirmedReturn ? warehouseDamagedEggs : 0,
      totalDamagedEggs,
      warehouseShortageEggs: isConfirmedReturn ? warehouseShortageEggs : 0,
      authorizedSurplusEggs: isConfirmedReturn ? authorizedSurplusEggs : 0,
      surplusClassifications,
      finalMissingEggs: isConfirmedReturn ? finalMissingEggs : 0,
      writeOffMovementsCount: (d._returnMovements || []).filter((m) =>
        WRITE_OFF_MOVEMENT_TYPES.includes(m.movementType)
      ).length,
      returnInMovementsCount: (d._returnMovements || []).filter(
        (m) => m.movementType === INVENTORY_MOVEMENT_TYPES.RETURN_IN
      ).length,
      hasDiscrepancy: hasAnyLossOrDiscrepancy,
    });
  }

  const RETURNS_SORT_FIELDS = new Set([
    "reconciledAt",
    "returnConfirmedAt",
    "deliveryReference",
    "totalDamagedEggs",
    "finalMissingEggs",
  ]);
  const sortField = RETURNS_SORT_FIELDS.has(query.sortBy)
    ? query.sortBy
    : "reconciledAt";
  const mult = query.sortOrder === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const va = a[sortField] ?? 0;
    const vb = b[sortField] ?? 0;
    return va < vb ? -1 * mult : va > vb ? 1 * mult : 0;
  });

  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const totalItems = rows.length;
  const pagedRows = unpaginatedLimit
    ? rows.slice(0, unpaginatedLimit)
    : rows.slice((page - 1) * limit, page * limit);

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    summary: {
      totalApprovedUndelivered,
      totalSoundReturned,
      totalShopDamaged,
      totalWarehouseDamaged,
      totalDamagedEggs: totalShopDamaged + totalWarehouseDamaged,
      totalDriverShortage,
      totalWarehouseShortage,
      totalAuthorizedSurplus,
      totalFinalMissing,
      discrepancyDeliveriesCount,
      surplusDeliveriesCount,
    },
    rows: pagedRows,
    pagination: unpaginatedLimit
      ? null
      : {
          page,
          limit,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        },
  };
};

export const getShopPerformanceReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const { search, status, outstandingOnly } = query;

  const shopFilter = {};
  if (status === "ACTIVE" || status === "INACTIVE") {
    shopFilter.status = status;
  }
  if (search) {
    const regex = new RegExp(escapeRegex(search.trim()), "i");
    shopFilter.$or = [{ shopName: regex }, { city: regex }, { phone: regex }];
  }

  const [shops, allShopStatuses, deliveries] = await Promise.all([
    Shop.find(shopFilter).select("shopName ownerName city phone status").lean(),
    Shop.find({}).select("_id status").lean(),
    Delivery.aggregate([
      {
        $match: {
          createdAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      lookupDeliveryReconciliationStage(),
      lookupDeliveryPaymentSummaryStage(),
      {
        $lookup: {
          from: WarehouseReturn.collection.name,
          localField: "_id",
          foreignField: "delivery",
          pipeline: [{ $project: { status: 1, totals: 1 } }],
          as: "_retDoc",
        },
      },
      {
        $addFields: {
          recDoc: { $arrayElemAt: ["$_recDoc", 0] },
          payAgg: { $arrayElemAt: ["$_paymentAgg", 0] },
          retDoc: { $arrayElemAt: ["$_retDoc", 0] },
        },
      },
    ]),
  ]);

  const existingShopStatusMap = new Map(
    allShopStatuses.map((s) => [s._id.toString(), s.status])
  );
  const byShopMap = new Map();

  for (const s of shops) {
    byShopMap.set(s._id.toString(), {
      shopId: s._id.toString(),
      shopName: s.shopName,
      ownerName: s.ownerName || "",
      city: s.city || "",
      phone: s.phone || "",
      status: s.status,
      totalDeliveries: 0,
      completedDeliveries: 0,
      totalDeliveredEggs: 0,
      totalBillablePaise: 0,
      totalVerifiedPaidPaise: 0,
      pendingVerificationPaise: 0,
      outstandingPaise: 0,
      shopDamagedEggs: 0,
      warehouseDamagedEggs: 0,
      returnedSoundEggs: 0,
      finalMissingEggs: 0,
      creditClosureCount: 0,
      creditClosureOutstandingPaise: 0,
      unpricedLegacyCount: 0,
      lastDeliveryDate: null,
    });
  }

  const searchLower = search ? search.trim().toLowerCase() : "";

  for (const d of deliveries) {
    const sId = d.shop?.toString?.() || "unknown";
    let entry = byShopMap.get(sId);

    // Exclude deliveries belonging to live shops filtered out by `status` (e.g., ACTIVE excluded when status=INACTIVE)
    if (!entry) {
      const actualStatus = existingShopStatusMap.get(sId);
      if (actualStatus) {
        continue;
      }
      if (status === "ACTIVE" || status === "INACTIVE") {
        continue;
      }
      const snapName = d.shopSnapshot?.shopName || "Historical Shop";
      const snapCity = d.shopSnapshot?.city || "";
      const snapPhone = d.shopSnapshot?.phone || "";
      if (
        searchLower &&
        !snapName.toLowerCase().includes(searchLower) &&
        !snapCity.toLowerCase().includes(searchLower) &&
        !snapPhone.toLowerCase().includes(searchLower)
      ) {
        continue;
      }
      entry = {
        shopId: sId,
        shopName: snapName,
        ownerName: d.shopSnapshot?.ownerName || "",
        city: snapCity,
        phone: snapPhone,
        status: "HISTORICAL",
        totalDeliveries: 0,
        completedDeliveries: 0,
        totalDeliveredEggs: 0,
        totalBillablePaise: 0,
        totalVerifiedPaidPaise: 0,
        pendingVerificationPaise: 0,
        outstandingPaise: 0,
        shopDamagedEggs: 0,
        warehouseDamagedEggs: 0,
        returnedSoundEggs: 0,
        finalMissingEggs: 0,
        creditClosureCount: 0,
        creditClosureOutstandingPaise: 0,
        unpricedLegacyCount: 0,
        lastDeliveryDate: null,
      };
      byShopMap.set(sId, entry);
    }

    entry.totalDeliveries += 1;
    if (d.deliveryStatus === DELIVERY_STATUSES.COMPLETED) {
      entry.completedDeliveries += 1;
    }

    if (
      !entry.lastDeliveryDate ||
      new Date(d.createdAt) > new Date(entry.lastDeliveryDate)
    ) {
      entry.lastDeliveryDate = d.createdAt;
    }

    const isApprovedRec =
      d.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
      d.recDoc?.status === RECONCILIATION_STATUSES.APPROVED;

    if (isApprovedRec) {
      entry.totalDeliveredEggs += d.recDoc.totals?.deliveredEggs || 0;
      entry.shopDamagedEggs += d.recDoc.totals?.damagedEggs || 0;

      const billing = computeDeliveryApprovedBillable(
        d.items,
        d.recDoc?.items || []
      );
      const verifiedPaid = d.payAgg?.verifiedPaidPaise || 0;
      const pendingPaid = d.payAgg?.pendingVerificationPaise || 0;
      entry.totalVerifiedPaidPaise += verifiedPaid;
      entry.pendingVerificationPaise += pendingPaid;

      if (billing.billablePaise !== null) {
        entry.totalBillablePaise += billing.billablePaise;
        const out = Math.max(0, billing.billablePaise - verifiedPaid);
        entry.outstandingPaise += out;
        if (d.creditClosure?.authorized) {
          entry.creditClosureCount += 1;
          entry.creditClosureOutstandingPaise += out;
        }
      } else {
        entry.unpricedLegacyCount += 1;
      }
    }

    if (d.retDoc?.status === RETURN_STATUSES.CONFIRMED) {
      entry.returnedSoundEggs += d.retDoc.totals?.acceptedSoundEggs || 0;
      entry.warehouseDamagedEggs += d.retDoc.totals?.rejectedDamagedEggs || 0;
      entry.finalMissingEggs += d.retDoc.totals?.finalMissingEggs || 0;
    }
  }

  let rows = Array.from(byShopMap.values());
  if (outstandingOnly === "true") {
    rows = rows.filter((r) => r.outstandingPaise > 0);
  }

  const SHOP_SORT_FIELDS = new Set([
    "totalBillablePaise",
    "totalVerifiedPaidPaise",
    "outstandingPaise",
    "totalDeliveries",
    "totalDeliveredEggs",
    "shopName",
  ]);
  const sortField = SHOP_SORT_FIELDS.has(query.sortBy)
    ? query.sortBy
    : "totalBillablePaise";
  const mult = query.sortOrder === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const va = a[sortField] ?? "";
    const vb = b[sortField] ?? "";
    return va < vb ? -1 * mult : va > vb ? 1 * mult : 0;
  });

  const summary = rows.reduce(
    (acc, r) => ({
      totalShops: acc.totalShops + 1,
      totalDeliveries: acc.totalDeliveries + r.totalDeliveries,
      totalDeliveredEggs: acc.totalDeliveredEggs + r.totalDeliveredEggs,
      totalBillablePaise: acc.totalBillablePaise + r.totalBillablePaise,
      totalVerifiedPaidPaise:
        acc.totalVerifiedPaidPaise + r.totalVerifiedPaidPaise,
      totalOutstandingPaise: acc.totalOutstandingPaise + r.outstandingPaise,
    }),
    {
      totalShops: 0,
      totalDeliveries: 0,
      totalDeliveredEggs: 0,
      totalBillablePaise: 0,
      totalVerifiedPaidPaise: 0,
      totalOutstandingPaise: 0,
    }
  );

  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const totalItems = rows.length;
  const pagedRows = unpaginatedLimit
    ? rows.slice(0, unpaginatedLimit)
    : rows.slice((page - 1) * limit, page * limit);

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    summary,
    rows: pagedRows,
    pagination: unpaginatedLimit
      ? null
      : {
          page,
          limit,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        },
  };
};

export const getPersonnelPerformanceReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const { deliveryPersonnelId, accountStatus, search } = query;

  const driverFilter = { role: ROLES.DELIVERY_PERSONNEL };
  if (deliveryPersonnelId) driverFilter._id = toObjectId(deliveryPersonnelId);
  if (accountStatus && accountStatus !== "ALL") {
    driverFilter.accountStatus = accountStatus;
  }
  if (search) {
    const regex = new RegExp(escapeRegex(search.trim()), "i");
    driverFilter.$or = [{ fullName: regex }, { email: regex }, { phone: regex }];
  }

  const deliveryDateMatch = {
    createdAt: { $gte: range.startUtc, $lt: range.endUtc },
  };
  if (deliveryPersonnelId) {
    const drvObjId = toObjectId(deliveryPersonnelId);
    deliveryDateMatch.$or = [
      { assignedDeliveryPersonnel: drvObjId },
      { "assignmentHistory.deliveryPersonnel": drvObjId },
    ];
  }

  const [drivers, deliveries] = await Promise.all([
    User.find(driverFilter)
      .select("fullName email phone accountStatus availabilityStatus")
      .lean(),
    Delivery.aggregate([
      { $match: deliveryDateMatch },
      lookupDeliveryReconciliationStage(),
      {
        $lookup: {
          from: WarehouseReturn.collection.name,
          localField: "_id",
          foreignField: "delivery",
          pipeline: [{ $project: { status: 1, totals: 1 } }],
          as: "_retDoc",
        },
      },
      {
        $addFields: {
          recDoc: { $arrayElemAt: ["$_recDoc", 0] },
          retDoc: { $arrayElemAt: ["$_retDoc", 0] },
        },
      },
    ]),
  ]);

  const byDriverMap = new Map();
  for (const u of drivers) {
    byDriverMap.set(u._id.toString(), {
      personnelId: u._id.toString(),
      fullName: u.fullName,
      email: u.email || "",
      phone: u.phone || "",
      accountStatus: u.accountStatus,
      availabilityStatus: u.availabilityStatus,
      totalAssignedCycles: 0,
      acceptedCycles: 0,
      rejectedCycles: 0,
      expiredCycles: 0,
      totalAssigned: 0,
      dispatchedDeliveries: 0,
      completedDeliveries: 0,
      totalDispatchedEggs: 0,
      totalDeliveredEggs: 0,
      totalReturnedSoundEggs: 0,
      shopDamagedEggsReported: 0,
      warehouseDamagedEggs: 0,
      driverShortageEggs: 0,
      warehouseShortageEggs: 0,
      authorizedSurplusEggs: 0,
      finalMissingEggs: 0,
      discrepancyCount: 0,
      _completionMinutesSum: 0,
      completionSampleCount: 0,
      completionExcludedCount: 0,
      _recDelayMinutesSum: 0,
      reconciliationSampleCount: 0,
      reconciliationExcludedCount: 0,
    });
  }

  const DISPATCHED_SET = new Set([
    DELIVERY_STATUSES.DISPATCHED,
    DELIVERY_STATUSES.IN_TRANSIT,
    DELIVERY_STATUSES.REACHED_SHOP,
    DELIVERY_STATUSES.RECONCILED,
    DELIVERY_STATUSES.COMPLETED,
  ]);

  for (const d of deliveries) {
    // 1. Cycle-accurate assignment history metrics across reassignments
    for (const h of d.assignmentHistory || []) {
      const drvKey = h.deliveryPersonnel?.toString?.();
      const drvEntry = byDriverMap.get(drvKey);
      if (!drvEntry) continue;
      drvEntry.totalAssignedCycles += 1;
      if (h.outcome === ASSIGNMENT_HISTORY_OUTCOMES.ACCEPTED) {
        drvEntry.acceptedCycles += 1;
      } else if (h.outcome === ASSIGNMENT_HISTORY_OUTCOMES.REJECTED) {
        drvEntry.rejectedCycles += 1;
      } else if (h.outcome === ASSIGNMENT_HISTORY_OUTCOMES.EXPIRED) {
        drvEntry.expiredCycles += 1;
      }
    }

    // 2. Execution metrics on the currently assigned delivery personnel
    const assignedId = d.assignedDeliveryPersonnel?.toString?.();
    const entry = assignedId ? byDriverMap.get(assignedId) : null;
    if (!entry) continue;

    entry.totalAssigned += 1;

    if (DISPATCHED_SET.has(d.deliveryStatus)) {
      entry.dispatchedDeliveries += 1;
      const dispatchedQty =
        d.recDoc?.totals?.dispatchedEggs ??
        (d.items || []).reduce((s, it) => s + (it.dispatchedEggs || 0), 0);
      entry.totalDispatchedEggs += dispatchedQty;
    }

    if (d.deliveryStatus === DELIVERY_STATUSES.COMPLETED) {
      entry.completedDeliveries += 1;
      if (
        d.dispatchedAt &&
        d.completedAt &&
        new Date(d.completedAt).getTime() >= new Date(d.dispatchedAt).getTime()
      ) {
        const diffMins =
          (new Date(d.completedAt).getTime() -
            new Date(d.dispatchedAt).getTime()) /
          60000;
        entry._completionMinutesSum += diffMins;
        entry.completionSampleCount += 1;
      } else {
        entry.completionExcludedCount += 1;
      }
    }

    if (
      d.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
      d.recDoc?.status === RECONCILIATION_STATUSES.APPROVED
    ) {
      entry.totalDeliveredEggs += d.recDoc.totals?.deliveredEggs || 0;
      entry.shopDamagedEggsReported += d.recDoc.totals?.damagedEggs || 0;

      const recSubmitAt =
        d.recDoc.originalSubmittedAt || d.reconciliationSubmittedAt;
      if (
        d.reachedShopAt &&
        recSubmitAt &&
        new Date(recSubmitAt).getTime() >= new Date(d.reachedShopAt).getTime()
      ) {
        const delayMins =
          (new Date(recSubmitAt).getTime() -
            new Date(d.reachedShopAt).getTime()) /
          60000;
        entry._recDelayMinutesSum += delayMins;
        entry.reconciliationSampleCount += 1;
      } else {
        entry.reconciliationExcludedCount += 1;
      }
    }

    if (d.retDoc?.status === RETURN_STATUSES.CONFIRMED) {
      const t = d.retDoc.totals || {};
      entry.totalReturnedSoundEggs += t.acceptedSoundEggs || 0;
      entry.warehouseDamagedEggs += t.rejectedDamagedEggs || 0;
      entry.driverShortageEggs += t.driverShortageEggs || 0;
      entry.warehouseShortageEggs += t.warehouseShortageEggs || 0;
      entry.authorizedSurplusEggs += t.warehouseSurplusEggs || 0;
      entry.finalMissingEggs += t.finalMissingEggs || 0;
      if (
        (t.rejectedDamagedEggs || 0) > 0 ||
        (t.warehouseShortageEggs || 0) > 0 ||
        (t.warehouseSurplusEggs || 0) > 0 ||
        (t.finalMissingEggs || 0) > 0
      ) {
        entry.discrepancyCount += 1;
      }
    }
  }

  const rows = Array.from(byDriverMap.values()).map((r) => {
    const avgCompletionMinutes =
      r.completionSampleCount > 0
        ? Number((r._completionMinutesSum / r.completionSampleCount).toFixed(1))
        : null;
    const avgReconciliationDelayMinutes =
      r.reconciliationSampleCount > 0
        ? Number(
            (r._recDelayMinutesSum / r.reconciliationSampleCount).toFixed(1)
          )
        : null;

    const clean = { ...r };
    delete clean._completionMinutesSum;
    delete clean._recDelayMinutesSum;
    clean.avgCompletionMinutes = avgCompletionMinutes;
    clean.avgReconciliationDelayMinutes = avgReconciliationDelayMinutes;
    return clean;
  });

  const PERSONNEL_SORT_FIELDS = new Set([
    "totalAssigned",
    "completedDeliveries",
    "totalDispatchedEggs",
    "totalDeliveredEggs",
    "fullName",
  ]);
  const sortField = PERSONNEL_SORT_FIELDS.has(query.sortBy)
    ? query.sortBy
    : "totalAssigned";
  const mult = query.sortOrder === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const va = a[sortField] ?? "";
    const vb = b[sortField] ?? "";
    return va < vb ? -1 * mult : va > vb ? 1 * mult : 0;
  });

  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const totalItems = rows.length;
  const pagedRows = unpaginatedLimit
    ? rows.slice(0, unpaginatedLimit)
    : rows.slice((page - 1) * limit, page * limit);

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    methodologyNote:
      "Operational quantities distinguish driver-declared figures from warehouse-confirmed counts without culpability attribution or rankings. Incomplete or missing timestamps are excluded from timing averages.",
    rows: pagedRows,
    pagination: unpaginatedLimit
      ? null
      : {
          page,
          limit,
          totalItems,
          totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        },
  };
};
