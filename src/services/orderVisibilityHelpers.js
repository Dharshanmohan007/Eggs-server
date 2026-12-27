import mongoose from "mongoose";
import {
  ASSIGNMENT_STATUSES,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_VERIFICATION_STATUSES,
  RECONCILIATION_STATUSES,
  RETURN_STATUSES,
} from "../constants/delivery.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import PaymentRecord from "../models/PaymentRecord.js";
import User from "../models/User.js";
import {
  computeDeliveryApprovedBillable,
  deriveAuthoritativePaymentStatus,
} from "./reportQueryHelpers.js";

const SHOPKEEPER_DELIVERY_PROJECTION = [
  "_id",
  "shop",
  "deliveryReference",
  "deliveryStatus",
  "assignmentStatus",
  "assignedDeliveryPersonnel",
  "assignedAt",
  "acceptedAt",
  "dispatchedAt",
  "startedAt",
  "reachedShopAt",
  "completedAt",
  "cancelledAt",
  "reconciliationStatus",
  "items.inventoryItem",
  "items.pricePerEggPaise",
].join(" ");

const ADMIN_DELIVERY_PROJECTION = [
  "_id",
  "shop",
  "deliveryReference",
  "deliveryStatus",
  "assignmentStatus",
  "reservationStatus",
  "assignmentCycle",
  "assignedDeliveryPersonnel",
  "assignedAt",
  "assignmentExpiresAt",
  "acceptedAt",
  "dispatchedAt",
  "startedAt",
  "reachedShopAt",
  "completedAt",
  "cancelledAt",
  "reconciliationStatus",
  "returnStatus",
  "paymentStatus",
  "items.inventoryItem",
  "items.pricePerEggPaise",
].join(" ");

const toIdString = (value) => {
  if (!value) return null;
  if (typeof value === "string") {
    return mongoose.Types.ObjectId.isValid(value) ? value : null;
  }
  if (value._id) return value._id.toString();
  if (typeof value.toString === "function") {
    const str = value.toString();
    return mongoose.Types.ObjectId.isValid(str) ? str : null;
  }
  return null;
};

/**
 * Decision D1: Shopkeepers may see assigned driver name and phone strictly when
 * assignmentStatus === ACCEPTED and deliveryStatus !== CANCELLED.
 */
export const canShopkeeperViewDriver = (delivery) =>
  Boolean(delivery) &&
  delivery.assignmentStatus === ASSIGNMENT_STATUSES.ACCEPTED &&
  delivery.deliveryStatus !== DELIVERY_STATUSES.CANCELLED;

export const serializeShopSafeDriver = (delivery, driverDoc = null) => {
  if (!canShopkeeperViewDriver(delivery)) {
    return null;
  }
  const candidate =
    driverDoc ||
    (delivery.assignedDeliveryPersonnel &&
    typeof delivery.assignedDeliveryPersonnel === "object" &&
    delivery.assignedDeliveryPersonnel.fullName
      ? delivery.assignedDeliveryPersonnel
      : null);
  if (!candidate || !candidate.fullName) {
    return null;
  }
  return {
    fullName: candidate.fullName,
    phone: candidate.phone || null,
  };
};

export const deriveShopSafePaymentStatus = (
  billablePaise,
  verifiedPaidPaise = 0
) => {
  if (billablePaise === null || billablePaise === undefined) {
    return DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE;
  }
  if (verifiedPaidPaise >= billablePaise) {
    return DELIVERY_PAYMENT_STATUSES.PAID;
  }
  if (verifiedPaidPaise > 0) {
    return DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID;
  }
  return DELIVERY_PAYMENT_STATUSES.UNPAID;
};

/**
 * Decision D2: Compute Shopkeeper-safe linked Delivery billing summary strictly from
 * approved DeliveryReconciliation and VERIFIED PaymentRecord totals.
 */
export const buildShopkeeperBillingSummary = ({
  delivery,
  approvedRec = null,
  verifiedPaidPaise = 0,
}) => {
  if (!delivery) {
    return {
      pricingConfigured: false,
      totalAmountDuePaise: null,
      verifiedPaidPaise: 0,
      outstandingPaise: null,
      paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    };
  }

  const isApprovedRec =
    delivery.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
    approvedRec?.status === RECONCILIATION_STATUSES.APPROVED;

  if (!isApprovedRec) {
    return {
      pricingConfigured: false,
      totalAmountDuePaise: null,
      verifiedPaidPaise,
      outstandingPaise: null,
      paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    };
  }

  const billing = computeDeliveryApprovedBillable(
    delivery.items || [],
    approvedRec.items || []
  );
  const billablePaise = billing.billablePaise;

  if (billablePaise === null) {
    return {
      pricingConfigured: false,
      totalAmountDuePaise: null,
      verifiedPaidPaise,
      outstandingPaise: null,
      paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    };
  }

  return {
    pricingConfigured: true,
    totalAmountDuePaise: billablePaise,
    verifiedPaidPaise,
    outstandingPaise: Math.max(0, billablePaise - verifiedPaidPaise),
    paymentStatus: deriveShopSafePaymentStatus(billablePaise, verifiedPaidPaise),
  };
};

export const buildAdminDeliveryBillingSummary = ({
  delivery,
  approvedRec = null,
  paymentAgg = null,
}) => {
  const verifiedPaidPaise = paymentAgg?.verifiedPaidPaise || 0;
  const pendingVerificationPaise = paymentAgg?.pendingVerificationPaise || 0;
  const rejectedPaymentPaise = paymentAgg?.rejectedPaymentPaise || 0;

  if (!delivery) {
    return {
      totalAmountDuePaise: null,
      verifiedPaidPaise: 0,
      outstandingPaise: null,
      paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    };
  }

  const isApprovedRec =
    delivery.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
    approvedRec?.status === RECONCILIATION_STATUSES.APPROVED;

  if (!isApprovedRec) {
    return {
      totalAmountDuePaise: null,
      verifiedPaidPaise,
      outstandingPaise: null,
      paymentStatus:
        delivery.paymentStatus || DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    };
  }

  const billing = computeDeliveryApprovedBillable(
    delivery.items || [],
    approvedRec.items || []
  );
  const totalAmountDuePaise = billing.billablePaise;
  const outstandingPaise =
    totalAmountDuePaise !== null
      ? Math.max(0, totalAmountDuePaise - verifiedPaidPaise)
      : null;

  return {
    totalAmountDuePaise,
    verifiedPaidPaise,
    outstandingPaise,
    paymentStatus: deriveAuthoritativePaymentStatus({
      totalAmountDuePaise,
      verifiedPaidPaise,
      pendingVerificationPaise,
      rejectedPaymentPaise,
    }),
  };
};

export const buildAdminLinkedDeliverySummary = ({
  delivery,
  driverDoc = null,
  approvedRec = null,
  paymentAgg = null,
  now = new Date(),
}) => {
  if (!delivery) {
    return null;
  }

  const resolvedDriver =
    driverDoc ||
    (delivery.assignedDeliveryPersonnel &&
    typeof delivery.assignedDeliveryPersonnel === "object" &&
    delivery.assignedDeliveryPersonnel._id
      ? delivery.assignedDeliveryPersonnel
      : null);

  const isAssignmentOverdue =
    delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
    Boolean(delivery.assignmentExpiresAt) &&
    new Date(delivery.assignmentExpiresAt).getTime() <= now.getTime();

  const billing = buildAdminDeliveryBillingSummary({
    delivery,
    approvedRec,
    paymentAgg,
  });

  return {
    id: delivery._id.toString(),
    deliveryReference: delivery.deliveryReference,
    deliveryStatus: delivery.deliveryStatus,
    assignmentStatus: delivery.assignmentStatus,
    reservationStatus: delivery.reservationStatus,
    assignmentCycle: delivery.assignmentCycle,
    isAssignmentOverdue,
    assignedAt: delivery.assignedAt ?? null,
    assignmentExpiresAt: delivery.assignmentExpiresAt ?? null,
    acceptedAt: delivery.acceptedAt ?? null,
    dispatchedAt: delivery.dispatchedAt ?? null,
    startedAt: delivery.startedAt ?? null,
    reachedShopAt: delivery.reachedShopAt ?? null,
    completedAt: delivery.completedAt ?? null,
    cancelledAt: delivery.cancelledAt ?? null,
    reconciliationStatus:
      delivery.reconciliationStatus || RECONCILIATION_STATUSES.NOT_SUBMITTED,
    returnStatus: delivery.returnStatus || RETURN_STATUSES.NOT_APPLICABLE,
    assignedDeliveryPersonnel: resolvedDriver
      ? {
          id: resolvedDriver._id.toString(),
          fullName: resolvedDriver.fullName,
          phone: resolvedDriver.phone ?? null,
        }
      : null,
    ...billing,
  };
};

const collectUniqueDeliveryObjectIds = (orders = []) => {
  const seen = new Set();
  const objectIds = [];
  for (const order of orders) {
    const idStr = toIdString(order?.linkedDelivery);
    if (idStr && !seen.has(idStr)) {
      seen.add(idStr);
      objectIds.push(new mongoose.Types.ObjectId(idStr));
    }
  }
  return objectIds;
};

const runQueryMaybeWithSession = async (queries, session = null) => {
  if (session) {
    const results = [];
    for (const runFn of queries) {
      results.push(await runFn());
    }
    return results;
  }
  return Promise.all(queries.map((runFn) => runFn()));
};

const loadOrderDeliveryContext = async ({
  orders = [],
  shopId = null,
  isAdmin = false,
  session = null,
}) => {
  const deliveryById = new Map();
  const driverById = new Map();
  const approvedRecByDeliveryId = new Map();
  const paymentAggByDeliveryId = new Map();
  const verifiedPaidByDeliveryId = new Map();

  const deliveryIds = collectUniqueDeliveryObjectIds(orders);
  if (deliveryIds.length === 0) {
    return {
      deliveryById,
      driverById,
      approvedRecByDeliveryId,
      paymentAggByDeliveryId,
      verifiedPaidByDeliveryId,
    };
  }

  const deliveryFilter = { _id: { $in: deliveryIds } };
  if (shopId) {
    deliveryFilter.shop = shopId;
  }

  const deliveryQuery = Delivery.find(deliveryFilter).select(
    isAdmin ? ADMIN_DELIVERY_PROJECTION : SHOPKEEPER_DELIVERY_PROJECTION
  );
  if (session) deliveryQuery.session(session);
  const deliveries = await deliveryQuery.lean();

  if (deliveries.length === 0) {
    return {
      deliveryById,
      driverById,
      approvedRecByDeliveryId,
      paymentAggByDeliveryId,
      verifiedPaidByDeliveryId,
    };
  }

  const loadedDeliveryIds = [];
  const reconciledDeliveryIds = [];
  const driverIdsSet = new Set();

  for (const del of deliveries) {
    const delIdStr = del._id.toString();
    deliveryById.set(delIdStr, del);
    loadedDeliveryIds.push(del._id);

    if (del.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED) {
      reconciledDeliveryIds.push(del._id);
    }

    if (isAdmin || canShopkeeperViewDriver(del)) {
      const drvIdStr = toIdString(del.assignedDeliveryPersonnel);
      if (drvIdStr) {
        driverIdsSet.add(drvIdStr);
      }
    }
  }

  const driverObjectIds = Array.from(driverIdsSet).map(
    (id) => new mongoose.Types.ObjectId(id)
  );

  const paymentMatch = isAdmin
    ? { delivery: { $in: loadedDeliveryIds } }
    : {
        delivery: { $in: loadedDeliveryIds },
        verificationStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
      };

  const paymentGroup = isAdmin
    ? {
        _id: "$delivery",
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
      }
    : {
        _id: "$delivery",
        verifiedPaidPaise: { $sum: "$amountPaise" },
      };

  const [drivers, approvedRecs, paymentAggs] = await runQueryMaybeWithSession(
    [
      () => {
        if (driverObjectIds.length === 0) return Promise.resolve([]);
        const q = User.find({ _id: { $in: driverObjectIds } }).select(
          "fullName phone"
        );
        if (session) q.session(session);
        return q.lean();
      },
      () => {
        if (reconciledDeliveryIds.length === 0) return Promise.resolve([]);
        const q = DeliveryReconciliation.find({
          delivery: { $in: reconciledDeliveryIds },
          status: RECONCILIATION_STATUSES.APPROVED,
        }).select("delivery status items.inventoryItem items.deliveredEggs");
        if (session) q.session(session);
        return q.lean();
      },
      () => {
        const agg = PaymentRecord.aggregate([
          { $match: paymentMatch },
          { $group: paymentGroup },
        ]);
        if (session) agg.session(session);
        return agg;
      },
    ],
    session
  );

  for (const drv of drivers) {
    driverById.set(drv._id.toString(), drv);
  }
  for (const rec of approvedRecs) {
    approvedRecByDeliveryId.set(rec.delivery.toString(), rec);
  }
  for (const row of paymentAggs) {
    const delIdStr = row._id.toString();
    paymentAggByDeliveryId.set(delIdStr, row);
    verifiedPaidByDeliveryId.set(delIdStr, row.verifiedPaidPaise || 0);
  }

  return {
    deliveryById,
    driverById,
    approvedRecByDeliveryId,
    paymentAggByDeliveryId,
    verifiedPaidByDeliveryId,
  };
};

export const loadShopkeeperOrderDeliveryContext = (
  orders,
  shopId,
  session = null
) => loadOrderDeliveryContext({ orders, shopId, isAdmin: false, session });

export const loadAdminOrderDeliveryContext = (orders, session = null) =>
  loadOrderDeliveryContext({ orders, shopId: null, isAdmin: true, session });
