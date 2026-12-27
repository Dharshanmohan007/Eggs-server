import {
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_VERIFICATION_STATUSES,
  RECONCILIATION_STATUSES,
} from "../constants/delivery.js";
import { ORDER_STATUSES } from "../constants/order.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import Order from "../models/Order.js";
import PaymentRecord from "../models/PaymentRecord.js";
import { SHOP_STATUSES } from "../models/Shop.js";
import User from "../models/User.js";
import { serializeUser } from "./authService.js";
import {
  deriveShopSafePaymentStatus,
  serializeShopSafeDriver,
} from "./orderVisibilityHelpers.js";
import { computeDeliveryApprovedBillable } from "./reportQueryHelpers.js";

const ACTIVE_DELIVERY_STATES = new Set([
  DELIVERY_STATUSES.CREATED,
  DELIVERY_STATUSES.RESERVED,
  DELIVERY_STATUSES.ASSIGNED,
  DELIVERY_STATUSES.ACCEPTED,
  DELIVERY_STATUSES.DISPATCHED,
  DELIVERY_STATUSES.IN_TRANSIT,
  DELIVERY_STATUSES.REACHED_SHOP,
  DELIVERY_STATUSES.RECONCILED,
]);

export const serializeShopkeeperShop = (shop) => ({
  id: shop._id.toString(),
  shopName: shop.shopName,
  ownerName: shop.ownerName,
  phone: shop.phone,
  alternatePhone: shop.alternatePhone || null,
  email: shop.email || null,
  address: shop.address,
  area: shop.area || "",
  city: shop.city,
  state: shop.state || "",
  pincode: shop.pincode || "",
  status: shop.status,
  deactivatedAt: shop.deactivatedAt || null,
  createdAt: shop.createdAt,
  updatedAt: shop.updatedAt,
});

const buildShopStatusInfo = (shop) => {
  const isInactive = shop.status !== SHOP_STATUSES.ACTIVE;
  return {
    status: shop.status,
    isInactive,
    readOnlyMode: isInactive,
    readOnlyNotice: isInactive
      ? "This shop is currently INACTIVE. Active business operations and new orders are disabled; historical records remain available in read-only mode."
      : null,
  };
};

export const getShopkeeperProfileData = ({ user, linkedShop }) => ({
  user: serializeUser(user),
  shop: serializeShopkeeperShop(linkedShop),
  shopStatusInfo: buildShopStatusInfo(linkedShop),
});

export const getShopkeeperDashboardData = async ({
  user,
  linkedShop,
  query = {},
}) => {
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 15);
  const shopId = linkedShop._id;

  const [allShopDeliveries, orderCountsAgg] = await Promise.all([
    Delivery.aggregate([
      { $match: { shop: shopId } },
      { $sort: { createdAt: -1, _id: -1 } },
      {
        $lookup: {
          from: DeliveryReconciliation.collection.name,
          let: { delId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$delivery", "$$delId"] },
                    { $eq: ["$status", RECONCILIATION_STATUSES.APPROVED] },
                  ],
                },
              },
            },
            { $project: { status: 1, reviewedAt: 1, items: 1, totals: 1 } },
          ],
          as: "_approvedRec",
        },
      },
      {
        $lookup: {
          from: PaymentRecord.collection.name,
          let: { delId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$delivery", "$$delId"] },
                    {
                      $eq: [
                        "$verificationStatus",
                        PAYMENT_VERIFICATION_STATUSES.VERIFIED,
                      ],
                    },
                  ],
                },
              },
            },
            {
              $group: {
                _id: null,
                verifiedPaidPaise: { $sum: "$amountPaise" },
                verifiedCount: { $sum: 1 },
              },
            },
          ],
          as: "_verifiedPayAgg",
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
    ]),
    Order.aggregate([
      {
        $match: {
          shop: shopId,
          orderStatus: {
            $in: [
              ORDER_STATUSES.PENDING_REVIEW,
              ORDER_STATUSES.APPROVED,
              ORDER_STATUSES.DELIVERY_CREATED,
              ORDER_STATUSES.DISPATCHED,
              ORDER_STATUSES.COMPLETED,
            ],
          },
        },
      },
      {
        $group: {
          _id: "$orderStatus",
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const orderCountByStatus = new Map(
    orderCountsAgg.map((entry) => [entry._id, entry.count || 0])
  );
  const orderSummary = {
    pendingReviewCount:
      orderCountByStatus.get(ORDER_STATUSES.PENDING_REVIEW) || 0,
    approvedCount: orderCountByStatus.get(ORDER_STATUSES.APPROVED) || 0,
    inDeliveryCount:
      (orderCountByStatus.get(ORDER_STATUSES.DELIVERY_CREATED) || 0) +
      (orderCountByStatus.get(ORDER_STATUSES.DISPATCHED) || 0),
    completedCount: orderCountByStatus.get(ORDER_STATUSES.COMPLETED) || 0,
  };

  let totalDeliveries = 0;
  let activeDeliveries = 0;
  let completedDeliveries = 0;
  let cancelledDeliveries = 0;
  let totalApprovedDeliveredEggs = 0;
  let totalBillablePaise = 0;
  let totalVerifiedPaidPaise = 0;
  let totalOutstandingPaise = 0;
  let unpricedDeliveriesCount = 0;

  const mappedDeliveries = [];

  for (const d of allShopDeliveries) {
    totalDeliveries += 1;
    if (d.deliveryStatus === DELIVERY_STATUSES.COMPLETED) {
      completedDeliveries += 1;
    } else if (d.deliveryStatus === DELIVERY_STATUSES.CANCELLED) {
      cancelledDeliveries += 1;
    } else if (ACTIVE_DELIVERY_STATES.has(d.deliveryStatus)) {
      activeDeliveries += 1;
    }

    const rec = d._approvedRec?.[0] || null;
    const isApprovedRec =
      d.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
      rec?.status === RECONCILIATION_STATUSES.APPROVED;

    const verifiedPaidPaise = d._verifiedPayAgg?.[0]?.verifiedPaidPaise || 0;
    let billablePaise = null;
    let outstandingPaise = null;
    let deliveredEggs = null;
    let undeliveredEggs = null;
    let damagedEggs = null;

    if (isApprovedRec) {
      deliveredEggs = rec.totals?.deliveredEggs ?? 0;
      undeliveredEggs = rec.totals?.undeliveredEggs ?? 0;
      damagedEggs = rec.totals?.damagedEggs ?? 0;
      totalApprovedDeliveredEggs += deliveredEggs;

      const billing = computeDeliveryApprovedBillable(d.items, rec.items);
      billablePaise = billing.billablePaise;

      if (billablePaise !== null) {
        outstandingPaise = Math.max(0, billablePaise - verifiedPaidPaise);
        totalBillablePaise += billablePaise;
        totalVerifiedPaidPaise += verifiedPaidPaise;
        totalOutstandingPaise += outstandingPaise;
      } else {
        unpricedDeliveriesCount += 1;
      }
    }

    if (query.deliveryStatus && d.deliveryStatus !== query.deliveryStatus) {
      continue;
    }

    const driverDoc = d._driver?.[0] || null;
    const safeDriver = serializeShopSafeDriver(d, driverDoc);

    const dispatchedEggs = (d.items || []).reduce(
      (sum, item) => sum + (item.dispatchedEggs || 0),
      0
    );

    mappedDeliveries.push({
      id: d._id.toString(),
      deliveryReference: d.deliveryReference,
      sourceOrder: d.sourceOrder ? d.sourceOrder.toString() : null,
      sourceOrderReference: d.sourceOrderReference || null,
      deliveryStatus: d.deliveryStatus,
      reconciliationApproved: Boolean(isApprovedRec),
      createdAt: d.createdAt,
      dispatchedAt: d.dispatchedAt || null,
      startedAt: d.startedAt || null,
      reachedShopAt: d.reachedShopAt || null,
      reconciledAt: d.reconciledAt || null,
      completedAt: d.completedAt || null,
      cancelledAt: d.cancelledAt || null,
      totalRequestedBaseEggs: d.totalRequestedBaseEggs,
      totalDispatchedBaseEggs: dispatchedEggs,
      deliveredEggs,
      undeliveredEggs,
      damagedEggs,
      driver: safeDriver,
      billingSummary: {
        pricingConfigured: billablePaise !== null,
        totalAmountDuePaise: billablePaise,
        verifiedPaidPaise,
        outstandingPaise,
        paymentStatus: isApprovedRec
          ? deriveShopSafePaymentStatus(billablePaise, verifiedPaidPaise)
          : DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
        creditAuthorized: Boolean(d.creditClosure?.authorized),
      },
      itemsSummary: (d.items || []).map((item) => ({
        itemName: item.itemNameSnapshot,
        eggType: item.eggTypeSnapshot,
        grade: item.gradeSnapshot || "",
        requestedQuantity: item.requestedQuantity,
        requestedUnit: item.requestedUnit,
        neededEggs: item.neededEggs,
        dispatchedEggs: item.dispatchedEggs ?? 0,
      })),
    });
  }

  const totalItems = mappedDeliveries.length;
  const pagedDeliveries = mappedDeliveries.slice(
    (page - 1) * limit,
    page * limit
  );

  return {
    user: serializeUser(user),
    shop: serializeShopkeeperShop(linkedShop),
    shopStatusInfo: buildShopStatusInfo(linkedShop),
    summary: {
      totalDeliveries,
      activeDeliveries,
      completedDeliveries,
      cancelledDeliveries,
      totalApprovedDeliveredEggs,
      totalBillablePaise,
      totalVerifiedPaidPaise,
      totalOutstandingPaise,
      unpricedDeliveriesCount,
    },
    orderSummary,
    deliveries: pagedDeliveries,
    pagination: {
      page,
      limit,
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / limit)),
    },
  };
};
