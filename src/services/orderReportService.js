import {
  ORDER_FULFILLMENT_OUTCOMES,
  ORDER_STATUSES,
} from "../constants/order.js";
import Order from "../models/Order.js";
import Shop from "../models/Shop.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import {
  enumerateIstDays,
  resolveReportDateRange,
} from "../utils/reportingDate.js";
import {
  buildAdminLinkedDeliverySummary,
  loadAdminOrderDeliveryContext,
} from "./orderVisibilityHelpers.js";
import { istDateBucketExpr, toObjectId } from "./reportQueryHelpers.js";

const ALLOWED_ORDER_REPORT_DATE_FIELDS = Object.freeze({
  submittedAt: "submittedAt",
  dispatchedAt: "dispatchedAt",
  completedAt: "completedAt",
});

const ORDER_REPORT_SORT_MAP = Object.freeze({
  submittedAt: "submittedAt",
  approvedAt: "approvedAt",
  deliveryCreatedAt: "deliveryCreatedAt",
  dispatchedAt: "dispatchedAt",
  completedAt: "completedAt",
  orderReference: "orderReference",
  totalBaseEggs: "totalBaseEggs",
  totalPaise: "totalPaise",
});

const ORDER_PROJECTION = [
  "_id",
  "orderReference",
  "shop",
  "shopSnapshot.shopName",
  "shopSnapshot.city",
  "items.itemName",
  "items.requestedQuantity",
  "items.requestedUnit",
  "items.baseEggs",
  "totalBaseEggs",
  "totalPaise",
  "orderStatus",
  "reservationStatus",
  "submittedAt",
  "approvedAt",
  "deliveryCreatedAt",
  "dispatchedAt",
  "completedAt",
  "rejectedAt",
  "cancelledAt",
  "expiredAt",
  "linkedDelivery",
  "linkedDeliveryReference",
  "fulfillmentSummary",
].join(" ");

const buildDurationStats = (sumMinutes, sampleCount, excludedCount) => ({
  avgMinutes:
    sampleCount > 0 ? Number((sumMinutes / sampleCount).toFixed(1)) : null,
  sampleCount,
  excludedCount,
});

const durationExpr = (startField, endField) => ({
  valid: {
    $and: [
      { $ne: [`$${startField}`, null] },
      { $ne: [`$${endField}`, null] },
      { $gte: [`$${endField}`, `$${startField}`] },
    ],
  },
  invalid: {
    $and: [
      { $ne: [`$${endField}`, null] },
      {
        $or: [
          { $eq: [`$${startField}`, null] },
          { $lt: [`$${endField}`, `$${startField}`] },
        ],
      },
    ],
  },
  minutes: {
    $divide: [{ $subtract: [`$${endField}`, `$${startField}`] }, 60000],
  },
});

const loadDeliveryContextInChunks = async (orders = []) => {
  const CHUNK_SIZE = 1000;
  if (orders.length <= CHUNK_SIZE) {
    return loadAdminOrderDeliveryContext(orders);
  }

  const merged = {
    deliveryById: new Map(),
    driverById: new Map(),
    approvedRecByDeliveryId: new Map(),
    paymentAggByDeliveryId: new Map(),
    verifiedPaidByDeliveryId: new Map(),
  };

  for (let i = 0; i < orders.length; i += CHUNK_SIZE) {
    const chunkCtx = await loadAdminOrderDeliveryContext(
      orders.slice(i, i + CHUNK_SIZE)
    );
    for (const [k, v] of chunkCtx.deliveryById) merged.deliveryById.set(k, v);
    for (const [k, v] of chunkCtx.driverById) merged.driverById.set(k, v);
    for (const [k, v] of chunkCtx.approvedRecByDeliveryId) {
      merged.approvedRecByDeliveryId.set(k, v);
    }
    for (const [k, v] of chunkCtx.paymentAggByDeliveryId) {
      merged.paymentAggByDeliveryId.set(k, v);
    }
    for (const [k, v] of chunkCtx.verifiedPaidByDeliveryId) {
      merged.verifiedPaidByDeliveryId.set(k, v);
    }
  }

  return merged;
};

/**
 * Computes authoritative Order operational metrics, fulfillment breakdown, duration averages,
 * daily IST volume trend, and paginated rows without treating checkout totals as revenue.
 */
export const getOrdersReport = async (
  query = {},
  { unpaginatedLimit = null } = {}
) => {
  const dateFieldKey = query.dateField || "submittedAt";
  const resolvedDateField = ALLOWED_ORDER_REPORT_DATE_FIELDS[dateFieldKey];
  if (!resolvedDateField) {
    throw AppError.badRequest(
      "Unsupported dateField for order report",
      "INVALID_DATE_FIELD"
    );
  }

  const startDateParam = query.dateFrom || query.startDate || null;
  const endDateParam = query.dateTo || query.endDate || null;
  const range = resolveReportDateRange({
    datePreset: query.datePreset || "LAST_30_DAYS",
    startDate: startDateParam,
    endDate: endDateParam,
  });

  const match = {
    [resolvedDateField]: { $gte: range.startUtc, $lt: range.endUtc },
  };

  if (query.shopId) {
    match.shop = toObjectId(query.shopId);
  }
  if (query.orderStatus) {
    match.orderStatus = query.orderStatus;
  }
  if (query.fulfillmentOutcome) {
    match["fulfillmentSummary.outcome"] = query.fulfillmentOutcome;
  }
  if (query.hasDelivery === true || query.hasDelivery === "true") {
    match.linkedDelivery = { $type: "objectId" };
  } else if (query.hasDelivery === false || query.hasDelivery === "false") {
    match.linkedDelivery = null;
  }

  const trimmedSearch = query.search?.trim();
  if (trimmedSearch) {
    const regex = new RegExp(escapeRegex(trimmedSearch), "i");
    match.$or = [
      { orderReference: regex },
      { linkedDeliveryReference: regex },
      { "shopSnapshot.shopName": regex },
      { "shopSnapshot.city": regex },
      { "items.itemName": regex },
    ];
  }

  const sortField =
    query.sortBy && Object.hasOwn(ORDER_REPORT_SORT_MAP, query.sortBy)
      ? ORDER_REPORT_SORT_MAP[query.sortBy]
      : "submittedAt";
  const sortDir = query.sortOrder === "asc" ? 1 : -1;

  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
  const skip = unpaginatedLimit ? 0 : (page - 1) * limit;
  const effectiveLimit = unpaginatedLimit || limit;

  const approvalDur = durationExpr("submittedAt", "approvedAt");
  const creationDur = durationExpr("approvedAt", "deliveryCreatedAt");
  const dispatchDur = durationExpr("deliveryCreatedAt", "dispatchedAt");
  const completionDur = durationExpr("dispatchedAt", "completedAt");

  const [
    summaryAgg,
    dailyTrendAgg,
    orderDocs,
    totalItems,
    shopOptions,
  ] = await Promise.all([
    Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          pendingReviewCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.PENDING_REVIEW] },
                1,
                0,
              ],
            },
          },
          approvedCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.APPROVED] },
                1,
                0,
              ],
            },
          },
          deliveryCreatedCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.DELIVERY_CREATED] },
                1,
                0,
              ],
            },
          },
          dispatchedCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.DISPATCHED] },
                1,
                0,
              ],
            },
          },
          completedCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.COMPLETED] },
                1,
                0,
              ],
            },
          },
          rejectedCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.REJECTED] },
                1,
                0,
              ],
            },
          },
          cancelledCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.CANCELLED] },
                1,
                0,
              ],
            },
          },
          expiredCount: {
            $sum: {
              $cond: [
                { $eq: ["$orderStatus", ORDER_STATUSES.EXPIRED] },
                1,
                0,
              ],
            },
          },
          awaitingDeliveryCreationCount: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$orderStatus", ORDER_STATUSES.APPROVED] },
                    { $eq: [{ $ifNull: ["$linkedDelivery", null] }, null] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          withLinkedDeliveryCount: {
            $sum: {
              $cond: [
                { $ne: [{ $ifNull: ["$linkedDelivery", null] }, null] },
                1,
                0,
              ],
            },
          },
          fullFulfillmentCount: {
            $sum: {
              $cond: [
                {
                  $eq: [
                    "$fulfillmentSummary.outcome",
                    ORDER_FULFILLMENT_OUTCOMES.FULL,
                  ],
                },
                1,
                0,
              ],
            },
          },
          partialFulfillmentCount: {
            $sum: {
              $cond: [
                {
                  $eq: [
                    "$fulfillmentSummary.outcome",
                    ORDER_FULFILLMENT_OUTCOMES.PARTIAL,
                  ],
                },
                1,
                0,
              ],
            },
          },
          failedDeliveryCount: {
            $sum: {
              $cond: [
                {
                  $eq: [
                    "$fulfillmentSummary.outcome",
                    ORDER_FULFILLMENT_OUTCOMES.FAILED_DELIVERY,
                  ],
                },
                1,
                0,
              ],
            },
          },
          totalOrderedEggs: { $sum: { $ifNull: ["$totalBaseEggs", 0] } },
          fulfilledDispatchedEggs: {
            $sum: { $ifNull: ["$fulfillmentSummary.dispatchedEggs", 0] },
          },
          fulfilledDeliveredEggs: {
            $sum: { $ifNull: ["$fulfillmentSummary.deliveredEggs", 0] },
          },
          fulfilledUndeliveredEggs: {
            $sum: { $ifNull: ["$fulfillmentSummary.undeliveredEggs", 0] },
          },
          fulfilledDamagedEggs: {
            $sum: { $ifNull: ["$fulfillmentSummary.damagedEggs", 0] },
          },
          approvalDurationSumMin: {
            $sum: { $cond: [approvalDur.valid, approvalDur.minutes, 0] },
          },
          approvalDurationSamples: {
            $sum: { $cond: [approvalDur.valid, 1, 0] },
          },
          approvalDurationExcluded: {
            $sum: { $cond: [approvalDur.invalid, 1, 0] },
          },
          creationDurationSumMin: {
            $sum: { $cond: [creationDur.valid, creationDur.minutes, 0] },
          },
          creationDurationSamples: {
            $sum: { $cond: [creationDur.valid, 1, 0] },
          },
          creationDurationExcluded: {
            $sum: { $cond: [creationDur.invalid, 1, 0] },
          },
          dispatchDurationSumMin: {
            $sum: { $cond: [dispatchDur.valid, dispatchDur.minutes, 0] },
          },
          dispatchDurationSamples: {
            $sum: { $cond: [dispatchDur.valid, 1, 0] },
          },
          dispatchDurationExcluded: {
            $sum: { $cond: [dispatchDur.invalid, 1, 0] },
          },
          completionDurationSumMin: {
            $sum: { $cond: [completionDur.valid, completionDur.minutes, 0] },
          },
          completionDurationSamples: {
            $sum: { $cond: [completionDur.valid, 1, 0] },
          },
          completionDurationExcluded: {
            $sum: { $cond: [completionDur.invalid, 1, 0] },
          },
        },
      },
    ]),
    unpaginatedLimit
      ? Promise.resolve([])
      : Order.aggregate([
          { $match: match },
          {
            $group: {
              _id: istDateBucketExpr(`$${resolvedDateField}`, "%Y-%m-%d"),
              totalOrders: { $sum: 1 },
              completedOrders: {
                $sum: {
                  $cond: [
                    { $eq: ["$orderStatus", ORDER_STATUSES.COMPLETED] },
                    1,
                    0,
                  ],
                },
              },
              orderedEggs: { $sum: { $ifNull: ["$totalBaseEggs", 0] } },
            },
          },
          { $sort: { _id: 1 } },
        ]),
    Order.find(match)
      .select(ORDER_PROJECTION)
      .sort({ [sortField]: sortDir, _id: sortDir })
      .skip(skip)
      .limit(effectiveLimit)
      .lean(),
    unpaginatedLimit ? Promise.resolve(0) : Order.countDocuments(match),
    unpaginatedLimit
      ? Promise.resolve([])
      : Shop.find({})
          .select("shopName city status")
          .sort({ shopName: 1 })
          .limit(500)
          .lean(),
  ]);

  const rawSummary = summaryAgg[0] || {};
  const deliveryContext = await loadDeliveryContextInChunks(orderDocs);
  const now = new Date();

  const rows = orderDocs.map((doc) => {
    const delIdStr = doc.linkedDelivery?.toString?.() || null;
    const deliveryDoc = delIdStr
      ? deliveryContext.deliveryById.get(delIdStr) || null
      : null;
    const driverDoc =
      deliveryDoc?.assignedDeliveryPersonnel
        ? deliveryContext.driverById.get(
            deliveryDoc.assignedDeliveryPersonnel.toString()
          ) || null
        : null;
    const approvedRec = delIdStr
      ? deliveryContext.approvedRecByDeliveryId.get(delIdStr) || null
      : null;
    const paymentAgg = delIdStr
      ? deliveryContext.paymentAggByDeliveryId.get(delIdStr) || null
      : null;

    const linkedDeliverySummary = deliveryDoc
      ? buildAdminLinkedDeliverySummary({
          delivery: deliveryDoc,
          driverDoc,
          approvedRec,
          paymentAgg,
          now,
        })
      : null;

    return {
      orderId: doc._id.toString(),
      orderReference: doc.orderReference,
      shopId: doc.shop?.toString?.() || null,
      shopName: doc.shopSnapshot?.shopName || "—",
      shopCity: doc.shopSnapshot?.city || "",
      orderStatus: doc.orderStatus,
      reservationStatus: doc.reservationStatus,
      totalBaseEggs: doc.totalBaseEggs,
      orderEstimatePaise: doc.totalPaise,
      itemsSummary: (doc.items || [])
        .map(
          (it) =>
            `${it.itemName} (${it.requestedQuantity} ${it.requestedUnit})`
        )
        .join(", "),
      fulfillmentOutcome: doc.fulfillmentSummary?.outcome || null,
      fulfillmentSummary: doc.fulfillmentSummary
        ? {
            outcome: doc.fulfillmentSummary.outcome,
            dispatchedEggs: doc.fulfillmentSummary.dispatchedEggs,
            deliveredEggs: doc.fulfillmentSummary.deliveredEggs,
            undeliveredEggs: doc.fulfillmentSummary.undeliveredEggs,
            damagedEggs: doc.fulfillmentSummary.damagedEggs,
            billablePaise: doc.fulfillmentSummary.billablePaise,
          }
        : null,
      linkedDeliveryId: delIdStr,
      linkedDeliveryReference: doc.linkedDeliveryReference || null,
      deliveryStatus: linkedDeliverySummary?.deliveryStatus || null,
      paymentStatus: linkedDeliverySummary?.paymentStatus || null,
      billablePaise: linkedDeliverySummary?.totalAmountDuePaise ?? null,
      verifiedPaidPaise: linkedDeliverySummary?.verifiedPaidPaise ?? 0,
      outstandingPaise: linkedDeliverySummary?.outstandingPaise ?? null,
      submittedAt: doc.submittedAt,
      approvedAt: doc.approvedAt || null,
      deliveryCreatedAt: doc.deliveryCreatedAt || null,
      dispatchedAt: doc.dispatchedAt || null,
      completedAt: doc.completedAt || null,
      rejectedAt: doc.rejectedAt || null,
      cancelledAt: doc.cancelledAt || null,
      expiredAt: doc.expiredAt || null,
    };
  });

  const trendByDay = new Map(dailyTrendAgg.map((row) => [row._id, row]));
  const totalOrders = rawSummary.totalOrders || 0;
  const dailyOrderVolume =
    !unpaginatedLimit && totalOrders > 0
      ? enumerateIstDays(range.startDate, range.endDate).map((date) => {
          const entry = trendByDay.get(date);
          return {
            date,
            totalOrders: entry?.totalOrders || 0,
            completedOrders: entry?.completedOrders || 0,
            orderedEggs: entry?.orderedEggs || 0,
          };
        })
      : [];

  return {
    dateRange: {
      timezone: range.timezone,
      datePreset: range.datePreset,
      dateField: resolvedDateField,
      startDate: range.startDate,
      endDate: range.endDate,
    },
    summary: {
      totalOrders,
      pendingReviewCount: rawSummary.pendingReviewCount || 0,
      approvedCount: rawSummary.approvedCount || 0,
      deliveryCreatedCount: rawSummary.deliveryCreatedCount || 0,
      dispatchedCount: rawSummary.dispatchedCount || 0,
      completedCount: rawSummary.completedCount || 0,
      rejectedCount: rawSummary.rejectedCount || 0,
      cancelledCount: rawSummary.cancelledCount || 0,
      expiredCount: rawSummary.expiredCount || 0,
      awaitingDeliveryCreationCount:
        rawSummary.awaitingDeliveryCreationCount || 0,
      withLinkedDeliveryCount: rawSummary.withLinkedDeliveryCount || 0,
    },
    fulfillmentBreakdown: {
      fullFulfillmentCount: rawSummary.fullFulfillmentCount || 0,
      partialFulfillmentCount: rawSummary.partialFulfillmentCount || 0,
      failedDeliveryCount: rawSummary.failedDeliveryCount || 0,
      totalOrderedEggs: rawSummary.totalOrderedEggs || 0,
      dispatchedEggs: rawSummary.fulfilledDispatchedEggs || 0,
      deliveredEggs: rawSummary.fulfilledDeliveredEggs || 0,
      undeliveredEggs: rawSummary.fulfilledUndeliveredEggs || 0,
      damagedEggs: rawSummary.fulfilledDamagedEggs || 0,
    },
    durations: {
      approval: buildDurationStats(
        rawSummary.approvalDurationSumMin || 0,
        rawSummary.approvalDurationSamples || 0,
        rawSummary.approvalDurationExcluded || 0
      ),
      orderToDeliveryCreation: buildDurationStats(
        rawSummary.creationDurationSumMin || 0,
        rawSummary.creationDurationSamples || 0,
        rawSummary.creationDurationExcluded || 0
      ),
      dispatch: buildDurationStats(
        rawSummary.dispatchDurationSumMin || 0,
        rawSummary.dispatchDurationSamples || 0,
        rawSummary.dispatchDurationExcluded || 0
      ),
      completion: buildDurationStats(
        rawSummary.completionDurationSumMin || 0,
        rawSummary.completionDurationSamples || 0,
        rawSummary.completionDurationExcluded || 0
      ),
    },
    charts: {
      dailyOrderVolume,
    },
    filterOptions: unpaginatedLimit
      ? undefined
      : {
          shops: shopOptions.map((s) => ({
            id: s._id.toString(),
            shopName: s.shopName,
            city: s.city || "",
            status: s.status,
          })),
        },
    rows,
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
