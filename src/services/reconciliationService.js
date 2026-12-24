import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import {
  canTransitionDeliveryStatus,
  canTransitionReconciliationStatus,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  RECONCILIATION_REVIEW_DECISIONS,
  RECONCILIATION_STATUSES,
  RESERVATION_STATUSES,
  RETURN_STATUSES,
} from "../constants/delivery.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import {
  calculateLineBillablePaise,
  sumPaise,
} from "../utils/currency.js";
import { escapeRegex } from "../utils/duration.js";
import { recordAuditLog } from "./auditService.js";
import { serializeDelivery } from "./deliveryService.js";
import { runTransaction } from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";

const serializeUserBasic = (user) => {
  if (!user) return null;
  if (typeof user === "string") return user;
  if (user._id) {
    return {
      id: user._id.toString(),
      fullName: user.fullName,
      email: user.email,
      ...(user.phone !== undefined ? { phone: user.phone } : {}),
      ...(user.role !== undefined ? { role: user.role } : {}),
    };
  }
  return user.toString?.() || null;
};

const serializeItemLine = (item) => ({
  inventoryItem: item.inventoryItem?.toString?.() || item.inventoryItem,
  itemNameSnapshot: item.itemNameSnapshot,
  eggTypeSnapshot: item.eggTypeSnapshot,
  gradeSnapshot: item.gradeSnapshot ?? "",
  requestedQuantitySnapshot: item.requestedQuantitySnapshot,
  requestedUnitSnapshot: item.requestedUnitSnapshot,
  dispatchedEggs: item.dispatchedEggs,
  deliveredEggs: item.deliveredEggs,
  undeliveredEggs: item.undeliveredEggs,
  damagedEggs: item.damagedEggs,
  pendingWarehouseReturnEggs: item.pendingWarehouseReturnEggs,
  pendingDamageWriteOffEggs: item.pendingDamageWriteOffEggs,
  undeliveredReason: item.undeliveredReason ?? "",
  damagedReason: item.damagedReason ?? "",
});

export const serializeReconciliation = (doc) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: plain._id.toString(),
    delivery: plain.delivery?._id
      ? serializeDelivery(plain.delivery)
      : plain.delivery?.toString?.() || null,
    deliveryReference: plain.deliveryReference,
    shop: plain.shop?.toString?.() || plain.shop,
    shopSnapshot: plain.shopSnapshot,
    assignedDeliveryPersonnel: serializeUserBasic(plain.assignedDeliveryPersonnel),
    status: plain.status,
    submissionCount: plain.submissionCount,
    originalSubmittedAt: plain.originalSubmittedAt,
    submittedAt: plain.submittedAt,
    submittedBy: serializeUserBasic(plain.submittedBy),
    reviewedAt: plain.reviewedAt,
    reviewedBy: serializeUserBasic(plain.reviewedBy),
    reviewReason: plain.reviewReason,
    driverNotes: plain.driverNotes ?? "",
    items: (plain.items || []).map(serializeItemLine),
    totals: plain.totals,
    submissions: (plain.submissions || []).map((sub) => ({
      submissionNumber: sub.submissionNumber,
      submittedBy: serializeUserBasic(sub.submittedBy),
      submittedAt: sub.submittedAt,
      driverNotes: sub.driverNotes ?? "",
      items: (sub.items || []).map(serializeItemLine),
      totals: sub.totals,
      reviewDecision: {
        status: sub.reviewDecision?.status || "PENDING",
        reviewedBy: serializeUserBasic(sub.reviewDecision?.reviewedBy),
        reviewedAt: sub.reviewDecision?.reviewedAt || null,
        reason: sub.reviewDecision?.reason || null,
      },
    })),
    reviewHistory: (plain.reviewHistory || []).map((entry) => ({
      submissionNumber: entry.submissionNumber,
      decision: entry.decision,
      reviewedBy: serializeUserBasic(entry.reviewedBy),
      reviewedAt: entry.reviewedAt,
      reason: entry.reason ?? "",
    })),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const populateReconciliationQuery = (query) =>
  query
    .populate("assignedDeliveryPersonnel", "fullName email phone role")
    .populate("submittedBy", "fullName email role")
    .populate("reviewedBy", "fullName email role")
    .populate("submissions.submittedBy", "fullName email role")
    .populate("submissions.reviewDecision.reviewedBy", "fullName email role")
    .populate("reviewHistory.reviewedBy", "fullName email role");

const loadPopulatedReconciliationByDelivery = async (
  deliveryId,
  session = null
) => {
  const query = DeliveryReconciliation.findOne({ delivery: deliveryId });
  if (session) query.session(session);
  return populateReconciliationQuery(query).lean();
};

const loadPopulatedDeliveryForReconciliation = async (
  deliveryId,
  session = null
) => {
  const query = Delivery.findById(deliveryId)
    .populate("shop", "shopName ownerName phone status city")
    .populate(
      "assignedDeliveryPersonnel",
      "fullName email phone role availabilityStatus accountStatus approvalStatus"
    )
    .populate("createdBy", "fullName email role")
    .populate("lastUpdatedBy", "fullName email role")
    .populate("dispatchedBy", "fullName email role")
    .populate("reconciledBy", "fullName email role")
    .populate("items.priceOverriddenBy", "fullName email role")
    .populate("cancelledBy", "fullName email role");
  if (session) query.session(session);
  return query.lean();
};

const assertDriverOwnershipOrForbid = (delivery, driverId) => {
  const assignedId =
    delivery.assignedDeliveryPersonnel?._id?.toString?.() ||
    delivery.assignedDeliveryPersonnel?.toString?.() ||
    null;

  if (!assignedId || assignedId !== driverId.toString()) {
    throw AppError.forbidden(
      "You are not authorized to access or submit reconciliation for this delivery"
    );
  }
};

const buildAndValidateReconciledLines = (delivery, submittedItems) => {
  const authItems = delivery.items || [];
  if (!Array.isArray(submittedItems) || submittedItems.length === 0) {
    throw AppError.badRequest(
      "Reconciliation must include all delivery line items",
      "INCOMPLETE_RECONCILIATION_ITEMS"
    );
  }

  const authMap = new Map(
    authItems.map((item) => [item.inventoryItem.toString(), item])
  );
  const seenIds = new Set();
  const reconciledItems = [];

  let totalDispatched = 0;
  let totalDelivered = 0;
  let totalUndelivered = 0;
  let totalDamaged = 0;

  for (const inputLine of submittedItems) {
    const itemId = inputLine.inventoryItemId?.toString();
    if (!itemId || !authMap.has(itemId)) {
      throw AppError.badRequest(
        "Submitted reconciliation includes an unknown inventory product line",
        "INVALID_RECONCILIATION_ITEM"
      );
    }

    if (seenIds.has(itemId)) {
      throw AppError.badRequest(
        "Duplicate inventory product lines are not allowed in reconciliation",
        "DUPLICATE_RECONCILIATION_ITEMS"
      );
    }
    seenIds.add(itemId);

    const authItem = authMap.get(itemId);
    const dispatchedEggs =
      authItem.dispatchedEggs > 0
        ? authItem.dispatchedEggs
        : authItem.neededEggs;

    const { deliveredEggs, undeliveredEggs, damagedEggs } = inputLine;

    for (const [label, val] of [
      ["deliveredEggs", deliveredEggs],
      ["undeliveredEggs", undeliveredEggs],
      ["damagedEggs", damagedEggs],
    ]) {
      if (!Number.isInteger(val) || val < 0) {
        throw AppError.badRequest(
          `${label} for "${authItem.itemNameSnapshot}" must be a non-negative whole number`,
          "INVALID_RECONCILIATION_QUANTITY"
        );
      }
    }

    if (deliveredEggs > dispatchedEggs) {
      throw AppError.badRequest(
        `Delivered quantity (${deliveredEggs}) cannot exceed dispatched quantity (${dispatchedEggs}) for "${authItem.itemNameSnapshot}"`,
        "DELIVERED_EXCEEDS_DISPATCHED"
      );
    }

    if (undeliveredEggs > dispatchedEggs) {
      throw AppError.badRequest(
        `Undelivered quantity (${undeliveredEggs}) cannot exceed dispatched quantity (${dispatchedEggs}) for "${authItem.itemNameSnapshot}"`,
        "UNDELIVERED_EXCEEDS_DISPATCHED"
      );
    }

    if (damagedEggs > dispatchedEggs) {
      throw AppError.badRequest(
        `Damaged quantity (${damagedEggs}) cannot exceed dispatched quantity (${dispatchedEggs}) for "${authItem.itemNameSnapshot}"`,
        "DAMAGED_EXCEEDS_DISPATCHED"
      );
    }

    const lineSum = deliveredEggs + undeliveredEggs + damagedEggs;
    if (lineSum !== dispatchedEggs) {
      throw AppError.badRequest(
        `Quantity mismatch for "${authItem.itemNameSnapshot}": delivered (${deliveredEggs}) + undelivered (${undeliveredEggs}) + damaged (${damagedEggs}) = ${lineSum}, expected ${dispatchedEggs}`,
        "QUANTITY_MISMATCH"
      );
    }

    const undeliveredReason = (inputLine.undeliveredReason || "").trim();
    const damagedReason = (inputLine.damagedReason || "").trim();

    if (undeliveredEggs > 0 && undeliveredReason.length < 3) {
      throw AppError.badRequest(
        `A valid reason (minimum 3 characters) is required for undelivered eggs on "${authItem.itemNameSnapshot}"`,
        "UNDELIVERED_REASON_REQUIRED"
      );
    }

    if (damagedEggs > 0 && damagedReason.length < 3) {
      throw AppError.badRequest(
        `A valid reason (minimum 3 characters) is required for damaged eggs on "${authItem.itemNameSnapshot}"`,
        "DAMAGED_REASON_REQUIRED"
      );
    }

    reconciledItems.push({
      inventoryItem: authItem.inventoryItem,
      itemNameSnapshot: authItem.itemNameSnapshot,
      eggTypeSnapshot: authItem.eggTypeSnapshot,
      gradeSnapshot: authItem.gradeSnapshot ?? "",
      requestedQuantitySnapshot: authItem.requestedQuantity,
      requestedUnitSnapshot: authItem.requestedUnit,
      dispatchedEggs,
      deliveredEggs,
      undeliveredEggs,
      damagedEggs,
      pendingWarehouseReturnEggs: undeliveredEggs,
      pendingDamageWriteOffEggs: damagedEggs,
      undeliveredReason: undeliveredEggs > 0 ? undeliveredReason : "",
      damagedReason: damagedEggs > 0 ? damagedReason : "",
    });

    totalDispatched += dispatchedEggs;
    totalDelivered += deliveredEggs;
    totalUndelivered += undeliveredEggs;
    totalDamaged += damagedEggs;
  }

  if (seenIds.size !== authItems.length) {
    throw AppError.badRequest(
      "Every dispatched product line must be reconciled before submission",
      "INCOMPLETE_RECONCILIATION_ITEMS"
    );
  }

  return {
    items: reconciledItems,
    totals: {
      dispatchedEggs: totalDispatched,
      deliveredEggs: totalDelivered,
      undeliveredEggs: totalUndelivered,
      damagedEggs: totalDamaged,
      pendingWarehouseReturnEggs: totalUndelivered,
      pendingDamageWriteOffEggs: totalDamaged,
    },
  };
};

export const getReconciliationForDelivery = async ({
  deliveryId,
  actingUser,
}) => {
  const delivery = await loadPopulatedDeliveryForReconciliation(deliveryId);
  if (!delivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  if (actingUser.role === ROLES.DELIVERY_PERSONNEL) {
    assertDriverOwnershipOrForbid(delivery, actingUser._id);
  }

  const reconciliation = await loadPopulatedReconciliationByDelivery(
    delivery._id
  );
  const currentStatus =
    reconciliation?.status ||
    delivery.reconciliationStatus ||
    RECONCILIATION_STATUSES.NOT_SUBMITTED;

  return {
    delivery: serializeDelivery(delivery),
    reconciliation: reconciliation
      ? serializeReconciliation(reconciliation)
      : null,
    eligibility: {
      currentStatus,
      canSubmitInitial:
        delivery.deliveryStatus === DELIVERY_STATUSES.REACHED_SHOP &&
        !reconciliation &&
        currentStatus === RECONCILIATION_STATUSES.NOT_SUBMITTED,
      canResubmit:
        delivery.deliveryStatus === DELIVERY_STATUSES.REACHED_SHOP &&
        currentStatus === RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION,
      canReview:
        delivery.deliveryStatus === DELIVERY_STATUSES.REACHED_SHOP &&
        [
          RECONCILIATION_STATUSES.SUBMITTED,
          RECONCILIATION_STATUSES.RESUBMITTED,
        ].includes(currentStatus),
    },
  };
};

export const listReconciliations = async ({
  status,
  pendingReview,
  deliveryPersonnelId,
  shopId,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (pendingReview === "true") {
    filter.status = {
      $in: [
        RECONCILIATION_STATUSES.SUBMITTED,
        RECONCILIATION_STATUSES.RESUBMITTED,
      ],
    };
  } else if (status) {
    filter.status = status;
  }

  if (deliveryPersonnelId) {
    filter.assignedDeliveryPersonnel = deliveryPersonnelId;
  }
  if (shopId) {
    filter.shop = shopId;
  }
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { deliveryReference: pattern },
      { "shopSnapshot.shopName": pattern },
      { "shopSnapshot.city": pattern },
    ];
  }

  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    populateReconciliationQuery(
      DeliveryReconciliation.find(filter)
        .sort({ updatedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
    ).lean(),
    DeliveryReconciliation.countDocuments(filter),
  ]);

  return {
    reconciliations: rows.map(serializeReconciliation),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const submitReconciliation = async ({
  deliveryId,
  payload,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const precheck = await Delivery.findById(deliveryId)
    .select("assignedDeliveryPersonnel")
    .lean();
  if (!precheck) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }
  assertDriverOwnershipOrForbid(precheck, actingUser._id);

  try {
    return await runTransaction(async (session) => {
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

      const existingRec = await DeliveryReconciliation.findOne({
        delivery: delivery._id,
      }).session(session);

      if (existingRec) {
        const latestSubmission =
          existingRec.submissions[existingRec.submissions.length - 1];
        if (
          idempotencyKey &&
          latestSubmission?.idempotencyKey === idempotencyKey &&
          existingRec.status === RECONCILIATION_STATUSES.SUBMITTED
        ) {
          const [popDelivery, popRec] = await Promise.all([
            loadPopulatedDeliveryForReconciliation(delivery._id, session),
            loadPopulatedReconciliationByDelivery(delivery._id, session),
          ]);
          return {
            delivery: serializeDelivery(popDelivery),
            reconciliation: serializeReconciliation(popRec),
            idempotentReplay: true,
          };
        }

        throw AppError.conflict(
          "Initial reconciliation has already been submitted for this delivery",
          "RECONCILIATION_ALREADY_SUBMITTED"
        );
      }

      if (
        delivery.deliveryStatus !== DELIVERY_STATUSES.REACHED_SHOP ||
        delivery.reservationStatus !== RESERVATION_STATUSES.DISPATCHED
      ) {
        throw AppError.conflict(
          `Reconciliation can only be submitted after delivery reaches REACHED_SHOP status with dispatched inventory (current: ${delivery.deliveryStatus})`,
          "INVALID_STATUS_TRANSITION"
        );
      }

      if (
        !canTransitionReconciliationStatus(
          delivery.reconciliationStatus,
          RECONCILIATION_STATUSES.SUBMITTED
        )
      ) {
        throw AppError.conflict(
          `Cannot submit initial reconciliation from ${delivery.reconciliationStatus}`,
          "INVALID_RECONCILIATION_TRANSITION"
        );
      }

      const { items, totals } = buildAndValidateReconciledLines(
        delivery,
        payload.items
      );
      const driverNotes = (payload.driverNotes || "").trim();
      const now = new Date();

      const [createdRec] = await DeliveryReconciliation.create(
        [
          {
            delivery: delivery._id,
            deliveryReference: delivery.deliveryReference,
            shop: delivery.shop,
            shopSnapshot: {
              shopName: delivery.shopSnapshot.shopName,
              ownerName: delivery.shopSnapshot.ownerName,
              phone: delivery.shopSnapshot.phone,
              address: delivery.shopSnapshot.address,
              area: delivery.shopSnapshot.area ?? "",
              city: delivery.shopSnapshot.city,
            },
            assignedDeliveryPersonnel: delivery.assignedDeliveryPersonnel,
            status: RECONCILIATION_STATUSES.SUBMITTED,
            submissionCount: 1,
            originalSubmittedAt: now,
            submittedAt: now,
            submittedBy: actingUser._id,
            driverNotes,
            items,
            totals,
            submissions: [
              {
                submissionNumber: 1,
                submittedBy: actingUser._id,
                submittedAt: now,
                driverNotes,
                idempotencyKey: idempotencyKey || null,
                items,
                totals,
                reviewDecision: {
                  status: RECONCILIATION_REVIEW_DECISIONS.PENDING,
                  reviewedBy: null,
                  reviewedAt: null,
                  reason: null,
                },
              },
            ],
            reviewHistory: [],
          },
        ],
        { session }
      );

      const updatedDelivery = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          assignedDeliveryPersonnel: actingUser._id,
          deliveryStatus: DELIVERY_STATUSES.REACHED_SHOP,
          reconciliationStatus: RECONCILIATION_STATUSES.NOT_SUBMITTED,
          __v: delivery.__v,
        },
        {
          $set: {
            reconciliation: createdRec._id,
            reconciliationStatus: RECONCILIATION_STATUSES.SUBMITTED,
            reconciliationSubmittedAt: now,
            lastUpdatedBy: actingUser._id,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedDelivery) {
        throw AppError.conflict(
          "Delivery changed concurrently while submitting reconciliation. Please retry.",
          "CONCURRENT_RECONCILIATION_MODIFICATION"
        );
      }

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({ session, createdReconciliation: createdRec });
      }

      await notifyActiveAdmins({
        title: `Reconciliation Submitted: ${delivery.deliveryReference}`,
        message: `${driver.fullName} submitted delivered quantity reconciliation for ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}).`,
        type: NOTIFICATION_TYPES.RECONCILIATION_SUBMITTED,
        relatedEntityType: "DeliveryReconciliation",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "RECONCILIATION_SUBMITTED",
        module: "RECONCILIATIONS",
        entityType: "DeliveryReconciliation",
        entityId: createdRec._id,
        description: `${driver.fullName} submitted quantity reconciliation #1 for ${delivery.deliveryReference}`,
        metadata: {
          deliveryId: delivery._id,
          deliveryReference: delivery.deliveryReference,
          submissionNumber: 1,
          totals,
          idempotencyKey: idempotencyKey || null,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const [popDelivery, popRec] = await Promise.all([
        loadPopulatedDeliveryForReconciliation(delivery._id, session),
        loadPopulatedReconciliationByDelivery(delivery._id, session),
      ]);

      return {
        delivery: serializeDelivery(popDelivery),
        reconciliation: serializeReconciliation(popRec),
        idempotentReplay: false,
      };
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.delivery) {
      throw AppError.conflict(
        "Reconciliation has already been submitted for this delivery",
        "RECONCILIATION_ALREADY_SUBMITTED"
      );
    }
    throw error;
  }
};

export const resubmitReconciliation = async ({
  deliveryId,
  payload,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const precheck = await Delivery.findById(deliveryId)
    .select("assignedDeliveryPersonnel")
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

    const rec = await DeliveryReconciliation.findOne({
      delivery: delivery._id,
    }).session(session);
    if (!rec) {
      throw AppError.notFound(
        "Initial reconciliation record not found; submit initial reconciliation first",
        "RECONCILIATION_NOT_FOUND"
      );
    }

    const latestSubmission = rec.submissions[rec.submissions.length - 1];
    if (
      idempotencyKey &&
      latestSubmission?.idempotencyKey === idempotencyKey &&
      rec.status === RECONCILIATION_STATUSES.RESUBMITTED
    ) {
      const [popDelivery, popRec] = await Promise.all([
        loadPopulatedDeliveryForReconciliation(delivery._id, session),
        loadPopulatedReconciliationByDelivery(delivery._id, session),
      ]);
      return {
        delivery: serializeDelivery(popDelivery),
        reconciliation: serializeReconciliation(popRec),
        idempotentReplay: true,
      };
    }

    if (delivery.deliveryStatus !== DELIVERY_STATUSES.REACHED_SHOP) {
      throw AppError.conflict(
        `Cannot resubmit reconciliation when delivery status is ${delivery.deliveryStatus}`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (
      !canTransitionReconciliationStatus(
        rec.status,
        RECONCILIATION_STATUSES.RESUBMITTED
      )
    ) {
      throw AppError.conflict(
        `Reconciliation can only be resubmitted after RETURNED_FOR_CORRECTION (current: ${rec.status})`,
        "INVALID_RECONCILIATION_TRANSITION"
      );
    }

    const { items, totals } = buildAndValidateReconciledLines(
      delivery,
      payload.items
    );
    const driverNotes = (payload.driverNotes || "").trim();
    const now = new Date();
    const nextNumber = rec.submissionCount + 1;

    const updated = await DeliveryReconciliation.findOneAndUpdate(
      {
        _id: rec._id,
        status: RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION,
        __v: rec.__v,
      },
      {
        $set: {
          status: RECONCILIATION_STATUSES.RESUBMITTED,
          submissionCount: nextNumber,
          submittedAt: now,
          submittedBy: actingUser._id,
          driverNotes,
          items,
          totals,
        },
        $push: {
          submissions: {
            submissionNumber: nextNumber,
            submittedBy: actingUser._id,
            submittedAt: now,
            driverNotes,
            idempotencyKey: idempotencyKey || null,
            items,
            totals,
            reviewDecision: {
              status: RECONCILIATION_REVIEW_DECISIONS.PENDING,
              reviewedBy: null,
              reviewedAt: null,
              reason: null,
            },
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Reconciliation state changed concurrently. Please refresh and retry.",
        "CONCURRENT_RECONCILIATION_MODIFICATION"
      );
    }

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        deliveryStatus: DELIVERY_STATUSES.REACHED_SHOP,
        reconciliationStatus: RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION,
        __v: delivery.__v,
      },
      {
        $set: {
          reconciliationStatus: RECONCILIATION_STATUSES.RESUBMITTED,
          reconciliationSubmittedAt: now,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery state changed concurrently during resubmission. Please retry.",
        "CONCURRENT_RECONCILIATION_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedReconciliation: updated });
    }

    await notifyActiveAdmins({
      title: `Reconciliation Resubmitted: ${delivery.deliveryReference}`,
      message: `${driver.fullName} resubmitted corrected quantity reconciliation for ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}).`,
      type: NOTIFICATION_TYPES.RECONCILIATION_RESUBMITTED,
      relatedEntityType: "DeliveryReconciliation",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "RECONCILIATION_RESUBMITTED",
      module: "RECONCILIATIONS",
      entityType: "DeliveryReconciliation",
      entityId: rec._id,
      description: `${driver.fullName} submitted corrected reconciliation #${nextNumber} for ${delivery.deliveryReference}`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        submissionNumber: nextNumber,
        totals,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const [popDelivery, popRec] = await Promise.all([
      loadPopulatedDeliveryForReconciliation(delivery._id, session),
      loadPopulatedReconciliationByDelivery(delivery._id, session),
    ]);

    return {
      delivery: serializeDelivery(popDelivery),
      reconciliation: serializeReconciliation(popRec),
      idempotentReplay: false,
    };
  });
};

const applyAdminReconciliationReview = async ({
  deliveryId,
  targetStatus,
  decisionType,
  notificationType,
  auditAction,
  reason = "",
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

    const rec = await DeliveryReconciliation.findOne({
      delivery: delivery._id,
    }).session(session);
    if (!rec) {
      throw AppError.notFound(
        "No reconciliation submission found for this delivery",
        "RECONCILIATION_NOT_FOUND"
      );
    }

    const latestReview = rec.reviewHistory[rec.reviewHistory.length - 1];
    if (
      idempotencyKey &&
      latestReview?.idempotencyKey === idempotencyKey &&
      rec.status === targetStatus
    ) {
      const [popDelivery, popRec] = await Promise.all([
        loadPopulatedDeliveryForReconciliation(delivery._id, session),
        loadPopulatedReconciliationByDelivery(delivery._id, session),
      ]);
      return {
        delivery: serializeDelivery(popDelivery),
        reconciliation: serializeReconciliation(popRec),
        idempotentReplay: true,
      };
    }

    if (!canTransitionReconciliationStatus(rec.status, targetStatus)) {
      throw AppError.conflict(
        `Cannot transition reconciliation from ${rec.status} to ${targetStatus}`,
        "INVALID_RECONCILIATION_TRANSITION"
      );
    }

    if (
      targetStatus === RECONCILIATION_STATUSES.APPROVED &&
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.RECONCILED
      )
    ) {
      throw AppError.conflict(
        `Delivery in ${delivery.deliveryStatus} status cannot transition to RECONCILED`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const now = new Date();
    const cleanedReason = (reason || "").trim();
    const updatedSubmissions = (rec.submissions || []).map((entry, idx) => {
      const plain =
        typeof entry.toObject === "function" ? entry.toObject() : { ...entry };
      if (idx === rec.submissions.length - 1) {
        return {
          ...plain,
          reviewDecision: {
            status: decisionType,
            reviewedBy: actingUser._id,
            reviewedAt: now,
            reason: cleanedReason || null,
          },
        };
      }
      return plain;
    });

    const updatedRec = await DeliveryReconciliation.findOneAndUpdate(
      {
        _id: rec._id,
        status: {
          $in: [
            RECONCILIATION_STATUSES.SUBMITTED,
            RECONCILIATION_STATUSES.RESUBMITTED,
          ],
        },
        __v: rec.__v,
      },
      {
        $set: {
          status: targetStatus,
          reviewedAt: now,
          reviewedBy: actingUser._id,
          reviewReason: cleanedReason || null,
          submissions: updatedSubmissions,
        },
        $push: {
          reviewHistory: {
            submissionNumber: rec.submissionCount,
            decision: decisionType,
            reviewedBy: actingUser._id,
            reviewedAt: now,
            reason: cleanedReason,
            idempotencyKey: idempotencyKey || null,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedRec) {
      throw AppError.conflict(
        "Reconciliation was already reviewed concurrently. Please refresh.",
        "CONCURRENT_RECONCILIATION_MODIFICATION"
      );
    }

    let approvedFinancialFields = {};
    if (targetStatus === RECONCILIATION_STATUSES.APPROVED) {
      const deliveryPriceMap = new Map(
        (delivery.items || []).map((di) => [
          di.inventoryItem.toString(),
          di.pricePerEggPaise ?? null,
        ])
      );
      const allItemsPriced = (rec.items || []).every((ri) => {
        const unitPrice = deliveryPriceMap.get(ri.inventoryItem.toString());
        return Number.isInteger(unitPrice) && unitPrice >= 1;
      });

      if (allItemsPriced) {
        const totalAmountDuePaise = sumPaise(
          (rec.items || []).map((ri) =>
            calculateLineBillablePaise(
              ri.deliveredEggs,
              deliveryPriceMap.get(ri.inventoryItem.toString())
            )
          )
        );
        approvedFinancialFields = {
          totalAmountDuePaise,
          verifiedPaidPaise: 0,
          pendingVerificationPaise: 0,
          rejectedPaymentPaise: 0,
          outstandingPaise: totalAmountDuePaise,
          paymentStatus:
            totalAmountDuePaise === 0
              ? DELIVERY_PAYMENT_STATUSES.PAID
              : DELIVERY_PAYMENT_STATUSES.UNPAID,
        };
      } else {
        approvedFinancialFields = {
          totalAmountDuePaise: null,
          verifiedPaidPaise: 0,
          pendingVerificationPaise: 0,
          rejectedPaymentPaise: 0,
          outstandingPaise: null,
          paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
        };
      }
    }

    const initialReturnStatus =
      targetStatus === RECONCILIATION_STATUSES.APPROVED
        ? (rec.totals?.undeliveredEggs ?? 0) === 0
          ? RETURN_STATUSES.NOT_REQUIRED
          : RETURN_STATUSES.PENDING_RETURN
        : null;

    const deliveryUpdate = {
      reconciliationStatus: targetStatus,
      lastUpdatedBy: actingUser._id,
      ...(targetStatus === RECONCILIATION_STATUSES.APPROVED
        ? {
            deliveryStatus: DELIVERY_STATUSES.RECONCILED,
            reconciledAt: now,
            reconciledBy: actingUser._id,
            returnStatus: initialReturnStatus,
            ...approvedFinancialFields,
          }
        : {}),
    };

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        reconciliationStatus: {
          $in: [
            RECONCILIATION_STATUSES.SUBMITTED,
            RECONCILIATION_STATUSES.RESUBMITTED,
          ],
        },
        __v: delivery.__v,
      },
      {
        $set: deliveryUpdate,
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery changed concurrently during review. Please refresh and retry.",
        "CONCURRENT_RECONCILIATION_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedReconciliation: updatedRec });
    }

    const actionVerb =
      targetStatus === RECONCILIATION_STATUSES.APPROVED
        ? "approved"
        : targetStatus === RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION
        ? "returned for correction"
        : "rejected";

    await createNotification({
      recipient: delivery.assignedDeliveryPersonnel,
      title: `Reconciliation ${actionVerb.charAt(0).toUpperCase() + actionVerb.slice(1)}: ${delivery.deliveryReference}`,
      message: `Quantity reconciliation for delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) was ${actionVerb}.`,
      type: notificationType,
      relatedEntityType: "DeliveryReconciliation",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: auditAction,
      module: "RECONCILIATIONS",
      entityType: "DeliveryReconciliation",
      entityId: rec._id,
      description: `Administrator ${actionVerb} reconciliation #${rec.submissionCount} for delivery ${delivery.deliveryReference}`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        submissionNumber: rec.submissionCount,
        decision: decisionType,
        reason: cleanedReason || null,
        totals: rec.totals,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const [popDelivery, popRec] = await Promise.all([
      loadPopulatedDeliveryForReconciliation(delivery._id, session),
      loadPopulatedReconciliationByDelivery(delivery._id, session),
    ]);

    return {
      delivery: serializeDelivery(popDelivery),
      reconciliation: serializeReconciliation(popRec),
      idempotentReplay: false,
    };
  });
};

export const approveReconciliation = ({
  deliveryId,
  notes = "",
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) =>
  applyAdminReconciliationReview({
    deliveryId,
    targetStatus: RECONCILIATION_STATUSES.APPROVED,
    decisionType: RECONCILIATION_REVIEW_DECISIONS.APPROVED,
    notificationType: NOTIFICATION_TYPES.RECONCILIATION_APPROVED,
    auditAction: "RECONCILIATION_APPROVED",
    reason: notes,
    idempotencyKey,
    actingUser,
    ipAddress,
    beforeCommitHook,
  });

export const returnReconciliationForCorrection = ({
  deliveryId,
  reason,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
}) =>
  applyAdminReconciliationReview({
    deliveryId,
    targetStatus: RECONCILIATION_STATUSES.RETURNED_FOR_CORRECTION,
    decisionType: RECONCILIATION_REVIEW_DECISIONS.RETURNED_FOR_CORRECTION,
    notificationType:
      NOTIFICATION_TYPES.RECONCILIATION_RETURNED_FOR_CORRECTION,
    auditAction: "RECONCILIATION_RETURNED_FOR_CORRECTION",
    reason,
    idempotencyKey,
    actingUser,
    ipAddress,
  });

export const rejectReconciliation = ({
  deliveryId,
  reason,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
}) =>
  applyAdminReconciliationReview({
    deliveryId,
    targetStatus: RECONCILIATION_STATUSES.REJECTED,
    decisionType: RECONCILIATION_REVIEW_DECISIONS.REJECTED,
    notificationType: NOTIFICATION_TYPES.RECONCILIATION_REJECTED,
    auditAction: "RECONCILIATION_REJECTED",
    reason,
    idempotencyKey,
    actingUser,
    ipAddress,
  });
