import {
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  DELIVERY_STATUS_LIST,
  PAYMENT_METHODS,
  PAYMENT_VERIFICATION_STATUSES,
  PRICE_SOURCES,
  RECONCILIATION_STATUSES,
  RETURN_STATUSES,
} from "../constants/delivery.js";
import { WRITE_OFF_MOVEMENT_TYPES } from "../constants/inventory.js";
import { SALES_GRANULARITIES } from "../constants/reports.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import InventoryItem from "../models/InventoryItem.js";
import InventoryMovement from "../models/InventoryMovement.js";
import PaymentRecord from "../models/PaymentRecord.js";
import Shop from "../models/Shop.js";
import User from "../models/User.js";
import WarehouseReturn from "../models/WarehouseReturn.js";
import { escapeRegex } from "../utils/duration.js";
import { enumerateIstDays } from "../utils/reportingDate.js";
import {
  buildDateWindowFromQuery,
  buildDeliveryBaseMatch,
  buildScopedApprovedDeliveriesWithItems,
  computeDeliveryApprovedBillable,
  deriveAuthoritativePaymentStatus,
  istDateBucketExpr,
  lookupDeliveryPaymentSummaryStage,
  lookupDeliveryReconciliationStage,
  toObjectId,
} from "./reportQueryHelpers.js";

const ACTIVE_AWAITING_RECONCILIATION_STATUSES = [
  RECONCILIATION_STATUSES.NOT_SUBMITTED,
  RECONCILIATION_STATUSES.SUBMITTED,
  RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION,
  RECONCILIATION_STATUSES.RESUBMITTED,
];

const ACTIVE_AWAITING_RETURN_STATUSES = [
  RETURN_STATUSES.PENDING_RETURN,
  RETURN_STATUSES.SUBMITTED,
  RETURN_STATUSES.RETURNED_FOR_CORRECTION,
  RETURN_STATUSES.RESUBMITTED,
];

const DISPATCHED_LIFECYCLE_STATUSES = [
  DELIVERY_STATUSES.DISPATCHED,
  DELIVERY_STATUSES.IN_TRANSIT,
  DELIVERY_STATUSES.REACHED_SHOP,
  DELIVERY_STATUSES.RECONCILED,
  DELIVERY_STATUSES.COMPLETED,
];

const buildFilterOptions = async () => {
  const [shops, drivers, products] = await Promise.all([
    Shop.find({})
      .select("shopName city status")
      .sort({ shopName: 1 })
      .limit(500)
      .lean(),
    User.find({ role: "DELIVERY_PERSONNEL" })
      .select("fullName phone accountStatus")
      .sort({ fullName: 1 })
      .limit(500)
      .lean(),
    InventoryItem.find({})
      .select("itemName eggType grade isActive")
      .sort({ itemName: 1 })
      .limit(500)
      .lean(),
  ]);

  const eggTypes = Array.from(
    new Set(products.map((p) => p.eggType).filter(Boolean))
  ).sort();

  return {
    shops: shops.map((s) => ({
      id: s._id.toString(),
      shopName: s.shopName,
      city: s.city || "",
      status: s.status,
    })),
    drivers: drivers.map((u) => ({
      id: u._id.toString(),
      fullName: u.fullName,
      phone: u.phone || "",
      accountStatus: u.accountStatus,
    })),
    products: products.map((p) => ({
      id: p._id.toString(),
      itemName: p.itemName,
      eggType: p.eggType,
      grade: p.grade || "",
      isActive: Boolean(p.isActive),
    })),
    eggTypes,
  };
};

const matchesItemFilter = (item, inventoryItemId, eggType) => {
  if (inventoryItemId && String(item.inventoryItem) !== String(inventoryItemId)) {
    return false;
  }
  if (
    eggType &&
    String(item.eggTypeSnapshot || "").toLowerCase() !==
      String(eggType).trim().toLowerCase()
  ) {
    return false;
  }
  return true;
};

/**
 * Computes Decision 4 event-reconstructed historical receivables trend in Asia/Kolkata buckets.
 * Opening balance = sum(billable reviewedAt < startUtc) - sum(VERIFIED verifiedAt < startUtc).
 */
const buildReconstructedReceivablesTrend = async (range, filters) => {
  const { shopId, deliveryPersonnelId, inventoryItemId, eggType } = filters;

  const [beforeDeliveries, inPeriodDeliveries, scopedPaymentIds] =
    await Promise.all([
      buildScopedApprovedDeliveriesWithItems(filters, {
        beforeDateUtc: range.startUtc,
      }),
      buildScopedApprovedDeliveriesWithItems(filters, { range }),
      (async () => {
        if (!inventoryItemId && !eggType && !filters.deliveryStatus && !filters.paymentStatus) {
          return null;
        }
        const delMatch = buildDeliveryBaseMatch({
          shopId,
          deliveryPersonnelId,
          inventoryItemId,
          eggType,
          deliveryStatus: filters.deliveryStatus,
          paymentStatus: filters.paymentStatus,
        });
        delMatch.reconciliationStatus = RECONCILIATION_STATUSES.APPROVED;
        const rows = await Delivery.find(delMatch).select("_id").lean();
        return rows.map((r) => r._id);
      })(),
    ]);

  // Identify priced approved deliveries so unpriced legacy deliveries never distort receivables math.
  let billableBeforePaise = 0;
  let unpricedLegacyBeforeCount = 0;
  for (const d of beforeDeliveries) {
    const calc = computeDeliveryApprovedBillable(d.items, d.recDoc?.items || [], {
      inventoryItemId,
      eggType,
    });
    if (calc.matchedBillablePaise !== null) {
      billableBeforePaise += calc.matchedBillablePaise;
    } else if (!calc.allPriced) {
      unpricedLegacyBeforeCount += 1;
    }
  }

  const billableByDay = new Map();
  let billableInPeriodPaise = 0;
  let unpricedInPeriodCount = 0;

  for (const d of inPeriodDeliveries) {
    const calc = computeDeliveryApprovedBillable(d.items, d.recDoc?.items || [], {
      inventoryItemId,
      eggType,
    });
    if (calc.matchedBillablePaise !== null) {
      billableInPeriodPaise += calc.matchedBillablePaise;
      const dayKey = istDateBucketExprStr(d.recDoc?.reviewedAt || d.reconciledAt);
      billableByDay.set(
        dayKey,
        (billableByDay.get(dayKey) || 0) + calc.matchedBillablePaise
      );
    } else if (!calc.allPriced) {
      unpricedInPeriodCount += 1;
    }
  }

  const paymentBaseMatch = {
    verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
  };
  if (shopId) paymentBaseMatch.shop = toObjectId(shopId);
  if (deliveryPersonnelId) {
    paymentBaseMatch.assignedDeliveryPersonnel = toObjectId(deliveryPersonnelId);
  }
  if (scopedPaymentIds !== null) {
    paymentBaseMatch.delivery = { $in: scopedPaymentIds };
  }

  const [paidBeforeAgg, paidInPeriodAgg] = await Promise.all([
    PaymentRecord.aggregate([
      {
        $match: {
          ...paymentBaseMatch,
          verifiedAt: { $lt: range.startUtc },
        },
      },
      { $group: { _id: null, total: { $sum: "$amountPaise" } } },
    ]),
    PaymentRecord.aggregate([
      {
        $match: {
          ...paymentBaseMatch,
          verifiedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $group: {
          _id: istDateBucketExpr("$verifiedAt", "%Y-%m-%d"),
          total: { $sum: "$amountPaise" },
        },
      },
    ]),
  ]);

  const verifiedBeforePaise = paidBeforeAgg[0]?.total || 0;
  const openingOutstandingPaise = Math.max(
    0,
    billableBeforePaise - verifiedBeforePaise
  );

  const paidByDay = new Map(paidInPeriodAgg.map((r) => [r._id, r.total]));
  const totalPaidInPeriodPaise = paidInPeriodAgg.reduce(
    (sum, r) => sum + r.total,
    0
  );

  const hasActivity =
    openingOutstandingPaise > 0 ||
    billableInPeriodPaise > 0 ||
    totalPaidInPeriodPaise > 0;

  if (!hasActivity) {
    return {
      isReconstructedHistoricalSeries: true,
      openingOutstandingPaise: 0,
      closingOutstandingPaise: 0,
      unpricedLegacyCount: unpricedLegacyBeforeCount + unpricedInPeriodCount,
      productFilterNotice:
        inventoryItemId || eggType
          ? "Payments are recorded per delivery rather than per egg SKU; collections shown include verified payments on deliveries containing the selected product."
          : null,
      series: [],
    };
  }

  const days = enumerateIstDays(range.startDate, range.endDate);
  let running = openingOutstandingPaise;
  const series = days.map((date) => {
    const billableAddedPaise = billableByDay.get(date) || 0;
    const verifiedCollectedPaise = paidByDay.get(date) || 0;
    running = Math.max(0, running + billableAddedPaise - verifiedCollectedPaise);
    return {
      date,
      billableAddedPaise,
      verifiedCollectedPaise,
      runningOutstandingPaise: running,
    };
  });

  return {
    isReconstructedHistoricalSeries: true,
    openingOutstandingPaise,
    closingOutstandingPaise: running,
    unpricedLegacyCount: unpricedLegacyBeforeCount + unpricedInPeriodCount,
    productFilterNotice:
      inventoryItemId || eggType
        ? "Payments are recorded per delivery rather than per egg SKU; collections shown include verified payments on deliveries containing the selected product."
        : null,
    series,
  };
};

// Local deterministic IST YYYY-MM-DD formatter matching reportingDate helper
const istDateBucketExprStr = (dateVal) => {
  const shifted = new Date(new Date(dateVal).getTime() + (5 * 60 + 30) * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

export const getAnalyticsDashboardReport = async (query) => {
  const range = buildDateWindowFromQuery(query);
  const {
    shopId,
    deliveryPersonnelId,
    inventoryItemId,
    eggType,
    deliveryStatus,
    paymentStatus,
  } = query;

  const baseEntityMatch = buildDeliveryBaseMatch({
    shopId,
    deliveryPersonnelId,
    inventoryItemId,
    eggType,
    deliveryStatus,
    paymentStatus,
  });

  const hasDeliveryItemFilter = Boolean(inventoryItemId || eggType);
  const scopedPaymentDeliveryIds =
    hasDeliveryItemFilter || deliveryStatus || paymentStatus
      ? (
          await Delivery.find(baseEntityMatch).select("_id").lean()
        ).map((d) => d._id)
      : null;

  const paymentScopeMatch = {};
  if (shopId) paymentScopeMatch.shop = toObjectId(shopId);
  if (deliveryPersonnelId) {
    paymentScopeMatch.assignedDeliveryPersonnel = toObjectId(deliveryPersonnelId);
  }
  if (scopedPaymentDeliveryIds !== null) {
    paymentScopeMatch.delivery = { $in: scopedPaymentDeliveryIds };
  }

  const movementMatch = {
    createdAt: { $gte: range.startUtc, $lt: range.endUtc },
  };
  if (inventoryItemId) {
    movementMatch.inventoryItem = toObjectId(inventoryItemId);
  }
  if (eggType) {
    movementMatch["itemSnapshot.eggType"] = new RegExp(
      `^${escapeRegex(eggType.trim())}$`,
      "i"
    );
  }

  const [
    createdInPeriodDocs,
    dispatchedInPeriodDocs,
    completedCount,
    inTransitCount,
    awaitingReconciliationCount,
    awaitingWarehouseReturnCount,
    approvedRecsInPeriod,
    confirmedReturnsInPeriod,
    verifiedCollectionsByDayMethod,
    pendingPaymentAgg,
    liveReceivablesDocs,
    movementDistAgg,
    receivablesTrend,
    filterOptions,
  ] = await Promise.all([
    Delivery.find({
      ...baseEntityMatch,
      createdAt: { $gte: range.startUtc, $lt: range.endUtc },
    })
      .select("deliveryStatus createdAt")
      .lean(),
    Delivery.find({
      ...baseEntityMatch,
      dispatchedAt: { $gte: range.startUtc, $lt: range.endUtc },
      deliveryStatus: { $in: DISPATCHED_LIFECYCLE_STATUSES },
    })
      .select("dispatchedAt items")
      .lean(),
    Delivery.countDocuments({
      ...baseEntityMatch,
      deliveryStatus: DELIVERY_STATUSES.COMPLETED,
      completedAt: { $gte: range.startUtc, $lt: range.endUtc },
    }),
    Delivery.countDocuments({
      ...baseEntityMatch,
      deliveryStatus: DELIVERY_STATUSES.IN_TRANSIT,
    }),
    Delivery.countDocuments({
      ...baseEntityMatch,
      deliveryStatus: DELIVERY_STATUSES.REACHED_SHOP,
      reconciliationStatus: { $in: ACTIVE_AWAITING_RECONCILIATION_STATUSES },
    }),
    Delivery.countDocuments({
      ...baseEntityMatch,
      deliveryStatus: DELIVERY_STATUSES.RECONCILED,
      reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
      returnStatus: { $in: ACTIVE_AWAITING_RETURN_STATUSES },
    }),
    Delivery.aggregate([
      {
        $match: {
          ...baseEntityMatch,
          reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
          reconciledAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      lookupDeliveryReconciliationStage(),
      {
        $addFields: { recDoc: { $arrayElemAt: ["$_recDoc", 0] } },
      },
      {
        $match: { "recDoc.status": RECONCILIATION_STATUSES.APPROVED },
      },
      {
        $project: {
          reconciledAt: 1,
          "recDoc.reviewedAt": 1,
          "recDoc.items": 1,
          "recDoc.totals": 1,
        },
      },
    ]),
    Delivery.aggregate([
      {
        $match: {
          ...baseEntityMatch,
          returnStatus: RETURN_STATUSES.CONFIRMED,
          returnConfirmedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $lookup: {
          from: WarehouseReturn.collection.name,
          localField: "_id",
          foreignField: "delivery",
          as: "_retDoc",
        },
      },
      {
        $addFields: { retDoc: { $arrayElemAt: ["$_retDoc", 0] } },
      },
      {
        $match: { "retDoc.status": RETURN_STATUSES.CONFIRMED },
      },
      {
        $project: {
          returnConfirmedAt: 1,
          "retDoc.inspectedAt": 1,
          "retDoc.items": 1,
          "retDoc.totals": 1,
        },
      },
    ]),
    PaymentRecord.aggregate([
      {
        $match: {
          ...paymentScopeMatch,
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
          verifiedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $group: {
          _id: {
            date: istDateBucketExpr("$verifiedAt", "%Y-%m-%d"),
            method: "$paymentMethod",
          },
          amountPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
      { $sort: { "_id.date": 1 } },
    ]),
    PaymentRecord.aggregate([
      {
        $match: {
          ...paymentScopeMatch,
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
        },
      },
      {
        $group: {
          _id: null,
          amountPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
    ]),
    buildScopedApprovedDeliveriesWithItems({
      shopId,
      deliveryPersonnelId,
      inventoryItemId,
      eggType,
      deliveryStatus,
      paymentStatus,
    }),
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
      { $sort: { eventCount: -1 } },
    ]),
    buildReconstructedReceivablesTrend(range, {
      shopId,
      deliveryPersonnelId,
      inventoryItemId,
      eggType,
      deliveryStatus,
      paymentStatus,
    }),
    buildFilterOptions(),
  ]);

  // Delivery status distribution + created daily volume
  const statusMap = new Map(DELIVERY_STATUS_LIST.map((s) => [s, 0]));
  const volumeByDay = new Map();

  for (const doc of createdInPeriodDocs) {
    statusMap.set(doc.deliveryStatus, (statusMap.get(doc.deliveryStatus) || 0) + 1);
    const dayKey = istDateBucketExprStr(doc.createdAt);
    const cur = volumeByDay.get(dayKey) || {
      date: dayKey,
      created: 0,
      dispatched: 0,
      completed: 0,
    };
    cur.created += 1;
    volumeByDay.set(dayKey, cur);
  }

  let totalDispatchedEggs = 0;
  const eggsByDay = new Map();
  for (const doc of dispatchedInPeriodDocs) {
    const dayKey = istDateBucketExprStr(doc.dispatchedAt);
    const matchingEggs = (doc.items || [])
      .filter((it) => matchesItemFilter(it, inventoryItemId, eggType))
      .reduce((sum, it) => sum + (it.dispatchedEggs || 0), 0);
    totalDispatchedEggs += matchingEggs;

    const vCur = volumeByDay.get(dayKey) || {
      date: dayKey,
      created: 0,
      dispatched: 0,
      completed: 0,
    };
    vCur.dispatched += 1;
    volumeByDay.set(dayKey, vCur);

    const eCur = eggsByDay.get(dayKey) || {
      date: dayKey,
      dispatchedEggs: 0,
      deliveredEggs: 0,
    };
    eCur.dispatchedEggs += matchingEggs;
    eggsByDay.set(dayKey, eCur);
  }

  // Completed volume by completedAt inside period
  const completedDailyAgg = await Delivery.aggregate([
    {
      $match: {
        ...baseEntityMatch,
        deliveryStatus: DELIVERY_STATUSES.COMPLETED,
        completedAt: { $gte: range.startUtc, $lt: range.endUtc },
      },
    },
    {
      $group: {
        _id: istDateBucketExpr("$completedAt", "%Y-%m-%d"),
        count: { $sum: 1 },
      },
    },
  ]);
  for (const c of completedDailyAgg) {
    const cur = volumeByDay.get(c._id) || {
      date: c._id,
      created: 0,
      dispatched: 0,
      completed: 0,
    };
    cur.completed += c.count;
    volumeByDay.set(c._id, cur);
  }

  // Approved delivered eggs & shop-reconciled damaged eggs + loss trend
  let totalApprovedDeliveredEggs = 0;
  let shopReconciledDamagedEggs = 0;
  const lossByDay = new Map();

  for (const row of approvedRecsInPeriod) {
    const dayKey = istDateBucketExprStr(
      row.recDoc?.reviewedAt || row.reconciledAt
    );
    let deliveredForRow = 0;
    let damagedForRow = 0;
    for (const rItem of row.recDoc?.items || []) {
      if (!matchesItemFilter(rItem, inventoryItemId, eggType)) continue;
      deliveredForRow += rItem.deliveredEggs || 0;
      damagedForRow += rItem.damagedEggs || 0;
    }
    totalApprovedDeliveredEggs += deliveredForRow;
    shopReconciledDamagedEggs += damagedForRow;

    const eCur = eggsByDay.get(dayKey) || {
      date: dayKey,
      dispatchedEggs: 0,
      deliveredEggs: 0,
    };
    eCur.deliveredEggs += deliveredForRow;
    eggsByDay.set(dayKey, eCur);

    const lCur = lossByDay.get(dayKey) || {
      date: dayKey,
      shopDamagedEggs: 0,
      warehouseDamagedEggs: 0,
      missingEggs: 0,
      surplusEggs: 0,
    };
    lCur.shopDamagedEggs += damagedForRow;
    lossByDay.set(dayKey, lCur);
  }

  // Warehouse returns confirmed: sound returned, dock damaged, missing, surplus
  let totalReturnedSoundEggs = 0;
  let warehouseRejectedDamagedEggs = 0;
  let totalMissingEggs = 0;
  let totalSurplusEggs = 0;

  for (const row of confirmedReturnsInPeriod) {
    const dayKey = istDateBucketExprStr(
      row.retDoc?.inspectedAt || row.returnConfirmedAt
    );
    let soundForRow = 0;
    let dmgForRow = 0;
    let missingForRow = 0;
    let surplusForRow = 0;

    for (const retItem of row.retDoc?.items || []) {
      if (!matchesItemFilter(retItem, inventoryItemId, eggType)) continue;
      soundForRow += retItem.acceptedSoundEggs || 0;
      dmgForRow += retItem.rejectedDamagedEggs || 0;
      missingForRow += retItem.finalMissingEggs || 0;
      surplusForRow += retItem.warehouseSurplusEggs || 0;
    }

    totalReturnedSoundEggs += soundForRow;
    warehouseRejectedDamagedEggs += dmgForRow;
    totalMissingEggs += missingForRow;
    totalSurplusEggs += surplusForRow;

    const lCur = lossByDay.get(dayKey) || {
      date: dayKey,
      shopDamagedEggs: 0,
      warehouseDamagedEggs: 0,
      missingEggs: 0,
      surplusEggs: 0,
    };
    lCur.warehouseDamagedEggs += dmgForRow;
    lCur.missingEggs += missingForRow;
    lCur.surplusEggs += surplusForRow;
    lossByDay.set(dayKey, lCur);
  }

  // Collections & payment method breakdown
  const collectionsByDay = new Map();
  let totalVerifiedUpiPaise = 0;
  let totalVerifiedCashPaise = 0;
  let verifiedUpiCount = 0;
  let verifiedCashCount = 0;

  for (const entry of verifiedCollectionsByDayMethod) {
    const date = entry._id.date;
    const method = entry._id.method;
    const cur = collectionsByDay.get(date) || {
      date,
      upiPaise: 0,
      cashPaise: 0,
      totalPaise: 0,
    };
    if (method === PAYMENT_METHODS.UPI) {
      cur.upiPaise += entry.amountPaise;
      totalVerifiedUpiPaise += entry.amountPaise;
      verifiedUpiCount += entry.count;
    } else if (method === PAYMENT_METHODS.CASH) {
      cur.cashPaise += entry.amountPaise;
      totalVerifiedCashPaise += entry.amountPaise;
      verifiedCashCount += entry.count;
    }
    cur.totalPaise = cur.upiPaise + cur.cashPaise;
    collectionsByDay.set(date, cur);
  }

  // Live authoritative receivables across matching priced approved deliveries
  let totalOutstandingReceivablesPaise = 0;
  let liveUnpricedLegacyCount = 0;
  if (liveReceivablesDocs.length > 0) {
    const deliveryIds = liveReceivablesDocs.map((d) => d._id);
    const verifiedByDelivery = await PaymentRecord.aggregate([
      {
        $match: {
          delivery: { $in: deliveryIds },
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
        },
      },
      {
        $group: {
          _id: "$delivery",
          verifiedPaidPaise: { $sum: "$amountPaise" },
        },
      },
    ]);
    const verifiedMap = new Map(
      verifiedByDelivery.map((v) => [String(v._id), v.verifiedPaidPaise])
    );

    for (const del of liveReceivablesDocs) {
      const calc = computeDeliveryApprovedBillable(
        del.items,
        del.recDoc?.items || [],
        { inventoryItemId, eggType }
      );
      if (calc.matchedBillablePaise === null) {
        if (!calc.allPriced) liveUnpricedLegacyCount += 1;
        continue;
      }
      const paid = verifiedMap.get(String(del._id)) || 0;
      totalOutstandingReceivablesPaise += Math.max(
        0,
        calc.matchedBillablePaise - paid
      );
    }
  }

  const allDays = enumerateIstDays(range.startDate, range.endDate);
  const dailyDeliveryVolume =
    volumeByDay.size > 0
      ? allDays.map(
          (d) =>
            volumeByDay.get(d) || {
              date: d,
              created: 0,
              dispatched: 0,
              completed: 0,
            }
        )
      : [];

  const deliveredEggsOverTime =
    eggsByDay.size > 0
      ? allDays.map(
          (d) =>
            eggsByDay.get(d) || {
              date: d,
              dispatchedEggs: 0,
              deliveredEggs: 0,
            }
        )
      : [];

  const verifiedCollectionsOverTime =
    collectionsByDay.size > 0
      ? allDays.map(
          (d) =>
            collectionsByDay.get(d) || {
              date: d,
              upiPaise: 0,
              cashPaise: 0,
              totalPaise: 0,
            }
        )
      : [];

  const damageAndMissingTrends =
    lossByDay.size > 0
      ? allDays.map(
          (d) =>
            lossByDay.get(d) || {
              date: d,
              shopDamagedEggs: 0,
              warehouseDamagedEggs: 0,
              missingEggs: 0,
              surplusEggs: 0,
            }
        )
      : [];

  const deliveriesCreatedCount = createdInPeriodDocs.length;
  const totalVerifiedCollectionsPaise =
    totalVerifiedUpiPaise + totalVerifiedCashPaise;

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
      daySpan: range.daySpan,
      startUtc: range.startUtc.toISOString(),
      endUtc: range.endUtc.toISOString(),
    },
    appliedFilters: {
      shopId: shopId || null,
      deliveryPersonnelId: deliveryPersonnelId || null,
      inventoryItemId: inventoryItemId || null,
      eggType: eggType || null,
      deliveryStatus: deliveryStatus || null,
      paymentStatus: paymentStatus || null,
    },
    kpis: {
      totalDeliveries: deliveriesCreatedCount,
      deliveriesCreated: deliveriesCreatedCount,
      deliveriesDispatched: dispatchedInPeriodDocs.length,
      deliveriesInTransit: inTransitCount,
      deliveriesAwaitingReconciliation: awaitingReconciliationCount,
      deliveriesAwaitingWarehouseReturn: awaitingWarehouseReturnCount,
      completedDeliveries: completedCount,
      totalDispatchedEggs,
      totalApprovedDeliveredEggs,
      totalReturnedSoundEggs,
      totalDamagedEggs:
        shopReconciledDamagedEggs + warehouseRejectedDamagedEggs,
      shopReconciledDamagedEggs,
      warehouseRejectedDamagedEggs,
      totalMissingEggs,
      totalSurplusEggs,
      totalVerifiedCollectionsPaise,
      totalOutstandingReceivablesPaise,
      pendingPaymentVerificationPaise: pendingPaymentAgg[0]?.amountPaise || 0,
      pendingPaymentVerificationCount: pendingPaymentAgg[0]?.count || 0,
      unpricedLegacyCount: liveUnpricedLegacyCount,
    },
    kpiDefinitions: {
      totalDeliveries: "Deliveries created (Delivery.createdAt) within IST range",
      deliveriesDispatched: "Deliveries dispatched (Delivery.dispatchedAt) within IST range",
      deliveriesInTransit: "Current open deliveries with deliveryStatus IN_TRANSIT matching filters",
      deliveriesAwaitingReconciliation: "Current REACHED_SHOP deliveries awaiting approved reconciliation",
      deliveriesAwaitingWarehouseReturn: "Current RECONCILED deliveries with returnStatus pending inspection",
      completedDeliveries: "Deliveries completed (Delivery.completedAt) within IST range",
      totalApprovedDeliveredEggs: "Delivered eggs from APPROVED reconciliations (reviewedAt in IST range)",
      totalVerifiedCollectionsPaise: "Sum of VERIFIED PaymentRecords (verifiedAt in IST range)",
      totalOutstandingReceivablesPaise: "Live uncollected balance across priced APPROVED deliveries matching filters",
    },
    charts: {
      dailyDeliveryVolume,
      deliveredEggsOverTime,
      verifiedCollectionsOverTime,
      outstandingReceivablesOverTime: receivablesTrend,
      paymentMethodDistribution:
        totalVerifiedCollectionsPaise > 0
          ? [
              {
                method: PAYMENT_METHODS.UPI,
                amountPaise: totalVerifiedUpiPaise,
                count: verifiedUpiCount,
              },
              {
                method: PAYMENT_METHODS.CASH,
                amountPaise: totalVerifiedCashPaise,
                count: verifiedCashCount,
              },
            ].filter((x) => x.amountPaise > 0)
          : [],
      deliveryStatusDistribution:
        deliveriesCreatedCount > 0
          ? Array.from(statusMap.entries())
              .filter(([, count]) => count > 0)
              .map(([status, count]) => ({ status, count }))
          : [],
      inventoryMovementDistribution: movementDistAgg.map((m) => ({
        movementType: m._id,
        category: WRITE_OFF_MOVEMENT_TYPES.includes(m._id)
          ? "WRITE_OFF"
          : "STOCK_MUTATING",
        eventCount: m.eventCount,
        totalBaseDelta: m.totalBaseDelta,
        totalAffectedEggs: m.totalAffectedEggs,
      })),
      damageAndMissingTrends,
    },
    filterOptions,
  };
};

const DELIVERY_SORT_MAP = {
  createdAt: "createdAt",
  dispatchedAt: "dispatchedAt",
  completedAt: "completedAt",
  deliveryReference: "deliveryReference",
  totalAmountDuePaise: "totalAmountDuePaise",
  outstandingPaise: "outstandingPaise",
};

export const getDeliveriesReport = async (query, { unpaginatedLimit = null } = {}) => {
  const range = buildDateWindowFromQuery(query);
  const match = buildDeliveryBaseMatch(query);
  match.createdAt = { $gte: range.startUtc, $lt: range.endUtc };

  const sortField =
    query.sortBy && Object.hasOwn(DELIVERY_SORT_MAP, query.sortBy)
      ? DELIVERY_SORT_MAP[query.sortBy]
      : "createdAt";
  const sortDir = query.sortOrder === "asc" ? 1 : -1;

  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const skip = unpaginatedLimit ? 0 : (page - 1) * limit;
  const effectiveLimit = unpaginatedLimit || limit;

  const pipeline = [
    { $match: match },
    { $sort: { [sortField]: sortDir, _id: sortDir } },
    { $skip: skip },
    { $limit: effectiveLimit },
    lookupDeliveryReconciliationStage(),
    lookupDeliveryPaymentSummaryStage(),
    {
      $lookup: {
        from: WarehouseReturn.collection.name,
        localField: "_id",
        foreignField: "delivery",
        pipeline: [{ $project: { status: 1, totals: 1, hasSurplus: 1 } }],
        as: "_retDoc",
      },
    },
    {
      $lookup: {
        from: User.collection.name,
        localField: "assignedDeliveryPersonnel",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1, phone: 1, email: 1 } }],
        as: "_driver",
      },
    },
    {
      $lookup: {
        from: Shop.collection.name,
        localField: "shop",
        foreignField: "_id",
        pipeline: [{ $project: { shopName: 1, city: 1, status: 1 } }],
        as: "_shopDoc",
      },
    },
  ];

  const [rows, totalItems] = await Promise.all([
    Delivery.aggregate(pipeline),
    unpaginatedLimit ? Promise.resolve(0) : Delivery.countDocuments(match),
  ]);

  const mapped = rows.map((d) => {
    const rec = d._recDoc?.[0] || null;
    const ret = d._retDoc?.[0] || null;
    const payAgg = d._paymentAgg?.[0] || {
      verifiedPaidPaise: 0,
      pendingVerificationPaise: 0,
      rejectedPaymentPaise: 0,
    };
    const driver = d._driver?.[0] || null;
    const shopDoc = d._shopDoc?.[0] || null;

    const dispatchedEggs =
      rec?.totals?.dispatchedEggs ??
      (d.items || []).reduce((s, it) => s + (it.dispatchedEggs || 0), 0);
    const isApprovedRec =
      d.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
      rec?.status === RECONCILIATION_STATUSES.APPROVED;

    const billing = isApprovedRec
      ? computeDeliveryApprovedBillable(d.items, rec.items)
      : { allPriced: false, billablePaise: null };

    const billablePaise = billing.billablePaise;
    const verifiedPaidPaise = payAgg.verifiedPaidPaise || 0;
    const outstandingPaise =
      billablePaise !== null
        ? Math.max(0, billablePaise - verifiedPaidPaise)
        : null;

    const isConfirmedReturn = ret?.status === RETURN_STATUSES.CONFIRMED;

    return {
      deliveryId: d._id.toString(),
      deliveryReference: d.deliveryReference,
      createdAt: d.createdAt,
      dispatchedAt: d.dispatchedAt || null,
      completedAt: d.completedAt || null,
      shopId: d.shop?.toString?.() || null,
      shopName: d.shopSnapshot?.shopName || shopDoc?.shopName || "—",
      shopCity: d.shopSnapshot?.city || shopDoc?.city || "",
      shopStatus: shopDoc?.status || "HISTORICAL",
      driverId: driver?._id?.toString?.() || null,
      driverName: driver?.fullName || "Unassigned",
      deliveryStatus: d.deliveryStatus,
      reconciliationStatus: d.reconciliationStatus,
      returnStatus: d.returnStatus,
      paymentStatus: isApprovedRec
        ? deriveAuthoritativePaymentStatus({
            totalAmountDuePaise: billablePaise,
            verifiedPaidPaise,
            pendingVerificationPaise: payAgg.pendingVerificationPaise || 0,
            rejectedPaymentPaise: payAgg.rejectedPaymentPaise || 0,
          })
        : d.paymentStatus,
      dispatchedEggs,
      deliveredEggs: isApprovedRec ? rec.totals.deliveredEggs : 0,
      undeliveredEggs: isApprovedRec ? rec.totals.undeliveredEggs : 0,
      damagedEggs: isApprovedRec ? rec.totals.damagedEggs : 0,
      confirmedReturnedSoundEggs: isConfirmedReturn
        ? ret.totals.acceptedSoundEggs
        : 0,
      finalMissingEggs: isConfirmedReturn ? ret.totals.finalMissingEggs : 0,
      billablePaise,
      verifiedPaidPaise,
      pendingVerificationPaise: payAgg.pendingVerificationPaise || 0,
      outstandingPaise,
      creditAuthorized: Boolean(d.creditClosure?.authorized),
      itemsSummary: (d.items || [])
        .map((it) => `${it.itemNameSnapshot} (${it.neededEggs})`)
        .join(", "),
    };
  });

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    rows: mapped,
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

export const getSalesReport = async (query) => {
  const range = buildDateWindowFromQuery(query);
  const { shopId, deliveryPersonnelId, inventoryItemId, eggType, granularity } =
    query;

  const deliveries = await buildScopedApprovedDeliveriesWithItems(
    { shopId, deliveryPersonnelId, inventoryItemId, eggType },
    { range }
  );

  let totalApprovedDeliveredEggs = 0;
  let totalBillablePaise = 0;
  let pricedDeliveriesCount = 0;
  let unpricedDeliveriesCount = 0;
  let unpricedDeliveredEggs = 0;

  const byShopMap = new Map();
  const byProductMap = new Map();
  const trendMap = new Map();
  const saleLines = [];

  const toTrendKey = (utcDate) => {
    const dayStr = istDateBucketExprStr(utcDate);
    if (granularity === SALES_GRANULARITIES.MONTHLY) {
      return dayStr.slice(0, 7);
    }
    if (granularity === SALES_GRANULARITIES.WEEKLY) {
      // Derive Monday-start IST week label
      const [y, m, d] = dayStr.split("-").map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      const dayOfWeek = dt.getUTCDay() || 7;
      dt.setUTCDate(dt.getUTCDate() - (dayOfWeek - 1));
      const wkStart = dt.toISOString().slice(0, 10);
      return `Week of ${wkStart}`;
    }
    return dayStr;
  };

  for (const del of deliveries) {
    const reviewedAt = del.recDoc?.reviewedAt || del.reconciledAt;
    const priceByItemId = new Map(
      (del.items || []).map((di) => [String(di.inventoryItem), di])
    );

    let deliveryHasAnyUnpriced = false;
    let deliveryHasAnyPriced = false;
    const trendKey = toTrendKey(reviewedAt);

    const shopIdStr = String(del.shop);
    const shopEntry = byShopMap.get(shopIdStr) || {
      shopId: shopIdStr,
      shopName: del.shopSnapshot?.shopName || "Unknown Shop",
      shopCity: del.shopSnapshot?.city || "",
      deliveryCount: 0,
      deliveredEggs: 0,
      billablePaise: 0,
      unpricedLinesCount: 0,
    };
    shopEntry.deliveryCount += 1;

    for (const rItem of del.recDoc?.items || []) {
      if (!matchesItemFilter(rItem, inventoryItemId, eggType)) continue;
      const dItem = priceByItemId.get(String(rItem.inventoryItem));
      const pricePerEgg = dItem?.pricePerEggPaise ?? null;
      const validPrice = Number.isInteger(pricePerEgg) && pricePerEgg >= 1;
      const qty = rItem.deliveredEggs || 0;

      totalApprovedDeliveredEggs += qty;
      shopEntry.deliveredEggs += qty;

      const prodKey = String(rItem.inventoryItem);
      const prodEntry = byProductMap.get(prodKey) || {
        inventoryItemId: prodKey,
        itemName: rItem.itemNameSnapshot,
        eggType: rItem.eggTypeSnapshot,
        grade: rItem.gradeSnapshot || "",
        deliveredEggs: 0,
        billablePaise: 0,
        unpricedDeliveredEggs: 0,
        overrideLinesCount: 0,
      };
      prodEntry.deliveredEggs += qty;

      const tEntry = trendMap.get(trendKey) || {
        period: trendKey,
        deliveredEggs: 0,
        billablePaise: 0,
        deliveryCount: 0,
      };
      tEntry.deliveredEggs += qty;

      if (validPrice) {
        const lineBillable = qty * pricePerEgg;
        totalBillablePaise += lineBillable;
        shopEntry.billablePaise += lineBillable;
        prodEntry.billablePaise += lineBillable;
        tEntry.billablePaise += lineBillable;
        deliveryHasAnyPriced = true;
        if (dItem?.priceSource === PRICE_SOURCES.ADMIN_OVERRIDE) {
          prodEntry.overrideLinesCount += 1;
        }

        saleLines.push({
          deliveryReference: del.deliveryReference,
          reviewedAt,
          shopName: shopEntry.shopName,
          itemName: rItem.itemNameSnapshot,
          eggType: rItem.eggTypeSnapshot,
          deliveredEggs: qty,
          pricePerEggPaise: pricePerEgg,
          priceSource: dItem?.priceSource || PRICE_SOURCES.CATALOG,
          lineBillablePaise: lineBillable,
        });
      } else {
        deliveryHasAnyUnpriced = true;
        unpricedDeliveredEggs += qty;
        shopEntry.unpricedLinesCount += 1;
        prodEntry.unpricedDeliveredEggs += qty;
      }

      byProductMap.set(prodKey, prodEntry);
      trendMap.set(trendKey, tEntry);
    }

    byShopMap.set(shopIdStr, shopEntry);

    if (deliveryHasAnyPriced && !deliveryHasAnyUnpriced) {
      pricedDeliveriesCount += 1;
    } else if (deliveryHasAnyUnpriced) {
      unpricedDeliveriesCount += 1;
    }

    const tEntry = trendMap.get(trendKey);
    if (tEntry) tEntry.deliveryCount += 1;
  }

  const byShop = Array.from(byShopMap.values()).sort(
    (a, b) => b.billablePaise - a.billablePaise
  );
  const byProduct = Array.from(byProductMap.values()).sort(
    (a, b) => b.billablePaise - a.billablePaise
  );
  const trend = Array.from(trendMap.values()).sort((a, b) =>
    a.period.localeCompare(b.period)
  );

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
      granularity,
    },
    summary: {
      totalApprovedDeliveredEggs,
      totalBillablePaise,
      pricedDeliveriesCount,
      unpricedDeliveriesCount,
      unpricedDeliveredEggs,
    },
    trend,
    byShop,
    byProduct,
    saleLines,
  };
};

export const getPaymentsReport = async (query, { unpaginatedLimit = null } = {}) => {
  const range = buildDateWindowFromQuery(query);
  const { shopId, deliveryPersonnelId, paymentMethod, verificationStatus, search } =
    query;

  const scopeMatch = {};
  if (shopId) scopeMatch.shop = toObjectId(shopId);
  if (deliveryPersonnelId) {
    scopeMatch.assignedDeliveryPersonnel = toObjectId(deliveryPersonnelId);
  }
  if (paymentMethod) scopeMatch.paymentMethod = paymentMethod;
  if (search) {
    const regex = new RegExp(escapeRegex(search.trim()), "i");
    scopeMatch.$or = [
      { deliveryReference: regex },
      { transactionReference: regex },
      { "shopSnapshot.shopName": regex },
    ];
  }

  const [
    verifiedAgg,
    pendingAgg,
    rejectedAgg,
    submittedCount,
    verifiedTrendAgg,
    rows,
    totalItems,
  ] = await Promise.all([
    PaymentRecord.aggregate([
      {
        $match: {
          ...scopeMatch,
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
          verifiedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $group: {
          _id: "$paymentMethod",
          amountPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
    ]),
    PaymentRecord.aggregate([
      {
        $match: {
          ...scopeMatch,
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
          submittedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $group: {
          _id: null,
          amountPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
    ]),
    PaymentRecord.aggregate([
      {
        $match: {
          ...scopeMatch,
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.REJECTED,
          verifiedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $group: {
          _id: null,
          amountPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
    ]),
    PaymentRecord.countDocuments({
      ...scopeMatch,
      submittedAt: { $gte: range.startUtc, $lt: range.endUtc },
    }),
    PaymentRecord.aggregate([
      {
        $match: {
          ...scopeMatch,
          verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
          verifiedAt: { $gte: range.startUtc, $lt: range.endUtc },
        },
      },
      {
        $group: {
          _id: {
            date: istDateBucketExpr("$verifiedAt", "%Y-%m-%d"),
            method: "$paymentMethod",
          },
          amountPaise: { $sum: "$amountPaise" },
          count: { $sum: 1 },
        },
      },
      { $sort: { "_id.date": 1 } },
    ]),
    (() => {
      const dateBounds = { $gte: range.startUtc, $lt: range.endUtc };
      const buildListFilter = () => {
        if (verificationStatus) {
          const statusDateFilter =
            verificationStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED ||
            verificationStatus === PAYMENT_VERIFICATION_STATUSES.REJECTED
              ? { verificationStatus, verifiedAt: dateBounds }
              : { verificationStatus, submittedAt: dateBounds };
          return { ...scopeMatch, ...statusDateFilter };
        }
        return {
          $and: [
            scopeMatch,
            {
              $or: [
                {
                  verificationStatus:
                    PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
                  submittedAt: dateBounds,
                },
                {
                  verificationStatus: {
                    $in: [
                      PAYMENT_VERIFICATION_STATUSES.VERIFIED,
                      PAYMENT_VERIFICATION_STATUSES.REJECTED,
                    ],
                  },
                  verifiedAt: dateBounds,
                },
              ],
            },
          ],
        };
      };

      const listMatch = buildListFilter();
      const sortField =
        query.sortBy === "submittedAt"
          ? "submittedAt"
          : query.sortBy === "amountPaise"
          ? "amountPaise"
          : "verifiedAt";
      const sortDir = query.sortOrder === "asc" ? 1 : -1;
      const page = Number(query.page || 1);
      const limit = Number(query.limit || 20);
      const skip = unpaginatedLimit ? 0 : (page - 1) * limit;
      const effectiveLimit = unpaginatedLimit || limit;

      return PaymentRecord.find(listMatch)
        .populate("submittedBy", "fullName role")
        .populate("verifiedBy", "fullName role")
        .populate("assignedDeliveryPersonnel", "fullName")
        .sort({ [sortField]: sortDir, _id: sortDir })
        .skip(skip)
        .limit(effectiveLimit)
        .lean();
    })(),
    (() => {
      if (unpaginatedLimit) return Promise.resolve(0);
      const dateBounds = { $gte: range.startUtc, $lt: range.endUtc };
      const countMatch = verificationStatus
        ? {
            ...scopeMatch,
            verificationStatus,
            ...(verificationStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED ||
            verificationStatus === PAYMENT_VERIFICATION_STATUSES.REJECTED
              ? { verifiedAt: dateBounds }
              : { submittedAt: dateBounds }),
          }
        : {
            $and: [
              scopeMatch,
              {
                $or: [
                  {
                    verificationStatus:
                      PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
                    submittedAt: dateBounds,
                  },
                  {
                    verificationStatus: {
                      $in: [
                        PAYMENT_VERIFICATION_STATUSES.VERIFIED,
                        PAYMENT_VERIFICATION_STATUSES.REJECTED,
                      ],
                    },
                    verifiedAt: dateBounds,
                  },
                ],
              },
            ],
          };
      return PaymentRecord.countDocuments(countMatch);
    })(),
  ]);

  let verifiedUpiPaise = 0;
  let verifiedUpiCount = 0;
  let verifiedCashPaise = 0;
  let verifiedCashCount = 0;

  for (const v of verifiedAgg) {
    if (v._id === PAYMENT_METHODS.UPI) {
      verifiedUpiPaise = v.amountPaise;
      verifiedUpiCount = v.count;
    } else if (v._id === PAYMENT_METHODS.CASH) {
      verifiedCashPaise = v.amountPaise;
      verifiedCashCount = v.count;
    }
  }

  const trendMap = new Map();
  for (const item of verifiedTrendAgg) {
    const cur = trendMap.get(item._id.date) || {
      date: item._id.date,
      upiPaise: 0,
      cashPaise: 0,
      totalPaise: 0,
      count: 0,
    };
    if (item._id.method === PAYMENT_METHODS.UPI) {
      cur.upiPaise += item.amountPaise;
    } else if (item._id.method === PAYMENT_METHODS.CASH) {
      cur.cashPaise += item.amountPaise;
    }
    cur.totalPaise = cur.upiPaise + cur.cashPaise;
    cur.count += item.count;
    trendMap.set(item._id.date, cur);
  }

  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    summary: {
      verifiedUpiPaise,
      verifiedUpiCount,
      verifiedCashPaise,
      verifiedCashCount,
      totalVerifiedPaise: verifiedUpiPaise + verifiedCashPaise,
      verifiedCount: verifiedUpiCount + verifiedCashCount,
      pendingVerificationPaise: pendingAgg[0]?.amountPaise || 0,
      pendingCount: pendingAgg[0]?.count || 0,
      rejectedPaise: rejectedAgg[0]?.amountPaise || 0,
      rejectedCount: rejectedAgg[0]?.count || 0,
      submissionCount: submittedCount,
    },
    trend: Array.from(trendMap.values()),
    rows: rows.map((p) => ({
      id: p._id.toString(),
      deliveryReference: p.deliveryReference,
      shopName: p.shopSnapshot?.shopName || "—",
      paymentMethod: p.paymentMethod,
      amountPaise: p.amountPaise,
      transactionReference: p.transactionReference || "",
      verificationStatus: p.verificationStatus,
      submittedAt: p.submittedAt,
      submittedBy: p.submittedBy?.fullName || "—",
      verifiedAt: p.verifiedAt || null,
      verifiedBy: p.verifiedBy?.fullName || "—",
      rejectionReason: p.rejectionReason || "",
      isAdminDirectPayment: Boolean(p.isAdminDirectPayment),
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

export const getReceivablesReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const {
    shopId,
    paymentStatus,
    creditClosure,
    outstandingOnly,
    minOutstandingPaise,
    maxOutstandingPaise,
    search,
  } = query;

  const match = buildDeliveryBaseMatch({ shopId, paymentStatus, search });
  match.reconciliationStatus = RECONCILIATION_STATUSES.APPROVED;
  match.deliveryStatus = {
    $in: [DELIVERY_STATUSES.RECONCILED, DELIVERY_STATUSES.COMPLETED],
  };
  match.reconciledAt = { $gte: range.startUtc, $lt: range.endUtc };

  if (creditClosure === "AUTHORIZED_ONLY") {
    match["creditClosure.authorized"] = true;
  } else if (creditClosure === "NON_CREDIT") {
    match["creditClosure.authorized"] = { $ne: true };
  }

  const deliveries = await Delivery.aggregate([
    { $match: match },
    lookupDeliveryReconciliationStage(),
    lookupDeliveryPaymentSummaryStage(),
    {
      $addFields: {
        recDoc: { $arrayElemAt: ["$_recDoc", 0] },
        payAgg: { $arrayElemAt: ["$_paymentAgg", 0] },
      },
    },
    { $match: { "recDoc.status": RECONCILIATION_STATUSES.APPROVED } },
    {
      $lookup: {
        from: Shop.collection.name,
        localField: "shop",
        foreignField: "_id",
        pipeline: [{ $project: { shopName: 1, city: 1, status: 1 } }],
        as: "_shopDoc",
      },
    },
    {
      $lookup: {
        from: User.collection.name,
        localField: "creditClosure.authorizedBy",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1 } }],
        as: "_credAuth",
      },
    },
  ]);

  const rows = [];
  let totalBillablePaise = 0;
  let totalVerifiedPaidPaise = 0;
  let totalPendingVerificationPaise = 0;
  let totalOutstandingPaise = 0;
  let creditAuthorizedCount = 0;
  let creditAuthorizedOutstandingPaise = 0;
  let unpricedLegacyCount = 0;

  for (const d of deliveries) {
    const billing = computeDeliveryApprovedBillable(d.items, d.recDoc?.items || []);
    const verifiedPaidPaise = d.payAgg?.verifiedPaidPaise || 0;
    const pendingVerificationPaise = d.payAgg?.pendingVerificationPaise || 0;
    const rejectedPaymentPaise = d.payAgg?.rejectedPaymentPaise || 0;
    const originalAmountDuePaise = billing.billablePaise;

    if (originalAmountDuePaise === null) {
      unpricedLegacyCount += 1;
      continue;
    }

    const outstandingPaise = Math.max(
      0,
      originalAmountDuePaise - verifiedPaidPaise
    );
    const derivedStatus = deriveAuthoritativePaymentStatus({
      totalAmountDuePaise: originalAmountDuePaise,
      verifiedPaidPaise,
      pendingVerificationPaise,
      rejectedPaymentPaise,
    });

    if (outstandingOnly === "true" && outstandingPaise <= 0) {
      continue;
    }
    if (
      minOutstandingPaise !== undefined &&
      outstandingPaise < minOutstandingPaise
    ) {
      continue;
    }
    if (
      maxOutstandingPaise !== undefined &&
      outstandingPaise > maxOutstandingPaise
    ) {
      continue;
    }

    totalBillablePaise += originalAmountDuePaise;
    totalVerifiedPaidPaise += verifiedPaidPaise;
    totalPendingVerificationPaise += pendingVerificationPaise;
    totalOutstandingPaise += outstandingPaise;

    const isCreditClosed = Boolean(d.creditClosure?.authorized);
    if (isCreditClosed) {
      creditAuthorizedCount += 1;
      creditAuthorizedOutstandingPaise += outstandingPaise;
    }

    rows.push({
      deliveryId: d._id.toString(),
      deliveryReference: d.deliveryReference,
      deliveryStatus: d.deliveryStatus,
      reconciledAt: d.reconciledAt,
      closedAt: d.closedAt || null,
      shopId: d.shop?.toString?.() || null,
      shopName: d.shopSnapshot?.shopName || d._shopDoc?.[0]?.shopName || "—",
      shopCity: d.shopSnapshot?.city || d._shopDoc?.[0]?.city || "",
      shopStatus: d._shopDoc?.[0]?.status || "HISTORICAL",
      originalAmountDuePaise,
      verifiedPaidPaise,
      pendingVerificationPaise,
      outstandingPaise,
      paymentStatus: derivedStatus,
      creditClosureAuthorized: isCreditClosed,
      creditClosureAuthorizedAt: d.creditClosure?.authorizedAt || null,
      creditClosureAuthorizedBy: d._credAuth?.[0]?.fullName || null,
      creditClosureReason: d.creditClosure?.reason || "",
      outstandingAtClosurePaise:
        d.creditClosure?.outstandingBalanceAtClosurePaise ?? null,
    });
  }

  const RECEIVABLE_SORT_MAP = {
    outstandingPaise: "outstandingPaise",
    totalAmountDuePaise: "originalAmountDuePaise",
    reconciledAt: "reconciledAt",
    closedAt: "closedAt",
  };
  const sortField =
    query.sortBy && Object.hasOwn(RECEIVABLE_SORT_MAP, query.sortBy)
      ? RECEIVABLE_SORT_MAP[query.sortBy]
      : "outstandingPaise";
  const mult = query.sortOrder === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const va = a[sortField] ?? 0;
    const vb = b[sortField] ?? 0;
    if (va < vb) return -1 * mult;
    if (va > vb) return 1 * mult;
    return 0;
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
      totalBillablePaise,
      totalVerifiedPaidPaise,
      totalPendingVerificationPaise,
      totalOutstandingPaise,
      creditAuthorizedCount,
      creditAuthorizedOutstandingPaise,
      unpricedLegacyCount,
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

export const getPaymentReconciliationReport = async (
  query,
  { unpaginatedLimit = null } = {}
) => {
  const range = buildDateWindowFromQuery(query);
  const match = buildDeliveryBaseMatch({
    shopId: query.shopId,
    search: query.search,
  });
  match.reconciliationStatus = RECONCILIATION_STATUSES.APPROVED;
  match.deliveryStatus = {
    $in: [DELIVERY_STATUSES.RECONCILED, DELIVERY_STATUSES.COMPLETED],
  };
  match.reconciledAt = { $gte: range.startUtc, $lt: range.endUtc };

  const deliveries = await Delivery.aggregate([
    { $match: match },
    lookupDeliveryReconciliationStage(),
    lookupDeliveryPaymentSummaryStage(),
    {
      $addFields: {
        recDoc: { $arrayElemAt: ["$_recDoc", 0] },
        payAgg: { $arrayElemAt: ["$_paymentAgg", 0] },
      },
    },
  ]);

  const checkedRows = [];
  let mismatchCount = 0;

  for (const d of deliveries) {
    const rec = d.recDoc;
    if (!rec || rec.status !== RECONCILIATION_STATUSES.APPROVED) continue;

    const billing = computeDeliveryApprovedBillable(d.items, rec.items);
    const verifiedPaidPaise = d.payAgg?.verifiedPaidPaise || 0;
    const pendingVerificationPaise = d.payAgg?.pendingVerificationPaise || 0;
    const rejectedPaymentPaise = d.payAgg?.rejectedPaymentPaise || 0;
    const authoritativeDuePaise = billing.billablePaise;
    const authoritativeOutstandingPaise =
      authoritativeDuePaise !== null
        ? Math.max(0, authoritativeDuePaise - verifiedPaidPaise)
        : null;
    const authoritativeStatus = deriveAuthoritativePaymentStatus({
      totalAmountDuePaise: authoritativeDuePaise,
      verifiedPaidPaise,
      pendingVerificationPaise,
      rejectedPaymentPaise,
    });

    const mismatches = [];
    if ((d.totalAmountDuePaise ?? null) !== authoritativeDuePaise) {
      mismatches.push("totalAmountDuePaise");
    }
    if ((d.verifiedPaidPaise ?? 0) !== verifiedPaidPaise) {
      mismatches.push("verifiedPaidPaise");
    }
    if ((d.pendingVerificationPaise ?? 0) !== pendingVerificationPaise) {
      mismatches.push("pendingVerificationPaise");
    }
    if ((d.rejectedPaymentPaise ?? 0) !== rejectedPaymentPaise) {
      mismatches.push("rejectedPaymentPaise");
    }
    if ((d.outstandingPaise ?? null) !== authoritativeOutstandingPaise) {
      mismatches.push("outstandingPaise");
    }
    if (d.paymentStatus !== authoritativeStatus) {
      mismatches.push("paymentStatus");
    }

    if (mismatches.length > 0) mismatchCount += 1;
    if (query.mismatchesOnly === "true" && mismatches.length === 0) continue;

    checkedRows.push({
      deliveryId: d._id.toString(),
      deliveryReference: d.deliveryReference,
      reconciledAt: d.reconciledAt,
      shopName: d.shopSnapshot?.shopName || "—",
      authoritativeDuePaise,
      storedDuePaise: d.totalAmountDuePaise ?? null,
      authoritativeVerifiedPaise: verifiedPaidPaise,
      storedVerifiedPaise: d.verifiedPaidPaise ?? 0,
      authoritativePendingPaise: pendingVerificationPaise,
      storedPendingPaise: d.pendingVerificationPaise ?? 0,
      authoritativeOutstandingPaise,
      storedOutstandingPaise: d.outstandingPaise ?? null,
      authoritativeStatus,
      storedStatus: d.paymentStatus,
      isConsistent: mismatches.length === 0,
      mismatches,
    });
  }

  const mult = query.sortOrder === "asc" ? 1 : -1;
  const sortField =
    query.sortBy === "deliveryReference" ? "deliveryReference" : "reconciledAt";
  checkedRows.sort((a, b) => {
    const va = a[sortField] ?? "";
    const vb = b[sortField] ?? "";
    return va < vb ? -1 * mult : va > vb ? 1 * mult : 0;
  });

  const page = Number(query.page || 1);
  const limit = Number(query.limit || 20);
  const totalItems = checkedRows.length;
  const paged = unpaginatedLimit
    ? checkedRows.slice(0, unpaginatedLimit)
    : checkedRows.slice((page - 1) * limit, page * limit);

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    summary: {
      totalDeliveriesChecked: checkedRows.length,
      consistentCount: checkedRows.length - mismatchCount,
      mismatchCount,
    },
    rows: paged,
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
