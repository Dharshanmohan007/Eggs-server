import mongoose from "mongoose";
import {
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_VERIFICATION_STATUSES,
  RECONCILIATION_STATUSES,
} from "../constants/delivery.js";
import { REPORT_TIMEZONE } from "../constants/reports.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import PaymentRecord from "../models/PaymentRecord.js";
import { escapeRegex } from "../utils/duration.js";
import { resolveReportDateRange } from "../utils/reportingDate.js";

export const toObjectId = (id) =>
  id ? new mongoose.Types.ObjectId(String(id)) : null;

export const istDateBucketExpr = (fieldPath, format = "%Y-%m-%d") => ({
  $dateToString: {
    date: fieldPath,
    format,
    timezone: REPORT_TIMEZONE,
  },
});

/**
 * Computes line-level approved billable amount from frozen delivery item price snapshots.
 * Returns { hasAllPrices: boolean, billablePaise: number | null, matchedBillablePaise: number | null }.
 */
export const computeDeliveryApprovedBillable = (
  deliveryItems = [],
  recItems = [],
  { inventoryItemId = null, eggType = null } = {}
) => {
  const recMap = new Map(
    (recItems || []).map((ri) => [String(ri.inventoryItem), ri])
  );

  let allPriced = deliveryItems.length > 0 && recMap.size > 0;
  let totalBillablePaise = 0;
  let matchedBillablePaise = 0;
  let matchedAllPriced = true;
  let hasMatchedItems = false;

  for (const dItem of deliveryItems) {
    const itemIdStr = String(dItem.inventoryItem);
    const recItem = recMap.get(itemIdStr);
    const deliveredEggs = recItem?.deliveredEggs ?? 0;
    const price = dItem.pricePerEggPaise;
    const validPrice = Number.isInteger(price) && price >= 1;

    if (!validPrice) {
      allPriced = false;
    } else {
      totalBillablePaise += deliveredEggs * price;
    }

    const matchesItem =
      !inventoryItemId || itemIdStr === String(inventoryItemId);
    const matchesEgg =
      !eggType ||
      String(dItem.eggTypeSnapshot || "").toLowerCase() ===
        String(eggType).trim().toLowerCase();

    if (matchesItem && matchesEgg) {
      hasMatchedItems = true;
      if (!validPrice) {
        matchedAllPriced = false;
      } else {
        matchedBillablePaise += deliveredEggs * price;
      }
    }
  }

  return {
    allPriced,
    billablePaise: allPriced ? totalBillablePaise : null,
    matchedAllPriced: hasMatchedItems ? matchedAllPriced : false,
    matchedBillablePaise:
      hasMatchedItems && matchedAllPriced ? matchedBillablePaise : null,
  };
};

export const buildDeliveryBaseMatch = ({
  shopId,
  deliveryPersonnelId,
  inventoryItemId,
  eggType,
  deliveryStatus,
  reconciliationStatus,
  returnStatus,
  paymentStatus,
  search,
} = {}) => {
  const match = {};

  if (shopId) match.shop = toObjectId(shopId);
  if (deliveryPersonnelId) {
    match.assignedDeliveryPersonnel = toObjectId(deliveryPersonnelId);
  }
  if (deliveryStatus) match.deliveryStatus = deliveryStatus;
  if (reconciliationStatus) match.reconciliationStatus = reconciliationStatus;
  if (returnStatus) match.returnStatus = returnStatus;
  if (paymentStatus) match.paymentStatus = paymentStatus;

  if (inventoryItemId || eggType) {
    const elemMatch = {};
    if (inventoryItemId) elemMatch.inventoryItem = toObjectId(inventoryItemId);
    if (eggType) {
      elemMatch.eggTypeSnapshot = new RegExp(
        `^${escapeRegex(eggType.trim())}$`,
        "i"
      );
    }
    match.items = { $elemMatch: elemMatch };
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search.trim()), "i");
    match.$or = [
      { deliveryReference: regex },
      { "shopSnapshot.shopName": regex },
      { "shopSnapshot.city": regex },
    ];
  }

  return match;
};

/**
 * Pipeline lookup stage grouping PaymentRecord strictly per delivery (1 row per delivery).
 */
export const lookupDeliveryPaymentSummaryStage = () => ({
  $lookup: {
    from: PaymentRecord.collection.name,
    let: { delId: "$_id" },
    pipeline: [
      { $match: { $expr: { $eq: ["$delivery", "$$delId"] } } },
      {
        $group: {
          _id: null,
          verifiedPaidPaise: {
            $sum: {
              $cond: [
                {
                  $eq: [
                    "$verificationStatus",
                    PAYMENT_VERIFICATION_STATUSES.VERIFIED,
                  ],
                },
                "$amountPaise",
                0,
              ],
            },
          },
          pendingVerificationPaise: {
            $sum: {
              $cond: [
                {
                  $eq: [
                    "$verificationStatus",
                    PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
                  ],
                },
                "$amountPaise",
                0,
              ],
            },
          },
          rejectedPaymentPaise: {
            $sum: {
              $cond: [
                {
                  $eq: [
                    "$verificationStatus",
                    PAYMENT_VERIFICATION_STATUSES.REJECTED,
                  ],
                },
                "$amountPaise",
                0,
              ],
            },
          },
          submissionCount: { $sum: 1 },
        },
      },
    ],
    as: "_paymentAgg",
  },
});

export const lookupDeliveryReconciliationStage = () => ({
  $lookup: {
    from: DeliveryReconciliation.collection.name,
    let: { delId: "$_id" },
    pipeline: [
      { $match: { $expr: { $eq: ["$delivery", "$$delId"] } } },
      {
        $project: {
          status: 1,
          reviewedAt: 1,
          submittedAt: 1,
          originalSubmittedAt: 1,
          totals: 1,
          items: 1,
        },
      },
    ],
    as: "_recDoc",
  },
});

export const buildScopedApprovedDeliveriesWithItems = async (
  filters = {},
  { beforeDateUtc = null, range = null } = {}
) => {
  const match = buildDeliveryBaseMatch({
    shopId: filters.shopId,
    deliveryPersonnelId: filters.deliveryPersonnelId,
    inventoryItemId: filters.inventoryItemId,
    eggType: filters.eggType,
    deliveryStatus: filters.deliveryStatus,
    paymentStatus: filters.paymentStatus,
  });

  match.reconciliationStatus = RECONCILIATION_STATUSES.APPROVED;
  match.deliveryStatus = match.deliveryStatus
    ? match.deliveryStatus
    : { $in: [DELIVERY_STATUSES.RECONCILED, DELIVERY_STATUSES.COMPLETED] };

  if (beforeDateUtc) {
    match.reconciledAt = { $lt: beforeDateUtc };
  } else if (range) {
    match.reconciledAt = { $gte: range.startUtc, $lt: range.endUtc };
  }

  return Delivery.aggregate([
    { $match: match },
    {
      $project: {
        _id: 1,
        deliveryReference: 1,
        shop: 1,
        shopSnapshot: 1,
        assignedDeliveryPersonnel: 1,
        reconciledAt: 1,
        items: 1,
        totalAmountDuePaise: 1,
        paymentStatus: 1,
      },
    },
    lookupDeliveryReconciliationStage(),
    {
      $addFields: {
        recDoc: { $arrayElemAt: ["$_recDoc", 0] },
      },
    },
    {
      $match: {
        "recDoc.status": RECONCILIATION_STATUSES.APPROVED,
      },
    },
  ]);
};

export const buildDateWindowFromQuery = (query) =>
  resolveReportDateRange({
    datePreset: query.datePreset,
    startDate: query.startDate,
    endDate: query.endDate,
  });

export const deriveAuthoritativePaymentStatus = ({
  totalAmountDuePaise,
  verifiedPaidPaise,
  pendingVerificationPaise,
  rejectedPaymentPaise,
}) => {
  if (totalAmountDuePaise === null || totalAmountDuePaise === undefined) {
    return DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE;
  }
  if (verifiedPaidPaise >= totalAmountDuePaise) {
    return DELIVERY_PAYMENT_STATUSES.PAID;
  }
  if (pendingVerificationPaise > 0) {
    return DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION;
  }
  if (verifiedPaidPaise > 0) {
    return DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID;
  }
  if (rejectedPaymentPaise > 0) {
    return DELIVERY_PAYMENT_STATUSES.REJECTED;
  }
  return DELIVERY_PAYMENT_STATUSES.UNPAID;
};
