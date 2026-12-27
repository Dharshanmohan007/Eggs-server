import mongoose from "mongoose";
import env from "../config/env.js";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import {
  ACTIVE_DRIVER_DELIVERY_STATUSES,
  ASSIGNMENT_HISTORY_OUTCOMES,
  ASSIGNMENT_STATUSES,
  canTransitionAssignmentStatus,
  canTransitionDeliveryStatus,
  DELIVERY_ORIGIN_TYPES,
  DELIVERY_STATUSES,
  RESERVATION_STATUSES,
  RETURN_STATUSES,
} from "../constants/delivery.js";
import {
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} from "../constants/order.js";
import { generateDeliveryReference } from "../models/Counter.js";
import Delivery from "../models/Delivery.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import logger from "../utils/logger.js";
import { recordAuditLog } from "./auditService.js";
import {
  dispatchReservedStockForDelivery,
  releaseStockForDelivery,
  reReserveStockForDelivery,
  reserveStockForNewDelivery,
  runTransaction,
} from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";
import {
  syncOrderOnDeliveryCancelledTx,
  syncOrderOnDeliveryDispatchedTx,
  verifyLinkedOrderForDeliveryTx,
} from "./orderDeliverySyncService.js";

export const getAssignmentExpiryMinutes = () => {
  const raw = process.env.ASSIGNMENT_EXPIRY_MINUTES;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1440) {
      return parsed;
    }
  }
  return env.ASSIGNMENT_EXPIRY_MINUTES;
};

export const computeAssignmentExpiryDate = (now = new Date()) =>
  new Date(now.getTime() + getAssignmentExpiryMinutes() * 60 * 1000);

const serializeUserRef = (user) => {
  if (!user) return null;
  if (typeof user === "string") return user;
  if (user._id) {
    return {
      id: user._id.toString(),
      fullName: user.fullName,
      email: user.email,
      ...(user.phone !== undefined ? { phone: user.phone } : {}),
      ...(user.role !== undefined ? { role: user.role } : {}),
      ...(user.availabilityStatus !== undefined
        ? { availabilityStatus: user.availabilityStatus }
        : {}),
      ...(user.accountStatus !== undefined
        ? { accountStatus: user.accountStatus }
        : {}),
      ...(user.approvalStatus !== undefined
        ? { approvalStatus: user.approvalStatus }
        : {}),
    };
  }
  return user.toString?.() || null;
};

export const serializeDelivery = (doc, { now = new Date() } = {}) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const isOverdue =
    plain.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
    Boolean(plain.assignmentExpiresAt) &&
    new Date(plain.assignmentExpiresAt).getTime() <= now.getTime();

  return {
    id: plain._id.toString(),
    deliveryReference: plain.deliveryReference,
    shop: plain.shop?._id
      ? {
          id: plain.shop._id.toString(),
          shopName: plain.shop.shopName,
          ownerName: plain.shop.ownerName,
          phone: plain.shop.phone,
          status: plain.shop.status,
          city: plain.shop.city,
        }
      : plain.shop?.toString?.() || null,
    shopSnapshot: plain.shopSnapshot,
    assignedDeliveryPersonnel: serializeUserRef(plain.assignedDeliveryPersonnel),
    createdBy: serializeUserRef(plain.createdBy),
    lastUpdatedBy: serializeUserRef(plain.lastUpdatedBy),
    items: (plain.items || []).map((item) => ({
      inventoryItem: item.inventoryItem?.toString?.() || item.inventoryItem,
      itemNameSnapshot: item.itemNameSnapshot,
      eggTypeSnapshot: item.eggTypeSnapshot,
      gradeSnapshot: item.gradeSnapshot ?? "",
      requestedQuantity: item.requestedQuantity,
      requestedUnit: item.requestedUnit,
      conversionFactorUsed: item.conversionFactorUsed,
      packagingSnapshot: item.packagingSnapshot,
      neededEggs: item.neededEggs,
      dispatchedEggs: item.dispatchedEggs ?? 0,
      pricePerEggPaise: item.pricePerEggPaise ?? null,
      priceSource: item.priceSource || "UNPRICED",
      priceOverrideReason: item.priceOverrideReason || null,
      priceOverriddenBy: serializeUserRef(item.priceOverriddenBy),
      priceOverriddenAt: item.priceOverriddenAt || null,
    })),
    totalRequestedBaseEggs: plain.totalRequestedBaseEggs,
    totalDispatchedBaseEggs: (plain.items || []).reduce(
      (sum, item) => sum + (item.dispatchedEggs ?? 0),
      0
    ),
    deliveryStatus: plain.deliveryStatus,
    assignmentStatus: plain.assignmentStatus,
    reservationStatus: plain.reservationStatus,
    assignmentCycle: plain.assignmentCycle,
    assignedAt: plain.assignedAt,
    assignmentExpiresAt: plain.assignmentExpiresAt,
    isAssignmentOverdue: isOverdue,
    isAssignmentExpired:
      plain.assignmentStatus === ASSIGNMENT_STATUSES.EXPIRED || isOverdue,
    expiredAt: plain.expiredAt,
    acceptedAt: plain.acceptedAt,
    dispatchedAt: plain.dispatchedAt,
    dispatchedBy: serializeUserRef(plain.dispatchedBy),
    dispatchNotes: plain.dispatchNotes ?? "",
    startedAt: plain.startedAt,
    reachedShopAt: plain.reachedShopAt,
    reconciliationStatus: plain.reconciliationStatus || "NOT_SUBMITTED",
    reconciliation: plain.reconciliation?.toString?.() || null,
    reconciliationSubmittedAt: plain.reconciliationSubmittedAt || null,
    reconciledAt: plain.reconciledAt || null,
    reconciledBy: serializeUserRef(plain.reconciledBy),
    returnStatus: plain.returnStatus || RETURN_STATUSES.NOT_APPLICABLE,
    warehouseReturn: plain.warehouseReturn?.toString?.() || null,
    returnSubmittedAt: plain.returnSubmittedAt || null,
    returnConfirmedAt: plain.returnConfirmedAt || null,
    returnConfirmedBy: serializeUserRef(plain.returnConfirmedBy),
    reconciledDamageWriteOffRecordedAt:
      plain.reconciledDamageWriteOffRecordedAt || null,
    completedAt: plain.completedAt || null,
    closedAt: plain.closedAt || null,
    closedBy: serializeUserRef(plain.closedBy),
    closureNotes: plain.closureNotes ?? "",
    creditClosure: plain.creditClosure?.authorized
      ? {
          authorized: true,
          reason: plain.creditClosure.reason ?? "",
          authorizedBy: serializeUserRef(plain.creditClosure.authorizedBy),
          authorizedAt: plain.creditClosure.authorizedAt || null,
          outstandingBalanceAtClosurePaise:
            plain.creditClosure.outstandingBalanceAtClosurePaise ?? null,
        }
      : null,
    legacyUnpricedClosure: plain.legacyUnpricedClosure?.authorized
      ? {
          authorized: true,
          reason: plain.legacyUnpricedClosure.reason ?? "",
          authorizedBy: serializeUserRef(
            plain.legacyUnpricedClosure.authorizedBy
          ),
          authorizedAt: plain.legacyUnpricedClosure.authorizedAt || null,
        }
      : null,
    paymentStatus: plain.paymentStatus || "UNPAID",
    totalAmountDuePaise: plain.totalAmountDuePaise ?? null,
    verifiedPaidPaise: plain.verifiedPaidPaise ?? 0,
    pendingVerificationPaise: plain.pendingVerificationPaise ?? 0,
    rejectedPaymentPaise: plain.rejectedPaymentPaise ?? 0,
    outstandingPaise: plain.outstandingPaise ?? null,
    rejectedAt: plain.rejectedAt,
    rejectionReason: plain.rejectionReason,
    cancelledAt: plain.cancelledAt,
    cancelledBy: serializeUserRef(plain.cancelledBy),
    cancellationReason: plain.cancellationReason,
    deliveryInstructions: plain.deliveryInstructions ?? "",
    adminNotes: plain.adminNotes ?? "",
    sourceOrder: plain.sourceOrder?.toString?.() || null,
    sourceOrderReference: plain.sourceOrderReference ?? null,
    assignmentHistory: (plain.assignmentHistory || []).map((entry) => ({
      cycle: entry.cycle,
      deliveryPersonnel: serializeUserRef(entry.deliveryPersonnel),
      assignedBy: serializeUserRef(entry.assignedBy),
      assignedAt: entry.assignedAt,
      expiresAt: entry.expiresAt,
      outcome: entry.outcome,
      respondedAt: entry.respondedAt,
      reason: entry.reason,
    })),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const populateDeliveryQuery = (query) =>
  query
    .populate("shop", "shopName ownerName phone status city")
    .populate(
      "assignedDeliveryPersonnel",
      "fullName email phone role availabilityStatus accountStatus approvalStatus"
    )
    .populate("createdBy", "fullName email role")
    .populate("lastUpdatedBy", "fullName email role")
    .populate("dispatchedBy", "fullName email role")
    .populate("reconciledBy", "fullName email role")
    .populate("returnConfirmedBy", "fullName email role")
    .populate("closedBy", "fullName email role")
    .populate("creditClosure.authorizedBy", "fullName email role")
    .populate("legacyUnpricedClosure.authorizedBy", "fullName email role")
    .populate("items.priceOverriddenBy", "fullName email role")
    .populate("cancelledBy", "fullName email role")
    .populate("assignmentHistory.deliveryPersonnel", "fullName email phone")
    .populate("assignmentHistory.assignedBy", "fullName email role");

export const loadPopulatedDelivery = async (deliveryId, session = null) => {
  const query = Delivery.findById(deliveryId);
  if (session) query.session(session);
  return populateDeliveryQuery(query).lean();
};

const restoreDriverAvailabilityIfAssigned = async ({
  driverId,
  session,
}) => {
  if (!driverId) return;
  await User.findOneAndUpdate(
    {
      _id: driverId,
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      availabilityStatus: DELIVERY_AVAILABILITY.ASSIGNED,
    },
    { $set: { availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE } },
    { session }
  );
};

export const verifyAndClaimEligibleDriver = async ({ driverId, session }) => {
  const candidate = await User.findById(driverId).session(session);
  if (!candidate) {
    throw AppError.notFound(
      "Delivery personnel account not found",
      "DELIVERY_PERSONNEL_NOT_FOUND"
    );
  }

  if (candidate.role !== ROLES.DELIVERY_PERSONNEL) {
    throw AppError.badRequest(
      "Selected user does not hold the delivery personnel role",
      "INVALID_DELIVERY_PERSONNEL_ROLE"
    );
  }

  if (
    candidate.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
    candidate.approvalStatus !== APPROVAL_STATUSES.APPROVED
  ) {
    throw AppError.badRequest(
      "Selected delivery personnel account must be active and approved",
      "DRIVER_NOT_ELIGIBLE"
    );
  }

  if (candidate.availabilityStatus !== DELIVERY_AVAILABILITY.AVAILABLE) {
    throw AppError.conflict(
      "Delivery personnel already has an active delivery assignment or is unavailable",
      "DRIVER_NOT_AVAILABLE"
    );
  }

  const claimedDriver = await User.findOneAndUpdate(
    {
      _id: candidate._id,
      role: ROLES.DELIVERY_PERSONNEL,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
      approvalStatus: APPROVAL_STATUSES.APPROVED,
      availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
    },
    { $set: { availabilityStatus: DELIVERY_AVAILABILITY.ASSIGNED } },
    { session, returnDocument: "after" }
  );

  if (!claimedDriver) {
    throw AppError.conflict(
      "Delivery personnel availability changed concurrently. Please refresh and choose an available driver.",
      "DRIVER_NOT_AVAILABLE"
    );
  }

  const existingActiveDelivery = await Delivery.exists({
    assignedDeliveryPersonnel: claimedDriver._id,
    deliveryStatus: { $in: ACTIVE_DRIVER_DELIVERY_STATUSES },
  }).session(session);

  if (existingActiveDelivery) {
    throw AppError.conflict(
      "Delivery personnel already holds an active delivery assignment",
      "DRIVER_ALREADY_ASSIGNED"
    );
  }

  return claimedDriver;
};

const updateCycleHistoryOutcome = (
  assignmentHistory,
  cycle,
  outcome,
  respondedAt,
  reason = null
) =>
  (assignmentHistory || []).map((entry) => {
    const plain = typeof entry.toObject === "function" ? entry.toObject() : { ...entry };
    if (plain.cycle === cycle) {
      return {
        ...plain,
        outcome,
        respondedAt,
        reason,
      };
    }
    return plain;
  });

export const listAvailableDeliveryPersonnel = async ({
  search,
  page = 1,
  limit = 50,
}) => {
  const filter = {
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE,
  };

  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [{ fullName: pattern }, { email: pattern }, { phone: pattern }];
  }

  const skip = (page - 1) * limit;
  const [users, total] = await Promise.all([
    User.find(filter)
      .select("fullName email phone availabilityStatus accountStatus approvalStatus")
      .sort({ fullName: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    User.countDocuments(filter),
  ]);

  return {
    users: users.map(serializeUserRef),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const listDeliveries = async ({
  deliveryStatus,
  assignmentStatus,
  reservationStatus,
  returnStatus,
  shopId,
  deliveryPersonnelId,
  originType,
  expiredOnly,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (deliveryStatus) filter.deliveryStatus = deliveryStatus;
  if (assignmentStatus) filter.assignmentStatus = assignmentStatus;
  if (reservationStatus) filter.reservationStatus = reservationStatus;
  if (returnStatus) filter.returnStatus = returnStatus;
  if (shopId) filter.shop = shopId;
  if (deliveryPersonnelId) filter.assignedDeliveryPersonnel = deliveryPersonnelId;

  if (originType === DELIVERY_ORIGIN_TYPES.ORDER) {
    filter.sourceOrder = { $type: "objectId" };
  } else if (originType === DELIVERY_ORIGIN_TYPES.MANUAL) {
    filter.sourceOrder = null;
  }

  if (expiredOnly === "true") {
    const now = new Date();
    filter.$or = [
      { assignmentStatus: ASSIGNMENT_STATUSES.EXPIRED },
      {
        assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
        assignmentExpiresAt: { $lte: now },
      },
    ];
  }

  const trimmedSearch = search?.trim();
  if (trimmedSearch) {
    const pattern = new RegExp(escapeRegex(trimmedSearch), "i");
    const searchClauses = [
      { deliveryReference: pattern },
      { sourceOrderReference: pattern },
      { "shopSnapshot.shopName": pattern },
      { "shopSnapshot.phone": pattern },
      { "shopSnapshot.city": pattern },
    ];
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, { $or: searchClauses }];
      delete filter.$or;
    } else {
      filter.$or = searchClauses;
    }
  }

  const skip = (page - 1) * limit;
  const [deliveries, total] = await Promise.all([
    populateDeliveryQuery(
      Delivery.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit)
    ).lean(),
    Delivery.countDocuments(filter),
  ]);

  const now = new Date();
  return {
    deliveries: deliveries.map((doc) => serializeDelivery(doc, { now })),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const listMyDeliveries = async ({
  driverUser,
  deliveryStatus,
  assignmentStatus,
  page = 1,
  limit = 20,
}) => {
  const filter = { assignedDeliveryPersonnel: driverUser._id };
  if (deliveryStatus) filter.deliveryStatus = deliveryStatus;
  if (assignmentStatus) filter.assignmentStatus = assignmentStatus;

  const skip = (page - 1) * limit;
  const [deliveries, total] = await Promise.all([
    populateDeliveryQuery(
      Delivery.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit)
    ).lean(),
    Delivery.countDocuments(filter),
  ]);

  const now = new Date();
  return {
    deliveries: deliveries.map((doc) => serializeDelivery(doc, { now })),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const getDeliveryById = async ({ deliveryId, actingUser }) => {
  const delivery = await loadPopulatedDelivery(deliveryId);
  if (!delivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  if (actingUser.role === ROLES.DELIVERY_PERSONNEL) {
    const assignedId =
      delivery.assignedDeliveryPersonnel?._id?.toString?.() ||
      delivery.assignedDeliveryPersonnel?.toString?.() ||
      null;

    if (!assignedId || assignedId !== actingUser._id.toString()) {
      throw AppError.forbidden(
        "You do not have permission to access this delivery assignment"
      );
    }
  }

  return serializeDelivery(delivery);
};

export const createDeliveryAndAssign = async ({
  payload,
  actingUser,
  idempotencyKey = null,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const effectiveIdempotencyKey = idempotencyKey || payload.idempotencyKey || null;

  if (effectiveIdempotencyKey) {
    const duplicate = await Delivery.findOne({
      idempotencyKey: effectiveIdempotencyKey,
    })
      .select("_id")
      .lean();
    if (duplicate) {
      throw AppError.conflict(
        "Duplicate delivery creation request detected",
        "DUPLICATE_REQUEST"
      );
    }
  }

  const seenProductIds = new Set();
  for (const line of payload.items) {
    const key = line.inventoryItemId.toString();
    if (seenProductIds.has(key)) {
      throw AppError.badRequest(
        "Duplicate inventory product lines are not allowed in a delivery",
        "DUPLICATE_DELIVERY_ITEMS"
      );
    }
    seenProductIds.add(key);
  }

  const deliveryId = new mongoose.Types.ObjectId();
  const deliveryReference = await generateDeliveryReference();

  try {
    return await runTransaction(async (session) => {
      if (effectiveIdempotencyKey) {
        const duplicateInTx = await Delivery.findOne({
          idempotencyKey: effectiveIdempotencyKey,
        })
          .session(session)
          .select("_id")
          .lean();
        if (duplicateInTx) {
          throw AppError.conflict(
            "Duplicate delivery creation request detected",
            "DUPLICATE_REQUEST"
          );
        }
      }

      const shop = await Shop.findById(payload.shopId).session(session);
      if (!shop) {
        throw AppError.notFound("Selected shop was not found", "SHOP_NOT_FOUND");
      }
      if (shop.status !== SHOP_STATUSES.ACTIVE) {
        throw AppError.badRequest(
          "Deliveries cannot be created for an inactive shop",
          "INACTIVE_SHOP"
        );
      }

      const claimedDriver = await verifyAndClaimEligibleDriver({
        driverId: payload.deliveryPersonnelId,
        session,
      });

      const reservedItems = await reserveStockForNewDelivery({
        requestedItems: payload.items,
        deliveryId,
        deliveryReference,
        assignmentCycle: 1,
        actingUserId: actingUser._id,
        session,
      });

      const totalRequestedBaseEggs = reservedItems.reduce(
        (sum, line) => sum + line.neededEggs,
        0
      );

      const now = new Date();
      const assignmentExpiresAt = computeAssignmentExpiryDate(now);

      const [created] = await Delivery.create(
        [
          {
            _id: deliveryId,
            deliveryReference,
            shop: shop._id,
            shopSnapshot: {
              shopName: shop.shopName,
              ownerName: shop.ownerName,
              phone: shop.phone,
              address: shop.address,
              area: shop.area ?? "",
              city: shop.city,
              state: shop.state ?? "",
              pincode: shop.pincode ?? "",
              latitude: shop.latitude ?? null,
              longitude: shop.longitude ?? null,
            },
            assignedDeliveryPersonnel: claimedDriver._id,
            createdBy: actingUser._id,
            lastUpdatedBy: actingUser._id,
            items: reservedItems,
            totalRequestedBaseEggs,
            deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
            assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
            reservationStatus: RESERVATION_STATUSES.RESERVED,
            assignmentCycle: 1,
            assignedAt: now,
            assignmentExpiresAt,
            deliveryInstructions: payload.deliveryInstructions ?? "",
            adminNotes: payload.adminNotes ?? "",
            idempotencyKey: effectiveIdempotencyKey,
            assignmentHistory: [
              {
                cycle: 1,
                deliveryPersonnel: claimedDriver._id,
                assignedBy: actingUser._id,
                assignedAt: now,
                expiresAt: assignmentExpiresAt,
                outcome: ASSIGNMENT_HISTORY_OUTCOMES.PENDING,
                respondedAt: null,
                reason: null,
              },
            ],
          },
        ],
        { session }
      );

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({ session, createdDelivery: created });
      }

      await createNotification({
        recipient: claimedDriver._id,
        title: `New Delivery Assignment: ${deliveryReference}`,
        message: `Assigned delivery for ${shop.shopName} (${totalRequestedBaseEggs} eggs). Please accept or reject within ${getAssignmentExpiryMinutes()} minutes.`,
        type: NOTIFICATION_TYPES.DELIVERY_ASSIGNED,
        relatedEntityType: "Delivery",
        relatedEntityId: deliveryId,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "DELIVERY_CREATED_AND_ASSIGNED",
        module: "DELIVERIES",
        entityType: "Delivery",
        entityId: deliveryId,
        description: `Created delivery ${deliveryReference} for shop "${shop.shopName}" assigned to ${claimedDriver.fullName} (${totalRequestedBaseEggs} eggs reserved)`,
        metadata: {
          deliveryReference,
          shopId: shop._id,
          deliveryPersonnelId: claimedDriver._id,
          assignmentCycle: 1,
          totalRequestedBaseEggs,
          assignmentExpiresAt,
          idempotencyKey: effectiveIdempotencyKey,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const populated = await loadPopulatedDelivery(deliveryId, session);
      return serializeDelivery(populated);
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.idempotencyKey) {
      throw AppError.conflict(
        "Duplicate delivery creation request detected",
        "DUPLICATE_REQUEST"
      );
    }
    throw error;
  }
};

export const expireDeliveryAssignmentById = async ({
  deliveryId,
  actingUserId = null,
  source = "EXPIRY_HANDLER",
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const now = new Date();
    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      return { expired: false, reason: "NOT_FOUND" };
    }

    if (delivery.assignmentStatus !== ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE) {
      return { expired: false, reason: "NOT_PENDING" };
    }

    if (
      !delivery.assignmentExpiresAt ||
      delivery.assignmentExpiresAt.getTime() > now.getTime()
    ) {
      return { expired: false, reason: "NOT_OVERDUE" };
    }

    const isOrderOriginated = Boolean(delivery.sourceOrder);
    const targetDeliveryStatus = isOrderOriginated
      ? DELIVERY_STATUSES.RESERVED
      : DELIVERY_STATUSES.CREATED;

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        targetDeliveryStatus
      ) ||
      !canTransitionAssignmentStatus(
        delivery.assignmentStatus,
        ASSIGNMENT_STATUSES.EXPIRED
      )
    ) {
      throw AppError.conflict(
        "Delivery cannot transition to expired state",
        "INVALID_STATUS_TRANSITION"
      );
    }

    const effectiveActorId = actingUserId || delivery.createdBy;
    const assignedDriverId = delivery.assignedDeliveryPersonnel;

    const updatedHistory = updateCycleHistoryOutcome(
      delivery.assignmentHistory,
      delivery.assignmentCycle,
      ASSIGNMENT_HISTORY_OUTCOMES.EXPIRED,
      now,
      "Assignment acceptance window expired"
    );

    if (isOrderOriginated) {
      if (
        delivery.dispatchedAt ||
        delivery.reservationStatus !== RESERVATION_STATUSES.RESERVED
      ) {
        throw AppError.conflict(
          "Order-originated delivery cannot expire without an active pre-dispatch reservation",
          "INVALID_STATUS_TRANSITION"
        );
      }

      const linkedOrder = await verifyLinkedOrderForDeliveryTx({
        delivery,
        expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
        expectedOrderReservationStatus:
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
        session,
      });

      const updatedDelivery = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
          assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
          assignmentCycle: delivery.assignmentCycle,
          expiredNotifiedAt: null,
          __v: delivery.__v,
        },
        {
          $set: {
            deliveryStatus: DELIVERY_STATUSES.RESERVED,
            assignmentStatus: ASSIGNMENT_STATUSES.EXPIRED,
            reservationStatus: RESERVATION_STATUSES.RESERVED,
            assignedDeliveryPersonnel: null,
            assignedAt: null,
            assignmentExpiresAt: null,
            expiredAt: now,
            expiredNotifiedAt: now,
            lastUpdatedBy: effectiveActorId,
            assignmentHistory: updatedHistory,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedDelivery) {
        return { expired: false, reason: "ALREADY_PROCESSED" };
      }

      await restoreDriverAvailabilityIfAssigned({
        driverId: assignedDriverId,
        session,
      });

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({
          session,
          updatedDelivery,
          order: linkedOrder,
        });
      }

      if (assignedDriverId) {
        await createNotification({
          recipient: assignedDriverId,
          title: `Assignment Expired: ${delivery.deliveryReference}`,
          message: `Your delivery assignment for ${delivery.shopSnapshot.shopName} expired because it was not accepted in time.`,
          type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
          relatedEntityType: "Delivery",
          relatedEntityId: delivery._id,
          session,
          throwOnError: true,
        });
      }

      await notifyActiveAdmins({
        title: `Order Delivery Assignment Expired: ${delivery.deliveryReference}`,
        message: `Assignment cycle ${delivery.assignmentCycle} for ${delivery.shopSnapshot.shopName} (order ${linkedOrder.orderReference}) expired. Reserved inventory (${delivery.totalRequestedBaseEggs} eggs) remains held for manual reassignment.`,
        type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUserId || null,
        action: "DELIVERY_ASSIGNMENT_EXPIRED",
        module: "DELIVERIES",
        entityType: "Delivery",
        entityId: delivery._id,
        description: `Order delivery ${delivery.deliveryReference} (${linkedOrder.orderReference}) assignment cycle ${delivery.assignmentCycle} expired (${source}); reserved inventory preserved for reassignment`,
        metadata: {
          deliveryReference: delivery.deliveryReference,
          assignmentCycle: delivery.assignmentCycle,
          previousDeliveryPersonnelId: assignedDriverId,
          sourceOrder: linkedOrder._id.toString(),
          orderReference: linkedOrder.orderReference,
          preservedReservation: true,
          source,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const populated = await loadPopulatedDelivery(delivery._id, session);
      return {
        expired: true,
        delivery: serializeDelivery(populated),
      };
    }

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
        assignmentCycle: delivery.assignmentCycle,
        expiredNotifiedAt: null,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.CREATED,
          assignmentStatus: ASSIGNMENT_STATUSES.EXPIRED,
          reservationStatus: RESERVATION_STATUSES.RELEASED,
          expiredAt: now,
          expiredNotifiedAt: now,
          lastUpdatedBy: effectiveActorId,
          assignmentHistory: updatedHistory,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      return { expired: false, reason: "ALREADY_PROCESSED" };
    }

    if (delivery.reservationStatus === RESERVATION_STATUSES.RESERVED) {
      await releaseStockForDelivery({
        deliveryItems: delivery.items,
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        reason: `Assignment expired (${source}); reserved inventory released`,
        actingUserId: effectiveActorId,
        session,
      });
    }

    await restoreDriverAvailabilityIfAssigned({
      driverId: assignedDriverId,
      session,
    });

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedDelivery });
    }

    if (assignedDriverId) {
      await createNotification({
        recipient: assignedDriverId,
        title: `Assignment Expired: ${delivery.deliveryReference}`,
        message: `Your delivery assignment for ${delivery.shopSnapshot.shopName} expired because it was not accepted in time.`,
        type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    await notifyActiveAdmins({
      title: `Delivery Assignment Expired: ${delivery.deliveryReference}`,
      message: `Assignment cycle ${delivery.assignmentCycle} for ${delivery.shopSnapshot.shopName} expired. Reserved stock (${delivery.totalRequestedBaseEggs} eggs) has been released.`,
      type: NOTIFICATION_TYPES.DELIVERY_EXPIRED,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUserId || null,
      action: "DELIVERY_ASSIGNMENT_EXPIRED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `Delivery ${delivery.deliveryReference} assignment cycle ${delivery.assignmentCycle} expired (${source}); reserved stock released`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        previousDeliveryPersonnelId: assignedDriverId,
        releasedBaseEggs: delivery.totalRequestedBaseEggs,
        source,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return {
      expired: true,
      delivery: serializeDelivery(populated),
    };
  });
};

export const expireOverdueAssignments = async ({
  actingUserId = null,
  source = "EXPIRY_SWEEP",
  limit = 50,
  ipAddress = null,
} = {}) => {
  const now = new Date();
  const candidates = await Delivery.find({
    assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
    assignmentExpiresAt: { $lte: now },
    expiredNotifiedAt: null,
  })
    .sort({ assignmentExpiresAt: 1 })
    .limit(limit)
    .select("_id")
    .lean();

  const expiredDeliveries = [];
  for (const candidate of candidates) {
    try {
      const outcome = await expireDeliveryAssignmentById({
        deliveryId: candidate._id,
        actingUserId,
        source,
        ipAddress,
      });
      if (outcome.expired && outcome.delivery) {
        expiredDeliveries.push(outcome.delivery);
      }
    } catch (error) {
      logger.error(
        { err: error, deliveryId: candidate._id, source },
        "Failed to process overdue delivery assignment expiry"
      );
    }
  }

  return {
    processedCount: expiredDeliveries.length,
    expiredDeliveries,
  };
};

const assertDriverOwnershipOrForbid = (delivery, driverId) => {
  const assignedId = delivery.assignedDeliveryPersonnel?.toString?.() || null;
  if (!assignedId || assignedId !== driverId.toString()) {
    throw AppError.forbidden(
      "You are not assigned to this delivery order"
    );
  }
};

export const acceptDeliveryAssignment = async ({
  deliveryId,
  actingUser,
  ipAddress = null,
}) => {
  const precheck = await Delivery.findById(deliveryId).lean();
  if (!precheck) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrForbid(precheck, actingUser._id);

  if (precheck.assignmentStatus === ASSIGNMENT_STATUSES.EXPIRED) {
    throw AppError.conflict(
      "This delivery assignment has expired",
      "ASSIGNMENT_EXPIRED"
    );
  }

  if (
    precheck.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
    precheck.assignmentExpiresAt &&
    new Date(precheck.assignmentExpiresAt).getTime() <= Date.now()
  ) {
    await expireDeliveryAssignmentById({
      deliveryId,
      actingUserId: actingUser._id,
      source: "DRIVER_ACCEPT_ATTEMPT",
      ipAddress,
    });
    throw AppError.conflict(
      precheck.sourceOrder
        ? "This delivery assignment has expired and awaits admin reassignment"
        : "This delivery assignment expired and the stock reservation was released",
      "ASSIGNMENT_EXPIRED"
    );
  }

  const txResult = await runTransaction(async (session) => {
    const driver = await User.findById(actingUser._id).session(session);
    if (
      !driver ||
      driver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      driver.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.forbidden(
        "Your account is not active or approved for deliveries"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    assertDriverOwnershipOrForbid(delivery, actingUser._id);

    const now = new Date();
    if (
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
      delivery.assignmentExpiresAt &&
      delivery.assignmentExpiresAt.getTime() <= now.getTime()
    ) {
      return { needsExpiryCleanup: true, isOrderOriginated: Boolean(delivery.sourceOrder) };
    }

    if (delivery.sourceOrder) {
      await verifyLinkedOrderForDeliveryTx({
        delivery,
        expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
        expectedOrderReservationStatus:
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
        session,
      });
    }

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.ACCEPTED
      ) ||
      !canTransitionAssignmentStatus(
        delivery.assignmentStatus,
        ASSIGNMENT_STATUSES.ACCEPTED
      )
    ) {
      throw AppError.conflict(
        `Cannot accept delivery in current status (${delivery.deliveryStatus} / ${delivery.assignmentStatus})`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (delivery.reservationStatus !== RESERVATION_STATUSES.RESERVED) {
      throw AppError.conflict(
        "Delivery cannot be accepted without an active inventory reservation",
        "MISSING_STOCK_RESERVATION"
      );
    }

    const updatedHistory = updateCycleHistoryOutcome(
      delivery.assignmentHistory,
      delivery.assignmentCycle,
      ASSIGNMENT_HISTORY_OUTCOMES.ACCEPTED,
      now,
      null
    );

    const updated = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        assignedDeliveryPersonnel: actingUser._id,
        assignmentCycle: delivery.assignmentCycle,
        deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
        assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.ACCEPTED,
          assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
          acceptedAt: now,
          lastUpdatedBy: actingUser._id,
          assignmentHistory: updatedHistory,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery state changed concurrently. Please refresh and retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    await notifyActiveAdmins({
      title: `Assignment Accepted: ${delivery.deliveryReference}`,
      message: `${driver.fullName} accepted delivery ${delivery.deliveryReference} for ${delivery.shopSnapshot.shopName}.`,
      type: NOTIFICATION_TYPES.DELIVERY_ACCEPTED,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_ASSIGNMENT_ACCEPTED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `${driver.fullName} accepted delivery ${delivery.deliveryReference} (cycle ${delivery.assignmentCycle})`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return { delivery: serializeDelivery(populated) };
  });

  if (txResult?.needsExpiryCleanup) {
    await expireDeliveryAssignmentById({
      deliveryId,
      actingUserId: actingUser._id,
      source: "DRIVER_ACCEPT_ATTEMPT",
      ipAddress,
    });
    throw AppError.conflict(
      txResult.isOrderOriginated
        ? "This delivery assignment has expired and awaits admin reassignment"
        : "This delivery assignment expired and the stock reservation was released",
      "ASSIGNMENT_EXPIRED"
    );
  }

  return txResult.delivery;
};

export const rejectDeliveryAssignment = async ({
  deliveryId,
  reason,
  actingUser,
  ipAddress = null,
  expectedCycle = null,
  beforeCommitHook = null,
}) => {
  const precheck = await Delivery.findById(deliveryId).lean();
  if (!precheck) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrForbid(precheck, actingUser._id);

  if (expectedCycle !== null && precheck.assignmentCycle !== expectedCycle) {
    throw AppError.conflict(
      "Delivery assignment cycle is stale and can no longer be rejected",
      "STALE_ASSIGNMENT_CYCLE"
    );
  }

  if (precheck.assignmentStatus === ASSIGNMENT_STATUSES.EXPIRED) {
    throw AppError.conflict(
      "This delivery assignment has already expired",
      "ASSIGNMENT_EXPIRED"
    );
  }

  if (
    precheck.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
    precheck.assignmentExpiresAt &&
    new Date(precheck.assignmentExpiresAt).getTime() <= Date.now()
  ) {
    await expireDeliveryAssignmentById({
      deliveryId,
      actingUserId: actingUser._id,
      source: "DRIVER_REJECT_ATTEMPT",
      ipAddress,
    });
    throw AppError.conflict(
      precheck.sourceOrder
        ? "This delivery assignment has expired and awaits admin reassignment"
        : "This delivery assignment has expired and the stock reservation was released",
      "ASSIGNMENT_EXPIRED"
    );
  }

  const txResult = await runTransaction(async (session) => {
    const driver = await User.findById(actingUser._id).session(session);
    if (
      !driver ||
      driver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      driver.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.forbidden(
        "Your account is not active or approved for deliveries"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    assertDriverOwnershipOrForbid(delivery, actingUser._id);

    if (expectedCycle !== null && delivery.assignmentCycle !== expectedCycle) {
      throw AppError.conflict(
        "Delivery assignment cycle is stale and can no longer be rejected",
        "STALE_ASSIGNMENT_CYCLE"
      );
    }

    const now = new Date();
    if (
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
      delivery.assignmentExpiresAt &&
      delivery.assignmentExpiresAt.getTime() <= now.getTime()
    ) {
      return {
        needsExpiryCleanup: true,
        isOrderOriginated: Boolean(delivery.sourceOrder),
      };
    }

    const isOrderOriginated = Boolean(delivery.sourceOrder);
    const targetDeliveryStatus = isOrderOriginated
      ? DELIVERY_STATUSES.RESERVED
      : DELIVERY_STATUSES.CREATED;

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        targetDeliveryStatus
      ) ||
      !canTransitionAssignmentStatus(
        delivery.assignmentStatus,
        ASSIGNMENT_STATUSES.REJECTED
      )
    ) {
      throw AppError.conflict(
        `Cannot reject delivery in current status (${delivery.deliveryStatus} / ${delivery.assignmentStatus})`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (isOrderOriginated) {
      if (
        delivery.dispatchedAt ||
        delivery.reservationStatus !== RESERVATION_STATUSES.RESERVED
      ) {
        throw AppError.conflict(
          "Order-originated delivery cannot be rejected without an active pre-dispatch reservation",
          "INVALID_STATUS_TRANSITION"
        );
      }

      const linkedOrder = await verifyLinkedOrderForDeliveryTx({
        delivery,
        expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
        expectedOrderReservationStatus:
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
        session,
      });

      await restoreDriverAvailabilityIfAssigned({
        driverId: actingUser._id,
        session,
      });

      const updatedHistory = updateCycleHistoryOutcome(
        delivery.assignmentHistory,
        delivery.assignmentCycle,
        ASSIGNMENT_HISTORY_OUTCOMES.REJECTED,
        now,
        reason
      );

      const updated = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          assignedDeliveryPersonnel: actingUser._id,
          assignmentCycle: delivery.assignmentCycle,
          deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
          assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
          __v: delivery.__v,
        },
        {
          $set: {
            deliveryStatus: DELIVERY_STATUSES.RESERVED,
            assignmentStatus: ASSIGNMENT_STATUSES.REJECTED,
            reservationStatus: RESERVATION_STATUSES.RESERVED,
            assignedDeliveryPersonnel: null,
            assignedAt: null,
            assignmentExpiresAt: null,
            rejectedAt: now,
            rejectionReason: reason,
            lastUpdatedBy: actingUser._id,
            assignmentHistory: updatedHistory,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updated) {
        throw AppError.conflict(
          "Delivery state changed concurrently. Please refresh and retry.",
          "CONCURRENT_DELIVERY_MODIFICATION"
        );
      }

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({
          session,
          updatedDelivery: updated,
          order: linkedOrder,
        });
      }

      await notifyActiveAdmins({
        title: `Order Delivery Assignment Rejected: ${delivery.deliveryReference}`,
        message: `${driver.fullName} rejected order delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}, order ${linkedOrder.orderReference}). Reason: ${reason}. Reserved stock (${delivery.totalRequestedBaseEggs} eggs) remains held for manual reassignment.`,
        type: NOTIFICATION_TYPES.DELIVERY_REJECTED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "DELIVERY_ASSIGNMENT_REJECTED",
        module: "DELIVERIES",
        entityType: "Delivery",
        entityId: delivery._id,
        description: `${driver.fullName} rejected order delivery ${delivery.deliveryReference} (${linkedOrder.orderReference}, cycle ${delivery.assignmentCycle}); reserved stock preserved for reassignment`,
        metadata: {
          deliveryReference: delivery.deliveryReference,
          assignmentCycle: delivery.assignmentCycle,
          reason,
          sourceOrder: linkedOrder._id.toString(),
          orderReference: linkedOrder.orderReference,
          preservedReservation: true,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const populated = await loadPopulatedDelivery(delivery._id, session);
      return { delivery: serializeDelivery(populated) };
    }

    if (delivery.reservationStatus === RESERVATION_STATUSES.RESERVED) {
      await releaseStockForDelivery({
        deliveryItems: delivery.items,
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        reason: `Rejected by ${driver.fullName}: ${reason}`,
        actingUserId: actingUser._id,
        session,
      });
    }

    await restoreDriverAvailabilityIfAssigned({
      driverId: actingUser._id,
      session,
    });

    const updatedHistory = updateCycleHistoryOutcome(
      delivery.assignmentHistory,
      delivery.assignmentCycle,
      ASSIGNMENT_HISTORY_OUTCOMES.REJECTED,
      now,
      reason
    );

    const updated = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        assignedDeliveryPersonnel: actingUser._id,
        assignmentCycle: delivery.assignmentCycle,
        deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
        assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.CREATED,
          assignmentStatus: ASSIGNMENT_STATUSES.REJECTED,
          reservationStatus: RESERVATION_STATUSES.RELEASED,
          rejectedAt: now,
          rejectionReason: reason,
          lastUpdatedBy: actingUser._id,
          assignmentHistory: updatedHistory,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery state changed concurrently. Please refresh and retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedDelivery: updated });
    }

    await notifyActiveAdmins({
      title: `Assignment Rejected: ${delivery.deliveryReference}`,
      message: `${driver.fullName} rejected delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}). Reason: ${reason}. Reserved stock has been released.`,
      type: NOTIFICATION_TYPES.DELIVERY_REJECTED,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_ASSIGNMENT_REJECTED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `${driver.fullName} rejected delivery ${delivery.deliveryReference} (cycle ${delivery.assignmentCycle}); reserved stock released`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        reason,
        releasedBaseEggs: delivery.totalRequestedBaseEggs,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return { delivery: serializeDelivery(populated) };
  });

  if (txResult?.needsExpiryCleanup) {
    await expireDeliveryAssignmentById({
      deliveryId,
      actingUserId: actingUser._id,
      source: "DRIVER_REJECT_ATTEMPT",
      ipAddress,
    });
    throw AppError.conflict(
      txResult.isOrderOriginated
        ? "This delivery assignment has expired and awaits admin reassignment"
        : "This delivery assignment has expired and the stock reservation was released",
      "ASSIGNMENT_EXPIRED"
    );
  }

  return txResult.delivery;
};

export const reassignDelivery = async ({
  deliveryId,
  deliveryPersonnelId,
  deliveryInstructions,
  adminNotes,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const precheck = await Delivery.findById(deliveryId).lean();
  if (!precheck) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  if (
    precheck.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE &&
    precheck.assignmentExpiresAt &&
    new Date(precheck.assignmentExpiresAt).getTime() <= Date.now()
  ) {
    await expireDeliveryAssignmentById({
      deliveryId,
      actingUserId: actingUser._id,
      source: "ADMIN_REASSIGN_PRECHECK",
      ipAddress,
    });
  }

  return runTransaction(async (session) => {
    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    if (delivery.deliveryStatus === DELIVERY_STATUSES.CANCELLED) {
      throw AppError.conflict(
        "Cancelled deliveries cannot be reassigned",
        "DELIVERY_CANCELLED"
      );
    }

    if (
      delivery.deliveryStatus === DELIVERY_STATUSES.ACCEPTED ||
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.ACCEPTED
    ) {
      throw AppError.conflict(
        "Accepted deliveries cannot be reassigned",
        "DELIVERY_ALREADY_ACCEPTED"
      );
    }

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.ASSIGNED
      ) ||
      !canTransitionAssignmentStatus(
        delivery.assignmentStatus,
        ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
      )
    ) {
      throw AppError.conflict(
        `Delivery in status (${delivery.deliveryStatus} / ${delivery.assignmentStatus}) cannot be reassigned`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const shop = await Shop.findById(delivery.shop).session(session);
    if (!shop || shop.status !== SHOP_STATUSES.ACTIVE) {
      throw AppError.badRequest(
        "Cannot reassign a delivery whose shop is missing or inactive",
        "INACTIVE_SHOP"
      );
    }

    const now = new Date();
    const previousDriverId = delivery.assignedDeliveryPersonnel;

    if (delivery.sourceOrder) {
      const linkedOrder = await verifyLinkedOrderForDeliveryTx({
        delivery,
        expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
        expectedOrderReservationStatus:
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
        session,
      });

      if (
        delivery.dispatchedAt ||
        delivery.deliveryStatus !== DELIVERY_STATUSES.RESERVED ||
        delivery.reservationStatus !== RESERVATION_STATUSES.RESERVED
      ) {
        throw AppError.conflict(
          `Order delivery in status (${delivery.deliveryStatus} / ${delivery.reservationStatus}) is not eligible for manual reassignment`,
          "INVALID_STATUS_TRANSITION"
        );
      }

      const closedAssignmentStatuses = [
        ASSIGNMENT_STATUSES.UNASSIGNED,
        ASSIGNMENT_STATUSES.REJECTED,
        ASSIGNMENT_STATUSES.EXPIRED,
      ];
      const hasOpenAssignment = (delivery.assignmentHistory || []).some(
        (entry) => entry.outcome === ASSIGNMENT_HISTORY_OUTCOMES.PENDING
      );
      if (
        !closedAssignmentStatuses.includes(delivery.assignmentStatus) ||
        hasOpenAssignment
      ) {
        throw AppError.conflict(
          "Previous driver assignment must be closed before reassigning this order delivery",
          "INVALID_STATUS_TRANSITION"
        );
      }

      const newDriver = await verifyAndClaimEligibleDriver({
        driverId: deliveryPersonnelId,
        session,
      });

      const newCycle = delivery.assignmentCycle + 1;
      const expiresAt = computeAssignmentExpiryDate(now);
      const updatedHistory = [...(delivery.assignmentHistory || [])].map(
        (entry) =>
          typeof entry.toObject === "function"
            ? entry.toObject()
            : { ...entry }
      );
      updatedHistory.push({
        cycle: newCycle,
        deliveryPersonnel: newDriver._id,
        assignedBy: actingUser._id,
        assignedAt: now,
        expiresAt,
        outcome: ASSIGNMENT_HISTORY_OUTCOMES.PENDING,
        respondedAt: null,
        reason: null,
      });

      const updated = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          deliveryStatus: DELIVERY_STATUSES.RESERVED,
          reservationStatus: RESERVATION_STATUSES.RESERVED,
          assignmentStatus: { $in: closedAssignmentStatuses },
          __v: delivery.__v,
        },
        {
          $set: {
            assignedDeliveryPersonnel: newDriver._id,
            deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
            assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
            reservationStatus: RESERVATION_STATUSES.RESERVED,
            assignmentCycle: newCycle,
            assignedAt: now,
            assignmentExpiresAt: expiresAt,
            expiredAt: null,
            expiredNotifiedAt: null,
            rejectedAt: null,
            rejectionReason: null,
            lastUpdatedBy: actingUser._id,
            ...(deliveryInstructions !== undefined
              ? { deliveryInstructions }
              : {}),
            ...(adminNotes !== undefined ? { adminNotes } : {}),
            assignmentHistory: updatedHistory,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updated) {
        throw AppError.conflict(
          "Delivery changed concurrently during reassignment. Please retry.",
          "CONCURRENT_DELIVERY_MODIFICATION"
        );
      }

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({
          session,
          updatedDelivery: updated,
          order: linkedOrder,
        });
      }

      await createNotification({
        recipient: newDriver._id,
        title: `Order Delivery Assigned to You: ${delivery.deliveryReference}`,
        message: `You have been assigned order delivery ${delivery.deliveryReference} for ${delivery.shopSnapshot.shopName} (${delivery.totalRequestedBaseEggs} eggs). Please accept or reject within ${getAssignmentExpiryMinutes()} minutes.`,
        type: NOTIFICATION_TYPES.DELIVERY_REASSIGNED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });

      await notifyActiveAdmins({
        title: `Order Delivery Reassigned: ${delivery.deliveryReference}`,
        message: `Order delivery ${delivery.deliveryReference} (${linkedOrder.orderReference}) was manually assigned to ${newDriver.fullName} (cycle ${newCycle}).`,
        type: NOTIFICATION_TYPES.DELIVERY_REASSIGNED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "DELIVERY_REASSIGNED",
        module: "DELIVERIES",
        entityType: "Delivery",
        entityId: delivery._id,
        description: `Reassigned order delivery ${delivery.deliveryReference} (${linkedOrder.orderReference}) to ${newDriver.fullName} (cycle ${newCycle}; existing reservation preserved)`,
        metadata: {
          deliveryReference: delivery.deliveryReference,
          previousDeliveryPersonnelId: previousDriverId,
          newDeliveryPersonnelId: newDriver._id,
          assignmentCycle: newCycle,
          assignmentExpiresAt: expiresAt,
          sourceOrder: linkedOrder._id.toString(),
          orderReference: linkedOrder.orderReference,
          preservedReservation: true,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const populated = await loadPopulatedDelivery(delivery._id, session);
      return serializeDelivery(populated);
    }

    const wasSupersededPending =
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE;

    let updatedHistory = [...(delivery.assignmentHistory || [])].map((entry) =>
      typeof entry.toObject === "function" ? entry.toObject() : { ...entry }
    );

    if (wasSupersededPending) {
      if (delivery.reservationStatus === RESERVATION_STATUSES.RESERVED) {
        await releaseStockForDelivery({
          deliveryItems: delivery.items,
          deliveryId: delivery._id,
          deliveryReference: delivery.deliveryReference,
          assignmentCycle: delivery.assignmentCycle,
          reason: `Superseded prior to reassignment by ${actingUser.fullName}`,
          actingUserId: actingUser._id,
          session,
        });
      }

      await restoreDriverAvailabilityIfAssigned({
        driverId: previousDriverId,
        session,
      });

      updatedHistory = updateCycleHistoryOutcome(
        updatedHistory,
        delivery.assignmentCycle,
        ASSIGNMENT_HISTORY_OUTCOMES.REASSIGNED_SUPERSEDED,
        now,
        "Superseded by admin reassignment"
      );
    }

    const newDriver = await verifyAndClaimEligibleDriver({
      driverId: deliveryPersonnelId,
      session,
    });

    const newCycle = delivery.assignmentCycle + 1;
    await reReserveStockForDelivery({
      deliveryItems: delivery.items,
      deliveryId: delivery._id,
      deliveryReference: delivery.deliveryReference,
      assignmentCycle: newCycle,
      actingUserId: actingUser._id,
      session,
    });

    const expiresAt = computeAssignmentExpiryDate(now);
    updatedHistory.push({
      cycle: newCycle,
      deliveryPersonnel: newDriver._id,
      assignedBy: actingUser._id,
      assignedAt: now,
      expiresAt,
      outcome: ASSIGNMENT_HISTORY_OUTCOMES.PENDING,
      respondedAt: null,
      reason: null,
    });

    const updated = await Delivery.findOneAndUpdate(
      { _id: delivery._id, __v: delivery.__v },
      {
        $set: {
          assignedDeliveryPersonnel: newDriver._id,
          deliveryStatus: DELIVERY_STATUSES.ASSIGNED,
          assignmentStatus: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
          reservationStatus: RESERVATION_STATUSES.RESERVED,
          assignmentCycle: newCycle,
          assignedAt: now,
          assignmentExpiresAt: expiresAt,
          expiredAt: null,
          expiredNotifiedAt: null,
          rejectedAt: null,
          rejectionReason: null,
          lastUpdatedBy: actingUser._id,
          ...(deliveryInstructions !== undefined
            ? { deliveryInstructions }
            : {}),
          ...(adminNotes !== undefined ? { adminNotes } : {}),
          assignmentHistory: updatedHistory,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery changed concurrently during reassignment. Please retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    if (
      wasSupersededPending &&
      previousDriverId &&
      previousDriverId.toString() !== newDriver._id.toString()
    ) {
      await createNotification({
        recipient: previousDriverId,
        title: `Assignment Reassigned: ${delivery.deliveryReference}`,
        message: `Delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) has been reassigned to another delivery person.`,
        type: NOTIFICATION_TYPES.DELIVERY_REASSIGNED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    await createNotification({
      recipient: newDriver._id,
      title: `Delivery Reassigned to You: ${delivery.deliveryReference}`,
      message: `You have been assigned delivery ${delivery.deliveryReference} for ${delivery.shopSnapshot.shopName} (${delivery.totalRequestedBaseEggs} eggs). Please accept or reject within ${getAssignmentExpiryMinutes()} minutes.`,
      type: NOTIFICATION_TYPES.DELIVERY_REASSIGNED,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedDelivery: updated });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_REASSIGNED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `Reassigned delivery ${delivery.deliveryReference} to ${newDriver.fullName} (cycle ${newCycle}, ${delivery.totalRequestedBaseEggs} eggs freshly reserved)`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        previousDeliveryPersonnelId: previousDriverId,
        newDeliveryPersonnelId: newDriver._id,
        assignmentCycle: newCycle,
        assignmentExpiresAt: expiresAt,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return serializeDelivery(populated);
  });
};

export const cancelDelivery = async ({
  deliveryId,
  reason,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    if (delivery.deliveryStatus === DELIVERY_STATUSES.CANCELLED) {
      throw AppError.conflict(
        "Delivery is already cancelled",
        "DELIVERY_ALREADY_CANCELLED"
      );
    }

    if (
      delivery.dispatchedAt ||
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.CANCELLED
      )
    ) {
      throw AppError.conflict(
        `Cannot cancel delivery in status ${delivery.deliveryStatus}`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const now = new Date();
    const assignedDriverId = delivery.assignedDeliveryPersonnel;
    const wasDriverBound =
      Boolean(assignedDriverId) &&
      (delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE ||
        delivery.assignmentStatus === ASSIGNMENT_STATUSES.ACCEPTED);

    if (delivery.sourceOrder) {
      if (delivery.reservationStatus !== RESERVATION_STATUSES.RESERVED) {
        throw AppError.conflict(
          `Cannot cancel order-originated delivery with reservation status ${delivery.reservationStatus}`,
          "INVALID_ORDER_RESERVATION"
        );
      }

      const linkedOrder = await verifyLinkedOrderForDeliveryTx({
        delivery,
        expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
        expectedOrderReservationStatus:
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
        session,
      });

      await releaseStockForDelivery({
        deliveryItems: delivery.items,
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        reason: `Order-originated delivery cancelled by admin: ${reason}`,
        actingUserId: actingUser._id,
        session,
        orderId: linkedOrder._id,
        orderReference: linkedOrder.orderReference,
        operationKeyPrefix: `delivery:${delivery._id.toString()}:order:${linkedOrder._id.toString()}:ORDER_DELIVERY_CANCEL_RELEASE`,
      });

      if (wasDriverBound) {
        await restoreDriverAvailabilityIfAssigned({
          driverId: assignedDriverId,
          session,
        });
      }

      const updatedHistory = wasDriverBound
        ? updateCycleHistoryOutcome(
            delivery.assignmentHistory,
            delivery.assignmentCycle,
            ASSIGNMENT_HISTORY_OUTCOMES.CANCELLED,
            now,
            reason
          )
        : delivery.assignmentHistory;

      const nextAssignmentStatus = wasDriverBound
        ? ASSIGNMENT_STATUSES.UNASSIGNED
        : delivery.assignmentStatus;

      const updated = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          deliveryStatus: {
            $in: [
              DELIVERY_STATUSES.CREATED,
              DELIVERY_STATUSES.RESERVED,
              DELIVERY_STATUSES.ASSIGNED,
              DELIVERY_STATUSES.ACCEPTED,
            ],
          },
          reservationStatus: RESERVATION_STATUSES.RESERVED,
          __v: delivery.__v,
        },
        {
          $set: {
            deliveryStatus: DELIVERY_STATUSES.CANCELLED,
            assignmentStatus: nextAssignmentStatus,
            reservationStatus: RESERVATION_STATUSES.RELEASED,
            assignedDeliveryPersonnel: null,
            assignedAt: null,
            assignmentExpiresAt: null,
            cancelledAt: now,
            cancelledBy: actingUser._id,
            cancellationReason: reason,
            lastUpdatedBy: actingUser._id,
            assignmentHistory: updatedHistory,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updated) {
        throw AppError.conflict(
          "Delivery changed concurrently during cancellation. Please retry.",
          "CONCURRENT_DELIVERY_MODIFICATION"
        );
      }

      await syncOrderOnDeliveryCancelledTx({
        delivery: updated,
        actingUser,
        reason,
        now,
        assignedDriverId,
        session,
      });

      if (wasDriverBound) {
        await createNotification({
          recipient: assignedDriverId,
          title: `Delivery Cancelled: ${delivery.deliveryReference}`,
          message: `Delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) was cancelled. Reason: ${reason}`,
          type: NOTIFICATION_TYPES.DELIVERY_CANCELLED,
          relatedEntityType: "Delivery",
          relatedEntityId: delivery._id,
          session,
          throwOnError: true,
        });
      }

      await recordAuditLog({
        userId: actingUser._id,
        action: "DELIVERY_CANCELLED",
        module: "DELIVERIES",
        entityType: "Delivery",
        entityId: delivery._id,
        description: `Cancelled order delivery ${delivery.deliveryReference} (${linkedOrder.orderReference}). Reason: ${reason}`,
        metadata: {
          deliveryReference: delivery.deliveryReference,
          previousDeliveryStatus: delivery.deliveryStatus,
          previousAssignmentStatus: delivery.assignmentStatus,
          previousDeliveryPersonnelId: assignedDriverId?.toString?.() || null,
          sourceOrder: linkedOrder._id.toString(),
          orderReference: linkedOrder.orderReference,
          releasedReservation: true,
          reason,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({
          session,
          updatedDelivery: updated,
          order: linkedOrder,
        });
      }

      const populated = await loadPopulatedDelivery(delivery._id, session);
      return serializeDelivery(populated);
    }

    if (delivery.reservationStatus === RESERVATION_STATUSES.RESERVED) {
      await releaseStockForDelivery({
        deliveryItems: delivery.items,
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        reason: `Delivery cancelled by admin: ${reason}`,
        actingUserId: actingUser._id,
        session,
      });
    }

    if (wasDriverBound) {
      await restoreDriverAvailabilityIfAssigned({
        driverId: assignedDriverId,
        session,
      });
    }

    const updatedHistory =
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
        ? updateCycleHistoryOutcome(
            delivery.assignmentHistory,
            delivery.assignmentCycle,
            ASSIGNMENT_HISTORY_OUTCOMES.CANCELLED,
            now,
            reason
          )
        : delivery.assignmentHistory;

    const nextAssignmentStatus =
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE ||
      delivery.assignmentStatus === ASSIGNMENT_STATUSES.ACCEPTED
        ? ASSIGNMENT_STATUSES.UNASSIGNED
        : delivery.assignmentStatus;

    const updated = await Delivery.findOneAndUpdate(
      { _id: delivery._id, __v: delivery.__v },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.CANCELLED,
          assignmentStatus: nextAssignmentStatus,
          reservationStatus:
            delivery.reservationStatus === RESERVATION_STATUSES.RESERVED
              ? RESERVATION_STATUSES.RELEASED
              : delivery.reservationStatus,
          cancelledAt: now,
          cancelledBy: actingUser._id,
          cancellationReason: reason,
          lastUpdatedBy: actingUser._id,
          assignmentHistory: updatedHistory,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery changed concurrently during cancellation. Please retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedDelivery: updated });
    }

    if (wasDriverBound) {
      await createNotification({
        recipient: assignedDriverId,
        title: `Delivery Cancelled: ${delivery.deliveryReference}`,
        message: `Delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) was cancelled. Reason: ${reason}`,
        type: NOTIFICATION_TYPES.DELIVERY_CANCELLED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_CANCELLED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `Cancelled delivery ${delivery.deliveryReference}. Reason: ${reason}`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        previousDeliveryStatus: delivery.deliveryStatus,
        previousAssignmentStatus: delivery.assignmentStatus,
        releasedReservation:
          delivery.reservationStatus === RESERVATION_STATUSES.RESERVED,
        reason,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return serializeDelivery(populated);
  });
};

export const dispatchDelivery = async ({
  deliveryId,
  dispatchNotes = "",
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    if (
      idempotencyKey &&
      delivery.deliveryStatus === DELIVERY_STATUSES.DISPATCHED &&
      delivery.dispatchIdempotencyKey === idempotencyKey
    ) {
      const populated = await loadPopulatedDelivery(delivery._id, session);
      return {
        delivery: serializeDelivery(populated),
        idempotentReplay: true,
      };
    }

    if (
      [
        DELIVERY_STATUSES.DISPATCHED,
        DELIVERY_STATUSES.IN_TRANSIT,
        DELIVERY_STATUSES.REACHED_SHOP,
      ].includes(delivery.deliveryStatus)
    ) {
      throw AppError.conflict(
        "Delivery has already been dispatched from the warehouse",
        "ALREADY_DISPATCHED"
      );
    }

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.DISPATCHED
      ) ||
      delivery.assignmentStatus !== ASSIGNMENT_STATUSES.ACCEPTED
    ) {
      throw AppError.conflict(
        `Only accepted deliveries can be dispatched (current status: ${delivery.deliveryStatus} / ${delivery.assignmentStatus})`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (delivery.reservationStatus !== RESERVATION_STATUSES.RESERVED) {
      throw AppError.conflict(
        "Cannot dispatch delivery without an active warehouse reservation",
        "MISSING_STOCK_RESERVATION"
      );
    }

    const assignedDriver = await User.findById(
      delivery.assignedDeliveryPersonnel
    ).session(session);

    if (
      !assignedDriver ||
      assignedDriver.role !== ROLES.DELIVERY_PERSONNEL ||
      assignedDriver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      assignedDriver.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.conflict(
        "Assigned delivery personnel account is no longer active or eligible for dispatch",
        "DRIVER_NOT_ELIGIBLE"
      );
    }

    let linkedOrder = null;
    if (delivery.sourceOrder) {
      linkedOrder = await verifyLinkedOrderForDeliveryTx({
        delivery,
        expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
        expectedOrderReservationStatus:
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
        session,
      });
    }

    const dispatchedItems = await dispatchReservedStockForDelivery({
      deliveryItems: delivery.items,
      deliveryId: delivery._id,
      deliveryReference: delivery.deliveryReference,
      assignmentCycle: delivery.assignmentCycle,
      actingUserId: actingUser._id,
      session,
      orderReference: delivery.sourceOrderReference || null,
    });

    const now = new Date();
    const updated = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        deliveryStatus: DELIVERY_STATUSES.ACCEPTED,
        assignmentStatus: ASSIGNMENT_STATUSES.ACCEPTED,
        reservationStatus: RESERVATION_STATUSES.RESERVED,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.DISPATCHED,
          reservationStatus: RESERVATION_STATUSES.DISPATCHED,
          dispatchedAt: now,
          dispatchedBy: actingUser._id,
          dispatchNotes: dispatchNotes || "",
          dispatchIdempotencyKey: idempotencyKey || null,
          items: dispatchedItems,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery state changed concurrently during dispatch. Please refresh and retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    if (linkedOrder) {
      await syncOrderOnDeliveryDispatchedTx({
        delivery: updated,
        actingUser,
        now,
        session,
      });
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({
        session,
        updatedDelivery: updated,
        order: linkedOrder,
      });
    }

    await createNotification({
      recipient: assignedDriver._id,
      title: `Delivery Dispatched: ${delivery.deliveryReference}`,
      message: `Delivery ${delivery.deliveryReference} for ${delivery.shopSnapshot.shopName} has been dispatched from the warehouse and is ready for you to start the journey.`,
      type: NOTIFICATION_TYPES.DELIVERY_DISPATCHED,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_DISPATCHED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `Confirmed warehouse dispatch for delivery ${delivery.deliveryReference} (${delivery.totalRequestedBaseEggs} eggs deducted from reserved & total inventory)`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        deliveryPersonnelId: assignedDriver._id,
        totalDispatchedBaseEggs: delivery.totalRequestedBaseEggs,
        dispatchNotes: dispatchNotes || "",
        idempotencyKey: idempotencyKey || null,
        ...(linkedOrder
          ? {
              sourceOrder: linkedOrder._id.toString(),
              orderReference: linkedOrder.orderReference,
            }
          : {}),
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return {
      delivery: serializeDelivery(populated),
      idempotentReplay: false,
    };
  });
};

export const startDeliveryJourney = async ({
  deliveryId,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
}) => {
  const precheck = await Delivery.findById(deliveryId)
    .select("assignedDeliveryPersonnel deliveryStatus startIdempotencyKey")
    .lean();

  if (!precheck) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrForbid(precheck, actingUser._id);

  return runTransaction(async (session) => {
    const driver = await User.findById(actingUser._id).session(session);
    if (
      !driver ||
      driver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      driver.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.forbidden(
        "Your account is not active or approved for deliveries"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    assertDriverOwnershipOrForbid(delivery, actingUser._id);

    if (
      idempotencyKey &&
      delivery.deliveryStatus === DELIVERY_STATUSES.IN_TRANSIT &&
      delivery.startIdempotencyKey === idempotencyKey
    ) {
      const populated = await loadPopulatedDelivery(delivery._id, session);
      return {
        delivery: serializeDelivery(populated),
        idempotentReplay: true,
      };
    }

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.IN_TRANSIT
      )
    ) {
      throw AppError.conflict(
        `Cannot start journey while delivery is in ${delivery.deliveryStatus} status; warehouse dispatch must be confirmed first`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const now = new Date();
    const updated = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        assignedDeliveryPersonnel: actingUser._id,
        deliveryStatus: DELIVERY_STATUSES.DISPATCHED,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.IN_TRANSIT,
          startedAt: now,
          startIdempotencyKey: idempotencyKey || null,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery state changed concurrently. Please refresh and retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    await User.findOneAndUpdate(
      {
        _id: actingUser._id,
        role: ROLES.DELIVERY_PERSONNEL,
        accountStatus: ACCOUNT_STATUSES.ACTIVE,
        availabilityStatus: DELIVERY_AVAILABILITY.ASSIGNED,
      },
      { $set: { availabilityStatus: DELIVERY_AVAILABILITY.ON_DELIVERY } },
      { session }
    );

    await notifyActiveAdmins({
      title: `Delivery In Transit: ${delivery.deliveryReference}`,
      message: `${driver.fullName} started the journey for delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}).`,
      type: NOTIFICATION_TYPES.DELIVERY_IN_TRANSIT,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_STARTED_JOURNEY",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `${driver.fullName} started journey for dispatched delivery ${delivery.deliveryReference}`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        startedAt: now,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return {
      delivery: serializeDelivery(populated),
      idempotentReplay: false,
    };
  });
};

export const markReachedShop = async ({
  deliveryId,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
}) => {
  const precheck = await Delivery.findById(deliveryId)
    .select("assignedDeliveryPersonnel deliveryStatus reachedShopIdempotencyKey")
    .lean();

  if (!precheck) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrForbid(precheck, actingUser._id);

  return runTransaction(async (session) => {
    const driver = await User.findById(actingUser._id).session(session);
    if (
      !driver ||
      driver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      driver.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.forbidden(
        "Your account is not active or approved for deliveries"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    assertDriverOwnershipOrForbid(delivery, actingUser._id);

    if (
      idempotencyKey &&
      delivery.deliveryStatus === DELIVERY_STATUSES.REACHED_SHOP &&
      delivery.reachedShopIdempotencyKey === idempotencyKey
    ) {
      const populated = await loadPopulatedDelivery(delivery._id, session);
      return {
        delivery: serializeDelivery(populated),
        idempotentReplay: true,
      };
    }

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.REACHED_SHOP
      )
    ) {
      throw AppError.conflict(
        `Cannot mark arrival at shop while delivery is in ${delivery.deliveryStatus} status; journey must be in transit first`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const now = new Date();
    const updated = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        assignedDeliveryPersonnel: actingUser._id,
        deliveryStatus: DELIVERY_STATUSES.IN_TRANSIT,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.REACHED_SHOP,
          reachedShopAt: now,
          reachedShopIdempotencyKey: idempotencyKey || null,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Delivery state changed concurrently. Please refresh and retry.",
        "CONCURRENT_DELIVERY_MODIFICATION"
      );
    }

    await notifyActiveAdmins({
      title: `Arrived at Shop: ${delivery.deliveryReference}`,
      message: `${driver.fullName} marked arrival at ${delivery.shopSnapshot.shopName} for delivery ${delivery.deliveryReference}.`,
      type: NOTIFICATION_TYPES.DELIVERY_REACHED_SHOP,
      relatedEntityType: "Delivery",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "DELIVERY_REACHED_SHOP",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: `${driver.fullName} reached shop for delivery ${delivery.deliveryReference}`,
      metadata: {
        deliveryReference: delivery.deliveryReference,
        assignmentCycle: delivery.assignmentCycle,
        reachedShopAt: now,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedDelivery(delivery._id, session);
    return {
      delivery: serializeDelivery(populated),
      idempotentReplay: false,
    };
  });
};
