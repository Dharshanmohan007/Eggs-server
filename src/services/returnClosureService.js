import {
  ACCOUNT_STATUSES,
  ADMIN_ROLES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import {
  ACTIVE_DRIVER_DELIVERY_STATUSES,
  canTransitionDeliveryStatus,
  canTransitionReturnStatus,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  RECONCILIATION_STATUSES,
  RETURN_INSPECTION_DECISIONS,
  RETURN_STATUSES,
  WAREHOUSE_SURPLUS_CLASSIFICATION_LIST,
  WAREHOUSE_VARIANCE_TYPES,
} from "../constants/delivery.js";
import { INVENTORY_MOVEMENT_TYPES } from "../constants/inventory.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import InventoryMovement from "../models/InventoryMovement.js";
import PaymentRecord from "../models/PaymentRecord.js";
import User from "../models/User.js";
import WarehouseReturn, {
  assertReturnAccountingInvariants,
} from "../models/WarehouseReturn.js";
import AppError from "../utils/AppError.js";
import { formatPaiseToInr } from "../utils/currency.js";
import { escapeRegex } from "../utils/duration.js";
import { recordAuditLog } from "./auditService.js";
import { serializeDelivery } from "./deliveryService.js";
import {
  processWarehouseReturnInventory,
  recordReconciledDamageWriteOffs,
  runTransaction,
  serializeMovement,
} from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";
import { syncOrderOnDeliveryCompletedTx } from "./orderDeliverySyncService.js";
import {
  computeAuthoritativeBilling,
  computePaymentBalancesFromRecords,
} from "./paymentService.js";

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
    };
  }
  return user.toString?.() || null;
};

export const serializeWarehouseReturn = (doc) => {
  if (!doc) return null;
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: plain._id.toString(),
    delivery: plain.delivery?._id
      ? serializeDelivery(plain.delivery)
      : plain.delivery?.toString?.() || null,
    deliveryReference: plain.deliveryReference,
    reconciliation: plain.reconciliation?.toString?.() || plain.reconciliation,
    shop: plain.shop?.toString?.() || plain.shop,
    shopSnapshot: plain.shopSnapshot,
    assignedDeliveryPersonnel: serializeUserRef(plain.assignedDeliveryPersonnel),
    status: plain.status,
    submissionCount: plain.submissionCount,
    originalSubmittedAt: plain.originalSubmittedAt,
    submittedAt: plain.submittedAt,
    submittedBy: serializeUserRef(plain.submittedBy),
    driverNotes: plain.driverNotes ?? "",
    inspectedAt: plain.inspectedAt || null,
    inspectedBy: serializeUserRef(plain.inspectedBy),
    inspectionReason: plain.inspectionReason ?? null,
    inspectionNotes: plain.inspectionNotes ?? "",
    hasDiscrepancy: Boolean(plain.hasDiscrepancy),
    hasShortage: Boolean(plain.hasShortage),
    hasSurplus: Boolean(plain.hasSurplus),
    items: (plain.items || []).map((item) => ({
      inventoryItem: item.inventoryItem?.toString?.() || item.inventoryItem,
      itemNameSnapshot: item.itemNameSnapshot,
      eggTypeSnapshot: item.eggTypeSnapshot,
      gradeSnapshot: item.gradeSnapshot ?? "",
      approvedUndeliveredEggs: item.approvedUndeliveredEggs,
      approvedReconciledDamagedEggs: item.approvedReconciledDamagedEggs ?? 0,
      driverReturnedEggs: item.driverReturnedEggs,
      driverShortageEggs: item.driverShortageEggs,
      driverDiscrepancyReason: item.driverDiscrepancyReason ?? "",
      warehouseReceivedEggs: item.warehouseReceivedEggs ?? null,
      acceptedSoundEggs: item.acceptedSoundEggs ?? null,
      rejectedDamagedEggs: item.rejectedDamagedEggs ?? null,
      warehouseVarianceEggs: item.warehouseVarianceEggs ?? null,
      varianceType: item.varianceType ?? null,
      warehouseShortageEggs: item.warehouseShortageEggs ?? null,
      warehouseSurplusEggs: item.warehouseSurplusEggs ?? null,
      surplusAuthorized: Boolean(item.surplusAuthorized),
      surplusClassification: item.surplusClassification ?? null,
      surplusReason: item.surplusReason ?? "",
      surplusAuthorizedBy: serializeUserRef(item.surplusAuthorizedBy),
      surplusAuthorizedAt: item.surplusAuthorizedAt || null,
      finalMissingEggs: item.finalMissingEggs ?? null,
      discrepancyReason: item.discrepancyReason ?? "",
      damageInspectionReason: item.damageInspectionReason ?? "",
    })),
    totals: plain.totals,
    inventoryMovementIds: (plain.inventoryMovementIds || []).map((id) =>
      id?.toString?.() || id
    ),
    submissions: (plain.submissions || []).map((sub) => ({
      submissionNumber: sub.submissionNumber,
      submittedBy: serializeUserRef(sub.submittedBy),
      submittedAt: sub.submittedAt,
      driverNotes: sub.driverNotes ?? "",
      items: (sub.items || []).map((sItem) => ({
        inventoryItem: sItem.inventoryItem?.toString?.() || sItem.inventoryItem,
        itemNameSnapshot: sItem.itemNameSnapshot,
        approvedUndeliveredEggs: sItem.approvedUndeliveredEggs,
        driverReturnedEggs: sItem.driverReturnedEggs,
        driverShortageEggs: sItem.driverShortageEggs,
        driverDiscrepancyReason: sItem.driverDiscrepancyReason ?? "",
      })),
      inspectionDecision: {
        status: sub.inspectionDecision?.status || RETURN_INSPECTION_DECISIONS.PENDING,
        inspectedBy: serializeUserRef(sub.inspectionDecision?.inspectedBy),
        inspectedAt: sub.inspectionDecision?.inspectedAt || null,
        reason: sub.inspectionDecision?.reason || null,
      },
    })),
    inspectionHistory: (plain.inspectionHistory || []).map((hist) => ({
      submissionNumber: hist.submissionNumber,
      decision: hist.decision,
      inspectedBy: serializeUserRef(hist.inspectedBy),
      inspectedAt: hist.inspectedAt,
      reason: hist.reason ?? "",
      notes: hist.notes ?? "",
      totals: hist.totals || null,
    })),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const populateDeliveryFull = (query) =>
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
    .populate("cancelledBy", "fullName email role");

const populateWarehouseReturn = (query) =>
  query
    .populate("assignedDeliveryPersonnel", "fullName email phone availabilityStatus")
    .populate("submittedBy", "fullName email role")
    .populate("inspectedBy", "fullName email role")
    .populate("items.surplusAuthorizedBy", "fullName email role")
    .populate("submissions.submittedBy", "fullName email role")
    .populate("submissions.inspectionDecision.inspectedBy", "fullName email role")
    .populate("inspectionHistory.inspectedBy", "fullName email role");

const loadPopulatedDelivery = async (deliveryId, session = null) => {
  const query = populateDeliveryFull(Delivery.findById(deliveryId));
  if (session) query.session(session);
  return query.lean();
};

const loadPopulatedReturnByDelivery = async (deliveryId, session = null) => {
  const query = populateWarehouseReturn(
    WarehouseReturn.findOne({ delivery: deliveryId })
  );
  if (session) query.session(session);
  return query.lean();
};

const assertDriverOwnershipOrAdmin = (delivery, actingUser) => {
  if (ADMIN_ROLES.includes(actingUser.role)) return;
  const assignedId =
    delivery.assignedDeliveryPersonnel?._id?.toString?.() ||
    delivery.assignedDeliveryPersonnel?.toString?.() ||
    null;
  if (!assignedId || assignedId !== actingUser._id.toString()) {
    throw AppError.forbidden(
      "You are not authorized to access return or closure information for this delivery"
    );
  }
};

const assertDriverOwnershipOnly = (delivery, driverId) => {
  const assignedId =
    delivery.assignedDeliveryPersonnel?._id?.toString?.() ||
    delivery.assignedDeliveryPersonnel?.toString?.() ||
    null;
  if (!assignedId || assignedId !== driverId.toString()) {
    throw AppError.forbidden("You are not assigned to this delivery order");
  }
};

const resolveEffectiveReturnStatus = (delivery, rec, warehouseReturn) => {
  if (warehouseReturn?.status) return warehouseReturn.status;
  if (
    delivery.returnStatus &&
    delivery.returnStatus !== RETURN_STATUSES.NOT_APPLICABLE
  ) {
    return delivery.returnStatus;
  }
  if (
    delivery.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
    rec
  ) {
    return (rec.totals?.undeliveredEggs ?? 0) === 0
      ? RETURN_STATUSES.NOT_REQUIRED
      : RETURN_STATUSES.PENDING_RETURN;
  }
  return RETURN_STATUSES.NOT_APPLICABLE;
};

const buildAndValidateDriverDeclaration = (rec, inputItems) => {
  const recItemsById = new Map(
    (rec.items || []).map((ri) => [ri.inventoryItem.toString(), ri])
  );
  const inputById = new Map();

  for (const line of inputItems) {
    const idStr = line.inventoryItemId.toString();
    if (inputById.has(idStr)) {
      throw AppError.badRequest(
        "Duplicate product lines are not allowed in return submission",
        "DUPLICATE_RETURN_ITEMS"
      );
    }
    if (!recItemsById.has(idStr)) {
      throw AppError.badRequest(
        "Return submission includes a product that is not part of this delivery reconciliation",
        "UNKNOWN_RETURN_ITEM"
      );
    }
    inputById.set(idStr, line);
  }

  for (const [idStr, recItem] of recItemsById.entries()) {
    if (!inputById.has(idStr)) {
      throw AppError.badRequest(
        `Missing return quantity declaration for "${recItem.itemNameSnapshot}"`,
        "INCOMPLETE_RETURN_ITEMS"
      );
    }
  }

  const returnItems = [];
  const submissionSnapshotItems = [];
  let sumApprovedUndelivered = 0;
  let sumDriverReturned = 0;
  let sumDriverShortage = 0;

  for (const recItem of rec.items) {
    const input = inputById.get(recItem.inventoryItem.toString());
    const approvedUndeliveredEggs = recItem.undeliveredEggs;
    const { driverReturnedEggs, driverShortageEggs } = input;

    if (
      !Number.isInteger(driverReturnedEggs) ||
      driverReturnedEggs < 0 ||
      !Number.isInteger(driverShortageEggs) ||
      driverShortageEggs < 0
    ) {
      throw AppError.badRequest(
        `Return and shortage quantities for "${recItem.itemNameSnapshot}" must be non-negative whole numbers`,
        "INVALID_RETURN_QUANTITY"
      );
    }

    if (driverReturnedEggs > approvedUndeliveredEggs) {
      throw AppError.badRequest(
        `Declared return quantity (${driverReturnedEggs}) cannot exceed approved undelivered quantity (${approvedUndeliveredEggs}) for "${recItem.itemNameSnapshot}"`,
        "RETURN_EXCEEDS_UNDELIVERED"
      );
    }

    if (driverReturnedEggs + driverShortageEggs !== approvedUndeliveredEggs) {
      throw AppError.badRequest(
        `Quantity mismatch for "${recItem.itemNameSnapshot}": driverReturned (${driverReturnedEggs}) + driverShortage (${driverShortageEggs}) must equal approved undelivered (${approvedUndeliveredEggs})`,
        "RETURN_QUANTITY_MISMATCH"
      );
    }

    const driverDiscrepancyReason = (
      input.driverDiscrepancyReason || ""
    ).trim();
    if (driverShortageEggs > 0 && driverDiscrepancyReason.length < 3) {
      throw AppError.badRequest(
        `A reason (minimum 3 characters) is required when driver shortage is greater than 0 for "${recItem.itemNameSnapshot}"`,
        "DISCREPANCY_REASON_REQUIRED"
      );
    }

    sumApprovedUndelivered += approvedUndeliveredEggs;
    sumDriverReturned += driverReturnedEggs;
    sumDriverShortage += driverShortageEggs;

    returnItems.push({
      inventoryItem: recItem.inventoryItem,
      itemNameSnapshot: recItem.itemNameSnapshot,
      eggTypeSnapshot: recItem.eggTypeSnapshot,
      gradeSnapshot: recItem.gradeSnapshot ?? "",
      approvedUndeliveredEggs,
      approvedReconciledDamagedEggs: recItem.damagedEggs ?? 0,
      driverReturnedEggs,
      driverShortageEggs,
      driverDiscrepancyReason,
      warehouseReceivedEggs: null,
      acceptedSoundEggs: null,
      rejectedDamagedEggs: null,
      warehouseVarianceEggs: null,
      varianceType: null,
      warehouseShortageEggs: null,
      warehouseSurplusEggs: null,
      surplusAuthorized: false,
      surplusClassification: null,
      surplusReason: "",
      surplusAuthorizedBy: null,
      surplusAuthorizedAt: null,
      finalMissingEggs: null,
      discrepancyReason: "",
      damageInspectionReason: "",
    });

    submissionSnapshotItems.push({
      inventoryItem: recItem.inventoryItem,
      itemNameSnapshot: recItem.itemNameSnapshot,
      approvedUndeliveredEggs,
      driverReturnedEggs,
      driverShortageEggs,
      driverDiscrepancyReason,
    });
  }

  return {
    items: returnItems,
    submissionItems: submissionSnapshotItems,
    totals: {
      approvedUndeliveredEggs: sumApprovedUndelivered,
      driverReturnedEggs: sumDriverReturned,
      driverShortageEggs: sumDriverShortage,
      warehouseReceivedEggs: null,
      acceptedSoundEggs: null,
      rejectedDamagedEggs: null,
      warehouseVarianceEggs: null,
      varianceType: null,
      warehouseShortageEggs: null,
      warehouseSurplusEggs: null,
      finalMissingEggs: null,
    },
  };
};

export const getDeliveryReturnOverview = async ({ deliveryId, actingUser }) => {
  const delivery = await loadPopulatedDelivery(deliveryId);
  if (!delivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrAdmin(delivery, actingUser);

  const [rec, warehouseReturn, paymentDocs, movements] = await Promise.all([
    delivery.reconciliation
      ? DeliveryReconciliation.findById(delivery.reconciliation).lean()
      : null,
    loadPopulatedReturnByDelivery(delivery._id),
    PaymentRecord.find({ delivery: delivery._id }).lean(),
    InventoryMovement.find({
      referenceType: "DELIVERY",
      referenceId: delivery._id,
      movementType: {
        $in: [
          INVENTORY_MOVEMENT_TYPES.RETURN_IN,
          INVENTORY_MOVEMENT_TYPES.RETURN_DAMAGE_WRITE_OFF,
          INVENTORY_MOVEMENT_TYPES.RETURN_SHORTAGE_WRITE_OFF,
        ],
      },
    })
      .populate("performedBy", "fullName email")
      .sort({ createdAt: 1, _id: 1 })
      .lean(),
  ]);

  const effectiveReturnStatus = resolveEffectiveReturnStatus(
    delivery,
    rec,
    warehouseReturn
  );

  const isReconciledAndApproved =
    delivery.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
    Boolean(rec && rec.status === RECONCILIATION_STATUSES.APPROVED) &&
    (delivery.deliveryStatus === DELIVERY_STATUSES.RECONCILED ||
      delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED);

  const billing = isReconciledAndApproved
    ? computeAuthoritativeBilling(delivery, rec)
    : { pricingConfigured: false, totalAmountDuePaise: null, lineBreakdowns: [] };
  const balances = computePaymentBalancesFromRecords(
    billing.totalAmountDuePaise,
    paymentDocs
  );

  const assignedDriverId =
    delivery.assignedDeliveryPersonnel?._id?.toString?.() ||
    delivery.assignedDeliveryPersonnel?.id ||
    delivery.assignedDeliveryPersonnel?.toString?.() ||
    null;
  const isDriverOwner =
    actingUser.role === ROLES.DELIVERY_PERSONNEL &&
    assignedDriverId === actingUser._id.toString();
  const isAdmin = ADMIN_ROLES.includes(actingUser.role);
  const isOpenReconciled = delivery.deliveryStatus === DELIVERY_STATUSES.RECONCILED;
  const returnCleared =
    effectiveReturnStatus === RETURN_STATUSES.CONFIRMED ||
    effectiveReturnStatus === RETURN_STATUSES.NOT_REQUIRED;

  const isAlreadyClosed =
    delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED;
  const hasPendingPayments = balances.pendingVerificationPaise > 0;
  const isUnpricedLegacy =
    !billing.pricingConfigured || balances.totalAmountDuePaise === null;

  return {
    delivery: serializeDelivery(delivery),
    reconciliation: rec
      ? {
          id: rec._id.toString(),
          status: rec.status,
          items: rec.items,
          totals: rec.totals,
        }
      : null,
    warehouseReturn: serializeWarehouseReturn(warehouseReturn),
    inventoryMovements: movements.map(serializeMovement),
    financialSummary: {
      currency: "INR",
      ...balances,
      pricingConfigured: billing.pricingConfigured,
    },
    eligibility: {
      effectiveReturnStatus,
      isReconciledAndApproved,
      requiresPhysicalReturn: (rec?.totals?.undeliveredEggs ?? 0) > 0,
      canDriverSubmitInitial:
        isDriverOwner &&
        isOpenReconciled &&
        isReconciledAndApproved &&
        effectiveReturnStatus === RETURN_STATUSES.PENDING_RETURN &&
        !warehouseReturn,
      canDriverResubmit:
        isDriverOwner &&
        isOpenReconciled &&
        effectiveReturnStatus === RETURN_STATUSES.RETURNED_FOR_CORRECTION,
      canAdminInspect:
        isAdmin &&
        isOpenReconciled &&
        (effectiveReturnStatus === RETURN_STATUSES.SUBMITTED ||
          effectiveReturnStatus === RETURN_STATUSES.RESUBMITTED),
      closure: {
        isAlreadyClosed,
        reconciliationApproved: Boolean(isReconciledAndApproved),
        returnCleared,
        hasPendingPayments,
        isUnpricedLegacy,
        outstandingPaise: balances.outstandingPaise,
        canStandardClose:
          isAdmin &&
          !isAlreadyClosed &&
          isOpenReconciled &&
          isReconciledAndApproved &&
          returnCleared &&
          !hasPendingPayments &&
          !isUnpricedLegacy &&
          balances.outstandingPaise === 0,
        canCreditClose:
          isAdmin &&
          !isAlreadyClosed &&
          isOpenReconciled &&
          isReconciledAndApproved &&
          returnCleared &&
          !hasPendingPayments &&
          !isUnpricedLegacy &&
          balances.outstandingPaise > 0,
        canLegacyClose:
          isAdmin &&
          !isAlreadyClosed &&
          isOpenReconciled &&
          isReconciledAndApproved &&
          returnCleared &&
          !hasPendingPayments &&
          isUnpricedLegacy,
      },
    },
  };
};

export const listWarehouseReturns = async ({
  status,
  pendingInspection,
  discrepancyOnly,
  deliveryPersonnelId,
  shopId,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (pendingInspection === "true") {
    filter.status = {
      $in: [RETURN_STATUSES.SUBMITTED, RETURN_STATUSES.RESUBMITTED],
    };
  } else if (status) {
    filter.status = status;
  }

  if (discrepancyOnly === "true") {
    filter.hasDiscrepancy = true;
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
    populateWarehouseReturn(
      WarehouseReturn.find(filter)
        .sort({ updatedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
    )
      .populate("delivery")
      .lean(),
    WarehouseReturn.countDocuments(filter),
  ]);

  return {
    returns: rows.map(serializeWarehouseReturn),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const submitWarehouseReturn = async ({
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
  assertDriverOwnershipOnly(precheck, actingUser._id);

  try {
    return await runTransaction(async (session) => {
      const driver = await User.findById(actingUser._id).session(session);
      if (
        !driver ||
        driver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
        driver.approvalStatus !== APPROVAL_STATUSES.APPROVED
      ) {
        throw AppError.forbidden(
          "Your account is not active or approved for delivery operations"
        );
      }

      const delivery = await Delivery.findById(deliveryId).session(session);
      if (!delivery) {
        throw AppError.notFound(
          "Delivery order not found",
          "DELIVERY_NOT_FOUND"
        );
      }

      assertDriverOwnershipOnly(delivery, actingUser._id);

      const existingReturn = await WarehouseReturn.findOne({
        delivery: delivery._id,
      }).session(session);

      if (existingReturn) {
        const firstSub = existingReturn.submissions[0];
        if (
          idempotencyKey &&
          firstSub?.idempotencyKey === idempotencyKey &&
          existingReturn.status === RETURN_STATUSES.SUBMITTED
        ) {
          const [popDelivery, popReturn] = await Promise.all([
            loadPopulatedDelivery(delivery._id, session),
            loadPopulatedReturnByDelivery(delivery._id, session),
          ]);
          return {
            delivery: serializeDelivery(popDelivery),
            warehouseReturn: serializeWarehouseReturn(popReturn),
            idempotentReplay: true,
          };
        }
        throw AppError.conflict(
          "Warehouse return has already been submitted for this delivery",
          "RETURN_ALREADY_SUBMITTED"
        );
      }

      if (
        delivery.deliveryStatus !== DELIVERY_STATUSES.RECONCILED ||
        delivery.reconciliationStatus !== RECONCILIATION_STATUSES.APPROVED
      ) {
        throw AppError.conflict(
          `Warehouse return is only allowed after delivery reconciliation is APPROVED (current status: ${delivery.deliveryStatus})`,
          "INVALID_STATUS_TRANSITION"
        );
      }

      const rec = await DeliveryReconciliation.findById(
        delivery.reconciliation
      ).session(session);
      if (!rec || rec.status !== RECONCILIATION_STATUSES.APPROVED) {
        throw AppError.conflict(
          "Approved quantity reconciliation record is required",
          "RECONCILIATION_NOT_APPROVED"
        );
      }

      if ((rec.totals?.undeliveredEggs ?? 0) === 0) {
        throw AppError.conflict(
          "This delivery has zero approved undelivered eggs and does not require a warehouse return submission",
          "RETURN_NOT_REQUIRED"
        );
      }

      const currentReturnStatus = resolveEffectiveReturnStatus(
        delivery,
        rec,
        null
      );
      if (
        !canTransitionReturnStatus(
          currentReturnStatus,
          RETURN_STATUSES.SUBMITTED
        )
      ) {
        throw AppError.conflict(
          `Cannot submit initial warehouse return from ${currentReturnStatus}`,
          "INVALID_RETURN_TRANSITION"
        );
      }

      const built = buildAndValidateDriverDeclaration(rec, payload.items);
      const driverNotes = (payload.driverNotes || "").trim();
      const now = new Date();
      const hasDriverShortage = built.totals.driverShortageEggs > 0;

      const [createdReturn] = await WarehouseReturn.create(
        [
          {
            delivery: delivery._id,
            deliveryReference: delivery.deliveryReference,
            reconciliation: rec._id,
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
            status: RETURN_STATUSES.SUBMITTED,
            submissionCount: 1,
            originalSubmittedAt: now,
            submittedAt: now,
            submittedBy: actingUser._id,
            driverNotes,
            hasDiscrepancy: hasDriverShortage,
            hasShortage: hasDriverShortage,
            hasSurplus: false,
            items: built.items,
            totals: built.totals,
            submissions: [
              {
                submissionNumber: 1,
                submittedBy: actingUser._id,
                submittedAt: now,
                driverNotes,
                idempotencyKey: idempotencyKey || null,
                items: built.submissionItems,
                inspectionDecision: {
                  status: RETURN_INSPECTION_DECISIONS.PENDING,
                  inspectedBy: null,
                  inspectedAt: null,
                  reason: null,
                },
              },
            ],
            inspectionHistory: [],
          },
        ],
        { session }
      );

      const updatedDelivery = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          assignedDeliveryPersonnel: actingUser._id,
          deliveryStatus: DELIVERY_STATUSES.RECONCILED,
          warehouseReturn: null,
          __v: delivery.__v,
        },
        {
          $set: {
            returnStatus: RETURN_STATUSES.SUBMITTED,
            warehouseReturn: createdReturn._id,
            returnSubmittedAt: now,
            lastUpdatedBy: actingUser._id,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedDelivery) {
        throw AppError.conflict(
          "Delivery changed concurrently while submitting warehouse return. Please retry.",
          "CONCURRENT_RETURN_MODIFICATION"
        );
      }

      // Driver moves to RETURNING; availability restores to AVAILABLE strictly upon delivery closure.
      await User.findOneAndUpdate(
        {
          _id: actingUser._id,
          role: ROLES.DELIVERY_PERSONNEL,
          accountStatus: ACCOUNT_STATUSES.ACTIVE,
          availabilityStatus: {
            $in: [
              DELIVERY_AVAILABILITY.ON_DELIVERY,
              DELIVERY_AVAILABILITY.ASSIGNED,
            ],
          },
        },
        { $set: { availabilityStatus: DELIVERY_AVAILABILITY.RETURNING } },
        { session }
      );

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({ session, createdReturn });
      }

      await notifyActiveAdmins({
        title: `Warehouse Return Submitted: ${delivery.deliveryReference}`,
        message: `${driver.fullName} declared ${built.totals.driverReturnedEggs} returned eggs (${built.totals.driverShortageEggs} shortage) out of ${built.totals.approvedUndeliveredEggs} undelivered for ${delivery.deliveryReference}.`,
        type: NOTIFICATION_TYPES.RETURN_SUBMITTED,
        relatedEntityType: "WarehouseReturn",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "WAREHOUSE_RETURN_SUBMITTED",
        module: "WAREHOUSE_RETURNS",
        entityType: "WarehouseReturn",
        entityId: createdReturn._id,
        description: `${driver.fullName} submitted warehouse return #1 for delivery ${delivery.deliveryReference}`,
        metadata: {
          deliveryId: delivery._id,
          deliveryReference: delivery.deliveryReference,
          submissionNumber: 1,
          totals: built.totals,
          idempotencyKey: idempotencyKey || null,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const [popDelivery, popReturn] = await Promise.all([
        loadPopulatedDelivery(delivery._id, session),
        loadPopulatedReturnByDelivery(delivery._id, session),
      ]);

      return {
        delivery: serializeDelivery(popDelivery),
        warehouseReturn: serializeWarehouseReturn(popReturn),
        idempotentReplay: false,
      };
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.delivery) {
      throw AppError.conflict(
        "Warehouse return has already been submitted for this delivery",
        "RETURN_ALREADY_SUBMITTED"
      );
    }
    throw error;
  }
};

export const resubmitWarehouseReturn = async ({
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
  assertDriverOwnershipOnly(precheck, actingUser._id);

  return runTransaction(async (session) => {
    const driver = await User.findById(actingUser._id).session(session);
    if (
      !driver ||
      driver.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      driver.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.forbidden(
        "Your account is not active or approved for delivery operations"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }
    assertDriverOwnershipOnly(delivery, actingUser._id);

    const existingReturn = await WarehouseReturn.findOne({
      delivery: delivery._id,
    }).session(session);
    if (!existingReturn) {
      throw AppError.notFound(
        "No initial warehouse return found for this delivery",
        "RETURN_NOT_FOUND"
      );
    }

    const latestSub =
      existingReturn.submissions[existingReturn.submissions.length - 1];
    if (
      idempotencyKey &&
      latestSub?.idempotencyKey === idempotencyKey &&
      existingReturn.status === RETURN_STATUSES.RESUBMITTED
    ) {
      const [popDelivery, popReturn] = await Promise.all([
        loadPopulatedDelivery(delivery._id, session),
        loadPopulatedReturnByDelivery(delivery._id, session),
      ]);
      return {
        delivery: serializeDelivery(popDelivery),
        warehouseReturn: serializeWarehouseReturn(popReturn),
        idempotentReplay: true,
      };
    }

    if (delivery.deliveryStatus !== DELIVERY_STATUSES.RECONCILED) {
      throw AppError.conflict(
        `Cannot resubmit warehouse return while delivery is in ${delivery.deliveryStatus} status`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (
      !canTransitionReturnStatus(
        existingReturn.status,
        RETURN_STATUSES.RESUBMITTED
      )
    ) {
      throw AppError.conflict(
        `Warehouse return can only be resubmitted when RETURNED_FOR_CORRECTION (current: ${existingReturn.status})`,
        "INVALID_RETURN_TRANSITION"
      );
    }

    const rec = await DeliveryReconciliation.findById(
      delivery.reconciliation
    ).session(session);
    const built = buildAndValidateDriverDeclaration(rec, payload.items);
    const driverNotes = (payload.driverNotes || "").trim();
    const now = new Date();
    const nextSubmissionNumber = existingReturn.submissionCount + 1;
    const hasDriverShortage = built.totals.driverShortageEggs > 0;

    const updatedReturn = await WarehouseReturn.findOneAndUpdate(
      {
        _id: existingReturn._id,
        status: RETURN_STATUSES.RETURNED_FOR_CORRECTION,
        __v: existingReturn.__v,
      },
      {
        $set: {
          status: RETURN_STATUSES.RESUBMITTED,
          submissionCount: nextSubmissionNumber,
          submittedAt: now,
          submittedBy: actingUser._id,
          driverNotes,
          hasDiscrepancy: hasDriverShortage,
          hasShortage: hasDriverShortage,
          hasSurplus: false,
          items: built.items,
          totals: built.totals,
        },
        $push: {
          submissions: {
            submissionNumber: nextSubmissionNumber,
            submittedBy: actingUser._id,
            submittedAt: now,
            driverNotes,
            idempotencyKey: idempotencyKey || null,
            items: built.submissionItems,
            inspectionDecision: {
              status: RETURN_INSPECTION_DECISIONS.PENDING,
              inspectedBy: null,
              inspectedAt: null,
              reason: null,
            },
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedReturn) {
      throw AppError.conflict(
        "Warehouse return was updated concurrently. Please refresh and retry.",
        "CONCURRENT_RETURN_MODIFICATION"
      );
    }

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        deliveryStatus: DELIVERY_STATUSES.RECONCILED,
        __v: delivery.__v,
      },
      {
        $set: {
          returnStatus: RETURN_STATUSES.RESUBMITTED,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery changed concurrently while resubmitting warehouse return. Please retry.",
        "CONCURRENT_RETURN_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedReturn });
    }

    await notifyActiveAdmins({
      title: `Warehouse Return Resubmitted: ${delivery.deliveryReference}`,
      message: `${driver.fullName} resubmitted corrected warehouse return #${nextSubmissionNumber} for ${delivery.deliveryReference}.`,
      type: NOTIFICATION_TYPES.RETURN_RESUBMITTED,
      relatedEntityType: "WarehouseReturn",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "WAREHOUSE_RETURN_RESUBMITTED",
      module: "WAREHOUSE_RETURNS",
      entityType: "WarehouseReturn",
      entityId: existingReturn._id,
      description: `${driver.fullName} resubmitted warehouse return #${nextSubmissionNumber} for ${delivery.deliveryReference}`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        submissionNumber: nextSubmissionNumber,
        totals: built.totals,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const [popDelivery, popReturn] = await Promise.all([
      loadPopulatedDelivery(delivery._id, session),
      loadPopulatedReturnByDelivery(delivery._id, session),
    ]);

    return {
      delivery: serializeDelivery(popDelivery),
      warehouseReturn: serializeWarehouseReturn(popReturn),
      idempotentReplay: false,
    };
  });
};

export const returnWarehouseReturnForCorrection = async ({
  deliveryId,
  reason,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
}) => {
  return runTransaction(async (session) => {
    const actorDoc = await User.findById(actingUser._id).session(session);
    if (!actorDoc || actorDoc.accountStatus !== ACCOUNT_STATUSES.ACTIVE) {
      throw AppError.forbidden(
        "Your administrator account is not active to review warehouse returns"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    const existingReturn = await WarehouseReturn.findOne({
      delivery: delivery._id,
    }).session(session);
    if (!existingReturn) {
      throw AppError.notFound(
        "No warehouse return submission found for this delivery",
        "RETURN_NOT_FOUND"
      );
    }

    const lastInspection =
      existingReturn.inspectionHistory[
        existingReturn.inspectionHistory.length - 1
      ];
    if (
      idempotencyKey &&
      lastInspection?.idempotencyKey === idempotencyKey &&
      existingReturn.status === RETURN_STATUSES.RETURNED_FOR_CORRECTION
    ) {
      const [popDelivery, popReturn] = await Promise.all([
        loadPopulatedDelivery(delivery._id, session),
        loadPopulatedReturnByDelivery(delivery._id, session),
      ]);
      return {
        delivery: serializeDelivery(popDelivery),
        warehouseReturn: serializeWarehouseReturn(popReturn),
        idempotentReplay: true,
      };
    }

    if (delivery.deliveryStatus !== DELIVERY_STATUSES.RECONCILED) {
      throw AppError.conflict(
        `Cannot return warehouse declaration for correction when delivery is ${delivery.deliveryStatus}`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (
      !canTransitionReturnStatus(
        existingReturn.status,
        RETURN_STATUSES.RETURNED_FOR_CORRECTION
      )
    ) {
      throw AppError.conflict(
        `Cannot return for correction from status ${existingReturn.status}`,
        "INVALID_RETURN_TRANSITION"
      );
    }

    const now = new Date();
    const cleanedReason = reason.trim();
    const updatedSubmissions = (existingReturn.submissions || []).map(
      (entry, idx) => {
        const plain =
          typeof entry.toObject === "function"
            ? entry.toObject()
            : { ...entry };
        if (idx === existingReturn.submissions.length - 1) {
          return {
            ...plain,
            inspectionDecision: {
              status: RETURN_INSPECTION_DECISIONS.RETURNED_FOR_CORRECTION,
              inspectedBy: actingUser._id,
              inspectedAt: now,
              reason: cleanedReason,
            },
          };
        }
        return plain;
      }
    );

    const updatedReturn = await WarehouseReturn.findOneAndUpdate(
      {
        _id: existingReturn._id,
        status: {
          $in: [RETURN_STATUSES.SUBMITTED, RETURN_STATUSES.RESUBMITTED],
        },
        __v: existingReturn.__v,
      },
      {
        $set: {
          status: RETURN_STATUSES.RETURNED_FOR_CORRECTION,
          inspectedAt: now,
          inspectedBy: actingUser._id,
          inspectionReason: cleanedReason,
          submissions: updatedSubmissions,
        },
        $push: {
          inspectionHistory: {
            submissionNumber: existingReturn.submissionCount,
            decision: RETURN_INSPECTION_DECISIONS.RETURNED_FOR_CORRECTION,
            inspectedBy: actingUser._id,
            inspectedAt: now,
            reason: cleanedReason,
            notes: "",
            idempotencyKey: idempotencyKey || null,
            totals: null,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedReturn) {
      throw AppError.conflict(
        "Warehouse return was inspected concurrently. Please refresh and retry.",
        "CONCURRENT_RETURN_MODIFICATION"
      );
    }

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        deliveryStatus: DELIVERY_STATUSES.RECONCILED,
        __v: delivery.__v,
      },
      {
        $set: {
          returnStatus: RETURN_STATUSES.RETURNED_FOR_CORRECTION,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery changed concurrently while returning declaration for correction.",
        "CONCURRENT_RETURN_MODIFICATION"
      );
    }

    await createNotification({
      recipient: delivery.assignedDeliveryPersonnel,
      title: `Return Declaration Needs Correction: ${delivery.deliveryReference}`,
      message: `Warehouse return for ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) was returned for correction: ${cleanedReason}`,
      type: NOTIFICATION_TYPES.RETURN_RETURNED_FOR_CORRECTION,
      relatedEntityType: "WarehouseReturn",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "WAREHOUSE_RETURN_RETURNED_FOR_CORRECTION",
      module: "WAREHOUSE_RETURNS",
      entityType: "WarehouseReturn",
      entityId: existingReturn._id,
      description: `Administrator returned warehouse return #${existingReturn.submissionCount} for ${delivery.deliveryReference} for correction`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        submissionNumber: existingReturn.submissionCount,
        reason: cleanedReason,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const [popDelivery, popReturn] = await Promise.all([
      loadPopulatedDelivery(delivery._id, session),
      loadPopulatedReturnByDelivery(delivery._id, session),
    ]);

    return {
      delivery: serializeDelivery(popDelivery),
      warehouseReturn: serializeWarehouseReturn(popReturn),
      idempotentReplay: false,
    };
  });
};

export const confirmWarehouseInspection = async ({
  deliveryId,
  payload,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const actorDoc = await User.findById(actingUser._id).session(session);
    if (!actorDoc || actorDoc.accountStatus !== ACCOUNT_STATUSES.ACTIVE) {
      throw AppError.forbidden(
        "Your administrator account is not active to confirm warehouse inspection"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    const existingReturn = await WarehouseReturn.findOne({
      delivery: delivery._id,
    }).session(session);
    if (!existingReturn) {
      throw AppError.notFound(
        "No warehouse return submission found for this delivery",
        "RETURN_NOT_FOUND"
      );
    }

    const lastInspection =
      existingReturn.inspectionHistory[
        existingReturn.inspectionHistory.length - 1
      ];
    if (
      idempotencyKey &&
      lastInspection?.idempotencyKey === idempotencyKey &&
      existingReturn.status === RETURN_STATUSES.CONFIRMED
    ) {
      const [popDelivery, popReturn] = await Promise.all([
        loadPopulatedDelivery(delivery._id, session),
        loadPopulatedReturnByDelivery(delivery._id, session),
      ]);
      return {
        delivery: serializeDelivery(popDelivery),
        warehouseReturn: serializeWarehouseReturn(popReturn),
        createdMovements: [],
        idempotentReplay: true,
      };
    }

    if (delivery.deliveryStatus !== DELIVERY_STATUSES.RECONCILED) {
      throw AppError.conflict(
        `Cannot inspect warehouse return when delivery is ${delivery.deliveryStatus}`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (
      !canTransitionReturnStatus(
        existingReturn.status,
        RETURN_STATUSES.CONFIRMED
      )
    ) {
      throw AppError.conflict(
        `Warehouse return cannot be confirmed from status ${existingReturn.status}`,
        "INVALID_RETURN_TRANSITION"
      );
    }

    const returnItemsById = new Map(
      (existingReturn.items || []).map((item) => [
        item.inventoryItem.toString(),
        typeof item.toObject === "function" ? item.toObject() : { ...item },
      ])
    );

    const inputById = new Map();
    for (const line of payload.items) {
      const idStr = line.inventoryItemId.toString();
      if (inputById.has(idStr)) {
        throw AppError.badRequest(
          "Duplicate product lines in inspection submission",
          "DUPLICATE_RETURN_ITEMS"
        );
      }
      if (!returnItemsById.has(idStr)) {
        throw AppError.badRequest(
          "Inspection submission includes an unknown item",
          "UNKNOWN_RETURN_ITEM"
        );
      }
      inputById.set(idStr, line);
    }

    for (const [idStr, item] of returnItemsById.entries()) {
      if (!inputById.has(idStr)) {
        throw AppError.badRequest(
          `Missing physical inspection counts for "${item.itemNameSnapshot}"`,
          "INCOMPLETE_INSPECTION_ITEMS"
        );
      }
    }

    const now = new Date();
    const confirmedItems = [];
    let sumApprovedUndelivered = 0;
    let sumDriverReturned = 0;
    let sumDriverShortage = 0;
    let sumWarehouseReceived = 0;
    let sumAcceptedSound = 0;
    let sumRejectedDamaged = 0;
    let sumWarehouseVariance = 0;
    let sumWarehouseShortage = 0;
    let sumWarehouseSurplus = 0;
    let sumFinalMissing = 0;
    let hasAnyDiscrepancy = false;
    let hasAnyShortage = false;
    let hasAnySurplus = false;

    for (const baseItem of existingReturn.items) {
      const idStr = baseItem.inventoryItem.toString();
      const input = inputById.get(idStr);
      const U = baseItem.approvedUndeliveredEggs;
      const {
        warehouseReceivedEggs,
        acceptedSoundEggs,
        rejectedDamagedEggs,
      } = input;

      for (const [lbl, val] of [
        ["warehouseReceivedEggs", warehouseReceivedEggs],
        ["acceptedSoundEggs", acceptedSoundEggs],
        ["rejectedDamagedEggs", rejectedDamagedEggs],
      ]) {
        if (!Number.isInteger(val) || val < 0) {
          throw AppError.badRequest(
            `${lbl} for "${baseItem.itemNameSnapshot}" must be a non-negative integer`,
            "INVALID_INSPECTION_QUANTITY"
          );
        }
      }

      if (warehouseReceivedEggs > U) {
        throw AppError.badRequest(
          `Warehouse received (${warehouseReceivedEggs}) exceeds authorized undelivered quantity (${U}) for "${baseItem.itemNameSnapshot}". Inventory restoration cannot exceed approved undelivered eggs.`,
          "RECEIVED_EXCEEDS_UNDELIVERED"
        );
      }

      if (acceptedSoundEggs + rejectedDamagedEggs !== warehouseReceivedEggs) {
        throw AppError.badRequest(
          `Sound (${acceptedSoundEggs}) + damaged (${rejectedDamagedEggs}) must equal warehouse received (${warehouseReceivedEggs}) for "${baseItem.itemNameSnapshot}"`,
          "INSPECTION_PARTITION_MISMATCH"
        );
      }

      const warehouseShortageEggs = Math.max(
        0,
        baseItem.driverReturnedEggs - warehouseReceivedEggs
      );
      const warehouseSurplusEggs = Math.max(
        0,
        warehouseReceivedEggs - baseItem.driverReturnedEggs
      );
      const warehouseVarianceEggs =
        warehouseShortageEggs - warehouseSurplusEggs;
      const varianceType =
        warehouseSurplusEggs > 0
          ? WAREHOUSE_VARIANCE_TYPES.SURPLUS
          : warehouseShortageEggs > 0
          ? WAREHOUSE_VARIANCE_TYPES.SHORTAGE
          : WAREHOUSE_VARIANCE_TYPES.NONE;
      const finalMissingEggs = U - warehouseReceivedEggs;
      const discrepancyReason = (input.discrepancyReason || "").trim();
      const damageInspectionReason = (input.damageInspectionReason || "").trim();
      const surplusReason = (input.surplusReason || "").trim();
      const surplusClassification = input.surplusClassification || null;
      const authorizeSurplus = Boolean(input.authorizeSurplus);

      if (rejectedDamagedEggs > 0 && damageInspectionReason.length < 3) {
        throw AppError.badRequest(
          `A damage reason (minimum 3 characters) is required when rejecting ${rejectedDamagedEggs} damaged eggs for "${baseItem.itemNameSnapshot}"`,
          "DAMAGE_REASON_REQUIRED"
        );
      }

      if (warehouseSurplusEggs > 0) {
        if (!authorizeSurplus) {
          throw AppError.badRequest(
            `Physically received (${warehouseReceivedEggs}) exceeds driver declared return (${baseItem.driverReturnedEggs}) by ${warehouseSurplusEggs} eggs for "${baseItem.itemNameSnapshot}". Explicit administrator surplus authorization is required.`,
            "SURPLUS_AUTHORIZATION_REQUIRED"
          );
        }
        if (
          !surplusClassification ||
          !WAREHOUSE_SURPLUS_CLASSIFICATION_LIST.includes(surplusClassification)
        ) {
          throw AppError.badRequest(
            `A valid surplus classification is required for "${baseItem.itemNameSnapshot}"`,
            "SURPLUS_CLASSIFICATION_REQUIRED"
          );
        }
        if (surplusReason.length < 5) {
          throw AppError.badRequest(
            `A surplus justification reason (minimum 5 characters) is required when receiving +${warehouseSurplusEggs} surplus eggs for "${baseItem.itemNameSnapshot}"`,
            "SURPLUS_REASON_REQUIRED"
          );
        }
      } else if (
        authorizeSurplus ||
        surplusClassification ||
        surplusReason.length > 0
      ) {
        throw AppError.badRequest(
          `Surplus authorization fields are only permitted when physically received quantity exceeds driver returned quantity (${baseItem.itemNameSnapshot})`,
          "INVALID_SURPLUS_AUTHORIZATION"
        );
      }

      if (
        (warehouseShortageEggs > 0 || finalMissingEggs > 0) &&
        discrepancyReason.length < 3
      ) {
        throw AppError.badRequest(
          `A shortage reason (minimum 3 characters) is required for missing eggs (${baseItem.itemNameSnapshot})`,
          "DISCREPANCY_REASON_REQUIRED"
        );
      }

      if (warehouseShortageEggs > 0 || finalMissingEggs > 0) {
        hasAnyShortage = true;
      }
      if (warehouseSurplusEggs > 0) {
        hasAnySurplus = true;
      }
      if (
        baseItem.driverShortageEggs > 0 ||
        warehouseShortageEggs > 0 ||
        warehouseSurplusEggs > 0 ||
        rejectedDamagedEggs > 0 ||
        finalMissingEggs > 0
      ) {
        hasAnyDiscrepancy = true;
      }

      sumApprovedUndelivered += U;
      sumDriverReturned += baseItem.driverReturnedEggs;
      sumDriverShortage += baseItem.driverShortageEggs;
      sumWarehouseReceived += warehouseReceivedEggs;
      sumAcceptedSound += acceptedSoundEggs;
      sumRejectedDamaged += rejectedDamagedEggs;
      sumWarehouseVariance += warehouseVarianceEggs;
      sumWarehouseShortage += warehouseShortageEggs;
      sumWarehouseSurplus += warehouseSurplusEggs;
      sumFinalMissing += finalMissingEggs;

      confirmedItems.push({
        inventoryItem: baseItem.inventoryItem,
        itemNameSnapshot: baseItem.itemNameSnapshot,
        eggTypeSnapshot: baseItem.eggTypeSnapshot,
        gradeSnapshot: baseItem.gradeSnapshot ?? "",
        approvedUndeliveredEggs: U,
        approvedReconciledDamagedEggs:
          baseItem.approvedReconciledDamagedEggs ?? 0,
        driverReturnedEggs: baseItem.driverReturnedEggs,
        driverShortageEggs: baseItem.driverShortageEggs,
        driverDiscrepancyReason: baseItem.driverDiscrepancyReason ?? "",
        warehouseReceivedEggs,
        acceptedSoundEggs,
        rejectedDamagedEggs,
        warehouseVarianceEggs,
        varianceType,
        warehouseShortageEggs,
        warehouseSurplusEggs,
        surplusAuthorized: warehouseSurplusEggs > 0,
        surplusClassification:
          warehouseSurplusEggs > 0 ? surplusClassification : null,
        surplusReason: warehouseSurplusEggs > 0 ? surplusReason : "",
        surplusAuthorizedBy: warehouseSurplusEggs > 0 ? actingUser._id : null,
        surplusAuthorizedAt: warehouseSurplusEggs > 0 ? now : null,
        finalMissingEggs,
        discrepancyReason,
        damageInspectionReason,
      });
    }

    const totalVarianceType =
      sumWarehouseShortage > 0 && sumWarehouseSurplus > 0
        ? WAREHOUSE_VARIANCE_TYPES.MIXED
        : sumWarehouseSurplus > 0
        ? WAREHOUSE_VARIANCE_TYPES.SURPLUS
        : sumWarehouseShortage > 0
        ? WAREHOUSE_VARIANCE_TYPES.SHORTAGE
        : WAREHOUSE_VARIANCE_TYPES.NONE;

    const finalTotals = {
      approvedUndeliveredEggs: sumApprovedUndelivered,
      driverReturnedEggs: sumDriverReturned,
      driverShortageEggs: sumDriverShortage,
      warehouseReceivedEggs: sumWarehouseReceived,
      acceptedSoundEggs: sumAcceptedSound,
      rejectedDamagedEggs: sumRejectedDamaged,
      warehouseVarianceEggs: sumWarehouseVariance,
      varianceType: totalVarianceType,
      warehouseShortageEggs: sumWarehouseShortage,
      warehouseSurplusEggs: sumWarehouseSurplus,
      finalMissingEggs: sumFinalMissing,
    };

    const inspectionNotes = (payload.inspectionNotes || "").trim();

    const updatedSubmissions = (existingReturn.submissions || []).map(
      (entry, idx) => {
        const plain =
          typeof entry.toObject === "function"
            ? entry.toObject()
            : { ...entry };
        if (idx === existingReturn.submissions.length - 1) {
          return {
            ...plain,
            inspectionDecision: {
              status: RETURN_INSPECTION_DECISIONS.CONFIRMED,
              inspectedBy: actingUser._id,
              inspectedAt: now,
              reason: inspectionNotes || null,
            },
          };
        }
        return plain;
      }
    );

    assertReturnAccountingInvariants({
      status: RETURN_STATUSES.CONFIRMED,
      items: confirmedItems,
      submissions: updatedSubmissions,
    });

    const deliveryItemsById = new Map(
      (delivery.items || []).map((di) => [di.inventoryItem.toString(), di])
    );

    const createdMovements = await processWarehouseReturnInventory({
      inspectionLines: confirmedItems,
      deliveryItemsById,
      deliveryId: delivery._id,
      deliveryReference: delivery.deliveryReference,
      actingUserId: actingUser._id,
      session,
    });

    const movementIds = createdMovements.map((m) => m._id);

    const updatedReturn = await WarehouseReturn.findOneAndUpdate(
      {
        _id: existingReturn._id,
        status: {
          $in: [RETURN_STATUSES.SUBMITTED, RETURN_STATUSES.RESUBMITTED],
        },
        __v: existingReturn.__v,
      },
      {
        $set: {
          status: RETURN_STATUSES.CONFIRMED,
          inspectedAt: now,
          inspectedBy: actingUser._id,
          inspectionReason: inspectionNotes || null,
          inspectionNotes,
          hasDiscrepancy: hasAnyDiscrepancy,
          hasShortage: hasAnyShortage,
          hasSurplus: hasAnySurplus,
          items: confirmedItems,
          totals: finalTotals,
          inventoryMovementIds: movementIds,
          submissions: updatedSubmissions,
        },
        $push: {
          inspectionHistory: {
            submissionNumber: existingReturn.submissionCount,
            decision: RETURN_INSPECTION_DECISIONS.CONFIRMED,
            inspectedBy: actingUser._id,
            inspectedAt: now,
            reason: inspectionNotes,
            notes: inspectionNotes,
            idempotencyKey: idempotencyKey || null,
            totals: finalTotals,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after", runValidators: true }
    );

    if (!updatedReturn) {
      throw AppError.conflict(
        "Warehouse return inspection was modified concurrently. Please refresh.",
        "CONCURRENT_RETURN_MODIFICATION"
      );
    }

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        deliveryStatus: DELIVERY_STATUSES.RECONCILED,
        __v: delivery.__v,
      },
      {
        $set: {
          returnStatus: RETURN_STATUSES.CONFIRMED,
          returnConfirmedAt: now,
          returnConfirmedBy: actingUser._id,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery changed concurrently during warehouse inspection confirmation.",
        "CONCURRENT_RETURN_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({
        session,
        updatedReturn,
        createdMovements,
      });
    }

    await createNotification({
      recipient: delivery.assignedDeliveryPersonnel,
      title: `Warehouse Return Confirmed: ${delivery.deliveryReference}`,
      message:
        sumWarehouseSurplus > 0
          ? `Warehouse accepted ${sumAcceptedSound} sound eggs (${sumRejectedDamaged} damaged, ${sumFinalMissing} net missing, +${sumWarehouseSurplus} recovered surplus) for delivery ${delivery.deliveryReference}.`
          : `Warehouse accepted ${sumAcceptedSound} sound eggs (${sumRejectedDamaged} damaged, ${sumFinalMissing} missing) for delivery ${delivery.deliveryReference}.`,
      type: NOTIFICATION_TYPES.RETURN_CONFIRMED,
      relatedEntityType: "WarehouseReturn",
      relatedEntityId: delivery._id,
      session,
      throwOnError: true,
    });

    if (hasAnyDiscrepancy) {
      await notifyActiveAdmins({
        title: `Return Discrepancy Recorded: ${delivery.deliveryReference}`,
        message: `Warehouse inspection for ${delivery.deliveryReference} recorded ${sumRejectedDamaged} damaged, ${sumFinalMissing} net missing, and ${sumWarehouseSurplus} authorized surplus eggs against ${sumApprovedUndelivered} undelivered.`,
        type: NOTIFICATION_TYPES.RETURN_DISCREPANCY_RECORDED,
        relatedEntityType: "WarehouseReturn",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    if (hasAnySurplus) {
      await notifyActiveAdmins({
        title: `Warehouse Return Surplus Authorized: ${delivery.deliveryReference}`,
        message: `${actorDoc.fullName} authorized +${sumWarehouseSurplus} surplus eggs received above driver declaration for delivery ${delivery.deliveryReference}.`,
        type: NOTIFICATION_TYPES.RETURN_SURPLUS_AUTHORIZED,
        relatedEntityType: "WarehouseReturn",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: "WAREHOUSE_RETURN_CONFIRMED",
      module: "WAREHOUSE_RETURNS",
      entityType: "WarehouseReturn",
      entityId: existingReturn._id,
      description: `Confirmed warehouse return inspection for ${delivery.deliveryReference}: ${sumAcceptedSound} sound restored, ${sumRejectedDamaged} damaged write-off, ${sumFinalMissing} missing write-off, ${sumWarehouseSurplus} authorized surplus`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        totals: finalTotals,
        hasDiscrepancy: hasAnyDiscrepancy,
        hasShortage: hasAnyShortage,
        hasSurplus: hasAnySurplus,
        surplusDetails: confirmedItems
          .filter((ci) => ci.warehouseSurplusEggs > 0)
          .map((ci) => ({
            inventoryItem: ci.inventoryItem,
            itemName: ci.itemNameSnapshot,
            surplusEggs: ci.warehouseSurplusEggs,
            classification: ci.surplusClassification,
            reason: ci.surplusReason,
            authorizedAt: ci.surplusAuthorizedAt,
          })),
        inventoryMovementIds: movementIds,
        inspectionNotes,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const [popDelivery, popReturn] = await Promise.all([
      loadPopulatedDelivery(delivery._id, session),
      loadPopulatedReturnByDelivery(delivery._id, session),
    ]);

    return {
      delivery: serializeDelivery(popDelivery),
      warehouseReturn: serializeWarehouseReturn(popReturn),
      createdMovements: createdMovements.map(serializeMovement),
      idempotentReplay: false,
    };
  });
};

export const closeDelivery = async ({
  deliveryId,
  payload,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const actorDoc = await User.findById(actingUser._id).session(session);
    if (!actorDoc || actorDoc.accountStatus !== ACCOUNT_STATUSES.ACTIVE) {
      throw AppError.forbidden(
        "Your administrator account is not active to close deliveries"
      );
    }

    const delivery = await Delivery.findById(deliveryId).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    if (
      idempotencyKey &&
      delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED &&
      delivery.closureIdempotencyKey === idempotencyKey
    ) {
      const popDelivery = await loadPopulatedDelivery(delivery._id, session);
      return {
        delivery: serializeDelivery(popDelivery),
        createdWriteOffMovements: [],
        idempotentReplay: true,
      };
    }

    if (delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED) {
      throw AppError.conflict(
        "Delivery has already been closed and completed",
        "ALREADY_COMPLETED"
      );
    }

    if (
      !canTransitionDeliveryStatus(
        delivery.deliveryStatus,
        DELIVERY_STATUSES.COMPLETED
      ) ||
      delivery.reconciliationStatus !== RECONCILIATION_STATUSES.APPROVED
    ) {
      throw AppError.conflict(
        `Only RECONCILED deliveries with APPROVED reconciliation can be closed (current: ${delivery.deliveryStatus} / ${delivery.reconciliationStatus})`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const rec = await DeliveryReconciliation.findById(
      delivery.reconciliation
    ).session(session);
    if (!rec || rec.status !== RECONCILIATION_STATUSES.APPROVED) {
      throw AppError.conflict(
        "Approved quantity reconciliation record is required before closure",
        "RECONCILIATION_NOT_APPROVED"
      );
    }

    const warehouseReturn = await WarehouseReturn.findOne({
      delivery: delivery._id,
    }).session(session);

    const effectiveReturnStatus = resolveEffectiveReturnStatus(
      delivery,
      rec,
      warehouseReturn
    );

    if (
      effectiveReturnStatus !== RETURN_STATUSES.CONFIRMED &&
      effectiveReturnStatus !== RETURN_STATUSES.NOT_REQUIRED
    ) {
      throw AppError.conflict(
        `Warehouse return inspection must be completed before delivery closure (current returnStatus: ${effectiveReturnStatus})`,
        "RETURN_INSPECTION_INCOMPLETE"
      );
    }

    if (
      (rec.totals?.undeliveredEggs ?? 0) > 0 &&
      (!warehouseReturn || warehouseReturn.status !== RETURN_STATUSES.CONFIRMED)
    ) {
      throw AppError.conflict(
        "Approved undelivered eggs exist; confirmed warehouse return inspection is required before closure",
        "RETURN_INSPECTION_INCOMPLETE"
      );
    }

    const paymentDocs = await PaymentRecord.find({
      delivery: delivery._id,
    }).session(session);
    const billing = computeAuthoritativeBilling(delivery, rec);
    const balances = computePaymentBalancesFromRecords(
      billing.totalAmountDuePaise,
      paymentDocs
    );

    // Decision 2: Block closure while any payment is awaiting verification
    if (
      balances.pendingVerificationPaise > 0 ||
      balances.paymentStatus === DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION
    ) {
      throw AppError.conflict(
        "All pending payment verifications must be resolved (verified or rejected) before closing this delivery",
        "PENDING_PAYMENTS_EXIST"
      );
    }

    const isUnpricedLegacy =
      !billing.pricingConfigured || balances.totalAmountDuePaise === null;

    let creditClosureDoc = null;
    let legacyClosureDoc = null;
    const now = new Date();

    if (isUnpricedLegacy) {
      // Correction 2: Unpriced deliveries cannot auto-close as ₹0.00
      if (!payload.authorizeLegacyUnpricedClosure) {
        throw AppError.conflict(
          "This delivery has no configured unit pricing (legacy unpriced delivery). An explicit administrator legacy closure authorization and mandatory reason are required to close it.",
          "LEGACY_UNPRICED_CLOSURE_REQUIRED"
        );
      }
      if (
        !payload.legacyClosureReason ||
        payload.legacyClosureReason.trim().length < 5
      ) {
        throw AppError.badRequest(
          "A legacy unpriced closure reason (minimum 5 characters) is required",
          "LEGACY_CLOSURE_REASON_REQUIRED"
        );
      }
      legacyClosureDoc = {
        authorized: true,
        reason: payload.legacyClosureReason.trim(),
        authorizedBy: actingUser._id,
        authorizedAt: now,
      };
    } else if (balances.outstandingPaise > 0) {
      // Decision 1 Option A: Allow credit closure with mandatory reason + balance snapshot
      if (!payload.authorizeCreditClosure) {
        throw AppError.conflict(
          `Outstanding balance of ${formatPaiseToInr(
            balances.outstandingPaise
          )} remains. Collect and verify full payment or explicitly authorize credit closure with a mandatory reason.`,
          "OUTSTANDING_BALANCE_REQUIRES_PAYMENT_OR_CREDIT"
        );
      }
      if (
        !payload.creditClosureReason ||
        payload.creditClosureReason.trim().length < 5
      ) {
        throw AppError.badRequest(
          "A credit closure reason (minimum 5 characters) is required",
          "CREDIT_CLOSURE_REASON_REQUIRED"
        );
      }
      creditClosureDoc = {
        authorized: true,
        reason: payload.creditClosureReason.trim(),
        authorizedBy: actingUser._id,
        authorizedAt: now,
        outstandingBalanceAtClosurePaise: balances.outstandingPaise,
      };
    } else if (
      payload.authorizeCreditClosure ||
      payload.authorizeLegacyUnpricedClosure
    ) {
      throw AppError.badRequest(
        "Credit or legacy closure authorization flags are only permitted when an outstanding balance or unpriced legacy delivery exists",
        "INVALID_CLOSURE_FLAGS"
      );
    }

    // Record shop-reconciled damaged egg write-offs idempotently (no double deduction / no restoration)
    let createdWriteOffMovements = [];
    if (!delivery.reconciledDamageWriteOffRecordedAt) {
      const deliveryItemsById = new Map(
        (delivery.items || []).map((di) => [di.inventoryItem.toString(), di])
      );
      createdWriteOffMovements = await recordReconciledDamageWriteOffs({
        reconciliationItems: rec.items || [],
        deliveryItemsById,
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        actingUserId: actingUser._id,
        session,
      });
    }

    const closureNotes = (payload.closureNotes || "").trim();

    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        deliveryStatus: DELIVERY_STATUSES.RECONCILED,
        reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
        __v: delivery.__v,
      },
      {
        $set: {
          deliveryStatus: DELIVERY_STATUSES.COMPLETED,
          returnStatus: effectiveReturnStatus,
          reconciledDamageWriteOffRecordedAt:
            delivery.reconciledDamageWriteOffRecordedAt || now,
          completedAt: now,
          closedAt: now,
          closedBy: actingUser._id,
          closureNotes,
          closureIdempotencyKey: idempotencyKey || null,
          totalAmountDuePaise: balances.totalAmountDuePaise,
          verifiedPaidPaise: balances.verifiedPaidPaise,
          pendingVerificationPaise: balances.pendingVerificationPaise,
          rejectedPaymentPaise: balances.rejectedPaymentPaise,
          outstandingPaise: balances.outstandingPaise,
          paymentStatus: balances.paymentStatus,
          creditClosure: creditClosureDoc,
          legacyUnpricedClosure: legacyClosureDoc,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery state changed concurrently during closure. Please refresh and retry.",
        "CONCURRENT_CLOSURE_MODIFICATION"
      );
    }

    // Correction 6: Restore driver availability ONLY after delivery transitions to COMPLETED AND no other active deliveries exist
    if (delivery.assignedDeliveryPersonnel) {
      const otherActive = await Delivery.exists({
        _id: { $ne: delivery._id },
        assignedDeliveryPersonnel: delivery.assignedDeliveryPersonnel,
        deliveryStatus: { $in: ACTIVE_DRIVER_DELIVERY_STATUSES },
      }).session(session);

      if (!otherActive) {
        await User.findOneAndUpdate(
          {
            _id: delivery.assignedDeliveryPersonnel,
            role: ROLES.DELIVERY_PERSONNEL,
            accountStatus: ACCOUNT_STATUSES.ACTIVE,
            availabilityStatus: {
              $in: [
                DELIVERY_AVAILABILITY.ASSIGNED,
                DELIVERY_AVAILABILITY.ON_DELIVERY,
                DELIVERY_AVAILABILITY.RETURNING,
              ],
            },
          },
          { $set: { availabilityStatus: DELIVERY_AVAILABILITY.AVAILABLE } },
          { session }
        );
      }
    }

    if (delivery.sourceOrder) {
      await syncOrderOnDeliveryCompletedTx({
        delivery: updatedDelivery,
        reconciliation: rec,
        billing,
        actingUser,
        now,
        session,
      });
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({
        session,
        updatedDelivery,
        createdWriteOffMovements,
      });
    }

    if (delivery.assignedDeliveryPersonnel) {
      await createNotification({
        recipient: delivery.assignedDeliveryPersonnel,
        title: `Delivery Completed: ${delivery.deliveryReference}`,
        message: creditClosureDoc
          ? `Delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) was closed under approved credit (${formatPaiseToInr(
              balances.outstandingPaise
            )} remaining).`
          : `Delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) is now completed and closed.`,
        type: NOTIFICATION_TYPES.DELIVERY_COMPLETED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    if (creditClosureDoc) {
      await notifyActiveAdmins({
        title: `Credit Closure Authorized: ${delivery.deliveryReference}`,
        message: `${actorDoc.fullName} closed delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) with outstanding credit of ${formatPaiseToInr(
          balances.outstandingPaise
        )}. Reason: ${creditClosureDoc.reason}`,
        type: NOTIFICATION_TYPES.DELIVERY_CREDIT_CLOSED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    if (legacyClosureDoc) {
      await notifyActiveAdmins({
        title: `Legacy Closure Authorized: ${delivery.deliveryReference}`,
        message: `${actorDoc.fullName} closed legacy unpriced delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}). Reason: ${legacyClosureDoc.reason}`,
        type: NOTIFICATION_TYPES.DELIVERY_LEGACY_CLOSURE_AUTHORIZED,
        relatedEntityType: "Delivery",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action: creditClosureDoc
        ? "DELIVERY_CREDIT_CLOSED"
        : legacyClosureDoc
        ? "DELIVERY_LEGACY_CLOSURE_AUTHORIZED"
        : "DELIVERY_CLOSED",
      module: "DELIVERIES",
      entityType: "Delivery",
      entityId: delivery._id,
      description: creditClosureDoc
        ? `Closed delivery ${delivery.deliveryReference} under authorized credit (${formatPaiseToInr(
            balances.outstandingPaise
          )} outstanding)`
        : legacyClosureDoc
        ? `Closed legacy unpriced delivery ${delivery.deliveryReference}`
        : `Closed and completed delivery ${delivery.deliveryReference}`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        returnStatus: effectiveReturnStatus,
        paymentStatus: balances.paymentStatus,
        outstandingBalanceAtClosurePaise: balances.outstandingPaise,
        creditClosure: creditClosureDoc,
        legacyUnpricedClosure: legacyClosureDoc,
        writeOffMovementIds: createdWriteOffMovements.map((m) => m._id),
        closureNotes,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const popDelivery = await loadPopulatedDelivery(delivery._id, session);
    return {
      delivery: serializeDelivery(popDelivery),
      createdWriteOffMovements: createdWriteOffMovements.map(serializeMovement),
      idempotentReplay: false,
    };
  });
};
