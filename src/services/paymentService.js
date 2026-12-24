import {
  ACCOUNT_STATUSES,
  ADMIN_ROLES,
  APPROVAL_STATUSES,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import {
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_VERIFICATION_STATUSES,
  RECONCILIATION_STATUSES,
} from "../constants/delivery.js";
import Delivery from "../models/Delivery.js";
import DeliveryReconciliation from "../models/DeliveryReconciliation.js";
import PaymentRecord from "../models/PaymentRecord.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import {
  calculateLineBillablePaise,
  formatPaiseToInr,
  sumPaise,
} from "../utils/currency.js";
import { escapeRegex } from "../utils/duration.js";
import { recordAuditLog } from "./auditService.js";
import { serializeDelivery } from "./deliveryService.js";
import {
  destroyPaymentEvidenceSafe,
  fetchAuthorizedPaymentEvidence,
  uploadValidatedPaymentEvidence,
  validateEvidenceFileBuffer,
} from "./evidenceStorageService.js";
import { runTransaction } from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";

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

export const serializePaymentRecord = (doc) => {
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    id: plain._id.toString(),
    delivery: plain.delivery?._id
      ? plain.delivery._id.toString()
      : plain.delivery?.toString?.() || null,
    deliveryReference: plain.deliveryReference,
    reconciliation: plain.reconciliation?.toString?.() || plain.reconciliation,
    shop: plain.shop?.toString?.() || plain.shop,
    shopSnapshot: plain.shopSnapshot,
    assignedDeliveryPersonnel: serializeUserRef(plain.assignedDeliveryPersonnel),
    submittedBy: serializeUserRef(plain.submittedBy),
    submittedByRole: plain.submittedByRole,
    isAdminDirectPayment: Boolean(plain.isAdminDirectPayment),
    adminDirectReason: plain.adminDirectReason ?? "",
    submittedAt: plain.submittedAt,
    amountPaise: plain.amountPaise,
    paymentMethod: plain.paymentMethod,
    transactionReference: plain.transactionReference ?? null,
    collectorNotes: plain.collectorNotes ?? "",
    hasEvidence: Boolean(plain.evidence?.publicId),
    evidence: plain.evidence?.publicId
      ? {
          storageProvider: plain.evidence.storageProvider,
          format: plain.evidence.format,
          mimeType: plain.evidence.mimeType,
          bytes: plain.evidence.bytes,
          width: plain.evidence.width ?? null,
          height: plain.evidence.height ?? null,
          originalFilename: plain.evidence.originalFilename ?? "",
          uploadedAt: plain.evidence.uploadedAt,
          uploadedBy: serializeUserRef(plain.evidence.uploadedBy),
          viewPath: `/deliveries/payments/${plain._id.toString()}/evidence`,
        }
      : null,
    verificationStatus: plain.verificationStatus,
    verifiedBy: serializeUserRef(plain.verifiedBy),
    verifiedAt: plain.verifiedAt || null,
    rejectionReason: plain.rejectionReason ?? null,
    verificationHistory: (plain.verificationHistory || []).map((entry) => ({
      status: entry.status,
      decidedBy: serializeUserRef(entry.decidedBy),
      decidedAt: entry.decidedAt,
      reason: entry.reason ?? "",
    })),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const populatePaymentQuery = (query) =>
  query
    .populate("assignedDeliveryPersonnel", "fullName email phone role")
    .populate("submittedBy", "fullName email role")
    .populate("verifiedBy", "fullName email role")
    .populate("evidence.uploadedBy", "fullName email role")
    .populate("verificationHistory.decidedBy", "fullName email role");

const loadPopulatedPaymentById = async (paymentId, session = null) => {
  const query = PaymentRecord.findById(paymentId);
  if (session) query.session(session);
  return populatePaymentQuery(query).lean();
};

const loadPopulatedDelivery = async (deliveryId, session = null) => {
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

const assertDriverOwnershipOrAdmin = (delivery, actingUser) => {
  if (ADMIN_ROLES.includes(actingUser.role)) return;

  const assignedId =
    delivery.assignedDeliveryPersonnel?._id?.toString?.() ||
    delivery.assignedDeliveryPersonnel?.toString?.() ||
    null;

  if (!assignedId || assignedId !== actingUser._id.toString()) {
    throw AppError.forbidden(
      "You are not authorized to access payment details for this delivery"
    );
  }
};

export const computeAuthoritativeBilling = (delivery, reconciliation) => {
  const deliveryPriceMap = new Map(
    (delivery.items || []).map((item) => [
      item.inventoryItem.toString(),
      item,
    ])
  );

  const recItems = reconciliation?.items || [];
  let pricingConfigured = recItems.length > 0;

  const lineBreakdowns = recItems.map((recItem) => {
    const dItem = deliveryPriceMap.get(recItem.inventoryItem.toString());
    const unitPricePaise = dItem?.pricePerEggPaise ?? null;
    const validPrice =
      Number.isInteger(unitPricePaise) && unitPricePaise >= 1;

    if (!validPrice) {
      pricingConfigured = false;
    }

    const lineAmountDuePaise = validPrice
      ? calculateLineBillablePaise(recItem.deliveredEggs, unitPricePaise)
      : null;

    return {
      inventoryItem: recItem.inventoryItem.toString(),
      itemNameSnapshot: recItem.itemNameSnapshot,
      eggTypeSnapshot: recItem.eggTypeSnapshot,
      gradeSnapshot: recItem.gradeSnapshot ?? "",
      dispatchedEggs: recItem.dispatchedEggs,
      deliveredEggs: recItem.deliveredEggs,
      undeliveredEggs: recItem.undeliveredEggs,
      damagedEggs: recItem.damagedEggs,
      pricePerEggPaise: unitPricePaise,
      priceSource: dItem?.priceSource || "UNPRICED",
      priceOverrideReason: dItem?.priceOverrideReason || null,
      lineAmountDuePaise,
    };
  });

  const totalAmountDuePaise = pricingConfigured
    ? sumPaise(lineBreakdowns.map((l) => l.lineAmountDuePaise))
    : null;

  return {
    pricingConfigured,
    totalAmountDuePaise,
    lineBreakdowns,
  };
};

export const computePaymentBalancesFromRecords = (
  totalAmountDuePaise,
  paymentRecords = []
) => {
  const verifiedPaidPaise = sumPaise(
    paymentRecords
      .filter(
        (p) => p.verificationStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED
      )
      .map((p) => p.amountPaise)
  );

  const pendingVerificationPaise = sumPaise(
    paymentRecords
      .filter(
        (p) =>
          p.verificationStatus ===
          PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION
      )
      .map((p) => p.amountPaise)
  );

  const rejectedPaymentPaise = sumPaise(
    paymentRecords
      .filter(
        (p) => p.verificationStatus === PAYMENT_VERIFICATION_STATUSES.REJECTED
      )
      .map((p) => p.amountPaise)
  );

  if (totalAmountDuePaise === null || totalAmountDuePaise === undefined) {
    return {
      totalAmountDuePaise: null,
      verifiedPaidPaise,
      pendingVerificationPaise,
      rejectedPaymentPaise,
      outstandingPaise: null,
      availableHeadroomPaise: 0,
      paymentStatus: DELIVERY_PAYMENT_STATUSES.NOT_APPLICABLE,
    };
  }

  const outstandingPaise = Math.max(0, totalAmountDuePaise - verifiedPaidPaise);
  const availableHeadroomPaise = Math.max(
    0,
    totalAmountDuePaise - verifiedPaidPaise - pendingVerificationPaise
  );

  let paymentStatus;
  if (verifiedPaidPaise >= totalAmountDuePaise) {
    paymentStatus = DELIVERY_PAYMENT_STATUSES.PAID;
  } else if (pendingVerificationPaise > 0) {
    paymentStatus = DELIVERY_PAYMENT_STATUSES.PENDING_VERIFICATION;
  } else if (verifiedPaidPaise > 0) {
    paymentStatus = DELIVERY_PAYMENT_STATUSES.PARTIALLY_PAID;
  } else if (rejectedPaymentPaise > 0) {
    paymentStatus = DELIVERY_PAYMENT_STATUSES.REJECTED;
  } else {
    paymentStatus = DELIVERY_PAYMENT_STATUSES.UNPAID;
  }

  return {
    totalAmountDuePaise,
    verifiedPaidPaise,
    pendingVerificationPaise,
    rejectedPaymentPaise,
    outstandingPaise,
    availableHeadroomPaise,
    paymentStatus,
  };
};

const isDeliveryEligibleForPayments = (delivery, rec) => {
  const approvedRec =
    delivery.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED &&
    Boolean(rec && rec.status === RECONCILIATION_STATUSES.APPROVED);

  if (!approvedRec) return false;

  if (delivery.deliveryStatus === DELIVERY_STATUSES.RECONCILED) {
    return true;
  }

  return (
    delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED &&
    Boolean(delivery.creditClosure?.authorized)
  );
};

const buildFinancialSummary = async (delivery, session = null) => {
  let rec = null;
  if (delivery.reconciliation) {
    const recQuery = DeliveryReconciliation.findById(delivery.reconciliation);
    if (session) recQuery.session(session);
    rec = await recQuery.lean();
  }

  const paymentsQuery = populatePaymentQuery(
    PaymentRecord.find({ delivery: delivery._id }).sort({
      createdAt: -1,
      _id: -1,
    })
  );
  if (session) paymentsQuery.session(session);
  const payments = await paymentsQuery.lean();

  const isReconciledAndApproved = isDeliveryEligibleForPayments(delivery, rec);

  const billing = isReconciledAndApproved
    ? computeAuthoritativeBilling(delivery, rec)
    : {
        pricingConfigured: false,
        totalAmountDuePaise: null,
        lineBreakdowns: [],
      };

  const balances = computePaymentBalancesFromRecords(
    billing.totalAmountDuePaise,
    payments
  );

  return {
    reconciliation: rec,
    payments,
    billing,
    balances,
    isReconciledAndApproved,
  };
};

export const getDeliveryPaymentsOverview = async ({
  deliveryId,
  actingUser,
}) => {
  const delivery = await loadPopulatedDelivery(deliveryId);
  if (!delivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrAdmin(delivery, actingUser);

  const summary = await buildFinancialSummary(delivery);
  const canSubmitPayment =
    summary.isReconciledAndApproved &&
    summary.billing.pricingConfigured &&
    summary.balances.availableHeadroomPaise > 0;

  return {
    delivery: serializeDelivery(delivery),
    financialSummary: {
      currency: "INR",
      ...summary.balances,
      pricingConfigured: summary.billing.pricingConfigured,
      lineBreakdowns: summary.billing.lineBreakdowns,
    },
    payments: summary.payments.map(serializePaymentRecord),
    eligibility: {
      isReconciledAndApproved: summary.isReconciledAndApproved,
      pricingConfigured: summary.billing.pricingConfigured,
      canSubmitPayment,
      availableHeadroomPaise: summary.balances.availableHeadroomPaise,
    },
  };
};

export const listPaymentRecords = async ({
  verificationStatus,
  paymentMethod,
  deliveryId,
  shopId,
  deliveryPersonnelId,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};
  if (verificationStatus) filter.verificationStatus = verificationStatus;
  if (paymentMethod) filter.paymentMethod = paymentMethod;
  if (deliveryId) filter.delivery = deliveryId;
  if (shopId) filter.shop = shopId;
  if (deliveryPersonnelId) filter.assignedDeliveryPersonnel = deliveryPersonnelId;

  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { deliveryReference: pattern },
      { transactionReference: pattern },
      { "shopSnapshot.shopName": pattern },
      { "shopSnapshot.city": pattern },
    ];
  }

  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    populatePaymentQuery(
      PaymentRecord.find(filter)
        .sort({ submittedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
    ).lean(),
    PaymentRecord.countDocuments(filter),
  ]);

  return {
    payments: rows.map(serializePaymentRecord),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const getPaymentRecordDetail = async ({ paymentId, actingUser }) => {
  const payment = await loadPopulatedPaymentById(paymentId);
  if (!payment) {
    throw AppError.notFound("Payment record not found", "PAYMENT_NOT_FOUND");
  }

  const delivery = await loadPopulatedDelivery(payment.delivery);
  if (!delivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrAdmin(delivery, actingUser);

  const summary = await buildFinancialSummary(delivery);
  return {
    payment: serializePaymentRecord(payment),
    delivery: serializeDelivery(delivery),
    financialSummary: {
      currency: "INR",
      ...summary.balances,
      pricingConfigured: summary.billing.pricingConfigured,
      lineBreakdowns: summary.billing.lineBreakdowns,
    },
  };
};

export const getAuthorizedPaymentEvidenceBinary = async ({
  paymentId,
  actingUser,
}) => {
  const payment = await PaymentRecord.findById(paymentId).lean();
  if (!payment) {
    throw AppError.notFound("Payment record not found", "PAYMENT_NOT_FOUND");
  }

  const delivery = await Delivery.findById(payment.delivery)
    .select("assignedDeliveryPersonnel")
    .lean();
  if (!delivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrAdmin(delivery, actingUser);

  if (!payment.evidence?.publicId) {
    throw AppError.notFound(
      "No payment evidence is attached to this payment record",
      "EVIDENCE_NOT_FOUND"
    );
  }

  return fetchAuthorizedPaymentEvidence(payment.evidence);
};

export const submitDeliveryPayment = async ({
  deliveryId,
  payload,
  file = null,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const isAdminActor = ADMIN_ROLES.includes(actingUser.role);

  const preDelivery = await loadPopulatedDelivery(deliveryId);
  if (!preDelivery) {
    throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
  }

  assertDriverOwnershipOrAdmin(preDelivery, actingUser);

  if (idempotencyKey) {
    const existing = await PaymentRecord.findOne({
      delivery: preDelivery._id,
      submissionIdempotencyKey: idempotencyKey,
    }).lean();

    if (existing) {
      const populatedPayment = await loadPopulatedPaymentById(existing._id);
      const summary = await buildFinancialSummary(preDelivery);
      return {
        payment: serializePaymentRecord(populatedPayment),
        delivery: serializeDelivery(preDelivery),
        financialSummary: {
          currency: "INR",
          ...summary.balances,
          pricingConfigured: summary.billing.pricingConfigured,
          lineBreakdowns: summary.billing.lineBreakdowns,
        },
        idempotentReplay: true,
      };
    }
  }

  if (isAdminActor) {
    const adminReason = (payload.adminDirectReason || "").trim();
    if (adminReason.length < 3) {
      throw AppError.badRequest(
        "A mandatory reason (minimum 3 characters) is required when an administrator records a direct counter payment",
        "ADMIN_PAYMENT_REASON_REQUIRED"
      );
    }
  }

  const canAcceptPostClosureCredit =
    preDelivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED &&
    Boolean(preDelivery.creditClosure?.authorized);

  if (
    preDelivery.reconciliationStatus !== RECONCILIATION_STATUSES.APPROVED ||
    (preDelivery.deliveryStatus !== DELIVERY_STATUSES.RECONCILED &&
      !canAcceptPostClosureCredit)
  ) {
    throw AppError.conflict(
      preDelivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED
        ? "Completed delivery cannot accept new payments without an authorized credit closure balance"
        : "Payments can only be recorded after delivery quantity reconciliation is APPROVED",
      preDelivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED
        ? "DELIVERY_ALREADY_COMPLETED"
        : "DELIVERY_NOT_RECONCILED"
    );
  }

  const preSummary = await buildFinancialSummary(preDelivery);
  if (!preSummary.billing.pricingConfigured) {
    throw AppError.conflict(
      "Product pricing snapshots are not configured for all items in this delivery",
      "DELIVERY_PRICING_NOT_CONFIGURED"
    );
  }

  if (preSummary.balances.totalAmountDuePaise <= 0) {
    throw AppError.conflict(
      "This delivery has zero billable amount due",
      "ZERO_BALANCE_DUE"
    );
  }

  if (
    !Number.isSafeInteger(payload.amountPaise) ||
    payload.amountPaise < 1
  ) {
    throw AppError.badRequest(
      "Payment amount must be a positive integer in paise",
      "INVALID_PAYMENT_AMOUNT"
    );
  }

  if (payload.amountPaise > preSummary.balances.availableHeadroomPaise) {
    throw AppError.badRequest(
      `Payment amount (${formatPaiseToInr(
        payload.amountPaise
      )}) exceeds available uncollected headroom (${formatPaiseToInr(
        preSummary.balances.availableHeadroomPaise
      )})`,
      "OVERPAYMENT_NOT_ALLOWED"
    );
  }

  if (payload.paymentMethod === PAYMENT_METHODS.UPI) {
    const ref = (payload.transactionReference || "").trim();
    if (ref.length < 3) {
      throw AppError.badRequest(
        "UPI transaction reference is mandatory",
        "TRANSACTION_REFERENCE_REQUIRED"
      );
    }
  }

  // Validate actual magic bytes and size BEFORE uploading to Cloudinary
  validateEvidenceFileBuffer(file);

  const uploadedEvidence = file
    ? await uploadValidatedPaymentEvidence({
        file,
        deliveryId: preDelivery._id,
        actingUserId: actingUser._id,
      })
    : null;

  try {
    return await runTransaction(async (session) => {
      const actorDoc = await User.findById(actingUser._id).session(session);
      if (
        !actorDoc ||
        actorDoc.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
        (!ADMIN_ROLES.includes(actorDoc.role) &&
          actorDoc.approvalStatus !== APPROVAL_STATUSES.APPROVED)
      ) {
        throw AppError.forbidden(
          "Your account is not active or authorized to submit payments"
        );
      }

      const delivery = await Delivery.findById(deliveryId).session(session);
      if (!delivery) {
        throw AppError.notFound(
          "Delivery order not found",
          "DELIVERY_NOT_FOUND"
        );
      }

      assertDriverOwnershipOrAdmin(delivery, actingUser);

      if (idempotencyKey) {
        const dupInTx = await PaymentRecord.findOne({
          delivery: delivery._id,
          submissionIdempotencyKey: idempotencyKey,
        }).session(session);

        if (dupInTx) {
          const [popPayment, popDelivery] = await Promise.all([
            loadPopulatedPaymentById(dupInTx._id, session),
            loadPopulatedDelivery(delivery._id, session),
          ]);
          const sumInTx = await buildFinancialSummary(popDelivery, session);
          return {
            payment: serializePaymentRecord(popPayment),
            delivery: serializeDelivery(popDelivery),
            financialSummary: {
              currency: "INR",
              ...sumInTx.balances,
              pricingConfigured: sumInTx.billing.pricingConfigured,
              lineBreakdowns: sumInTx.billing.lineBreakdowns,
            },
            idempotentReplay: true,
          };
        }
      }

      const allowCompletedCreditInTx =
        delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED &&
        Boolean(delivery.creditClosure?.authorized);

      if (
        delivery.reconciliationStatus !== RECONCILIATION_STATUSES.APPROVED ||
        (delivery.deliveryStatus !== DELIVERY_STATUSES.RECONCILED &&
          !allowCompletedCreditInTx)
      ) {
        throw AppError.conflict(
          delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED
            ? "Completed delivery cannot accept new payments without an authorized credit closure balance"
            : "Payments can only be recorded for RECONCILED deliveries",
          delivery.deliveryStatus === DELIVERY_STATUSES.COMPLETED
            ? "DELIVERY_ALREADY_COMPLETED"
            : "DELIVERY_NOT_RECONCILED"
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

      const billing = computeAuthoritativeBilling(delivery, rec);
      if (!billing.pricingConfigured || billing.totalAmountDuePaise <= 0) {
        throw AppError.conflict(
          "Valid product pricing snapshot and positive billable amount are required",
          "DELIVERY_PRICING_NOT_CONFIGURED"
        );
      }

      const existingRecords = await PaymentRecord.find({
        delivery: delivery._id,
      }).session(session);

      const currentBalances = computePaymentBalancesFromRecords(
        billing.totalAmountDuePaise,
        existingRecords
      );

      if (
        currentBalances.verifiedPaidPaise +
          currentBalances.pendingVerificationPaise +
          payload.amountPaise >
        billing.totalAmountDuePaise
      ) {
        throw AppError.conflict(
          `Payment submission (${formatPaiseToInr(
            payload.amountPaise
          )}) would exceed approved billable total (${formatPaiseToInr(
            billing.totalAmountDuePaise
          )})`,
          "OVERPAYMENT_NOT_ALLOWED"
        );
      }

      const now = new Date();
      const txRef =
        payload.paymentMethod === PAYMENT_METHODS.UPI
          ? payload.transactionReference.trim()
          : payload.transactionReference?.trim() || null;

      const [createdPayment] = await PaymentRecord.create(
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
              city: delivery.shopSnapshot.city,
            },
            assignedDeliveryPersonnel: delivery.assignedDeliveryPersonnel,
            submittedBy: actingUser._id,
            submittedByRole: actingUser.role,
            isAdminDirectPayment: isAdminActor,
            adminDirectReason: isAdminActor
              ? payload.adminDirectReason.trim()
              : "",
            submittedAt: now,
            amountPaise: payload.amountPaise,
            paymentMethod: payload.paymentMethod,
            transactionReference: txRef,
            collectorNotes: (payload.collectorNotes || "").trim(),
            evidence: uploadedEvidence,
            verificationStatus:
              PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
            submissionIdempotencyKey: idempotencyKey || null,
            verificationHistory: [
              {
                status: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
                decidedBy: actingUser._id,
                decidedAt: now,
                reason: isAdminActor ? payload.adminDirectReason.trim() : "",
                idempotencyKey: idempotencyKey || null,
              },
            ],
          },
        ],
        { session }
      );

      const nextBalances = computePaymentBalancesFromRecords(
        billing.totalAmountDuePaise,
        [...existingRecords, createdPayment]
      );

      const updatedDelivery = await Delivery.findOneAndUpdate(
        {
          _id: delivery._id,
          deliveryStatus: {
            $in: [DELIVERY_STATUSES.RECONCILED, DELIVERY_STATUSES.COMPLETED],
          },
          reconciliationStatus: RECONCILIATION_STATUSES.APPROVED,
          __v: delivery.__v,
          $expr: {
            $lte: [
              {
                $add: [
                  { $ifNull: ["$verifiedPaidPaise", 0] },
                  { $ifNull: ["$pendingVerificationPaise", 0] },
                  payload.amountPaise,
                ],
              },
              billing.totalAmountDuePaise,
            ],
          },
        },
        {
          $set: {
            totalAmountDuePaise: nextBalances.totalAmountDuePaise,
            verifiedPaidPaise: nextBalances.verifiedPaidPaise,
            pendingVerificationPaise: nextBalances.pendingVerificationPaise,
            rejectedPaymentPaise: nextBalances.rejectedPaymentPaise,
            outstandingPaise: nextBalances.outstandingPaise,
            paymentStatus: nextBalances.paymentStatus,
            lastUpdatedBy: actingUser._id,
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedDelivery) {
        throw AppError.conflict(
          "Concurrent payment or overpayment detected. Please refresh and retry.",
          "CONCURRENT_PAYMENT_MODIFICATION"
        );
      }

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({ session, createdPayment });
      }

      if (!isAdminActor) {
        await notifyActiveAdmins({
          title: `Payment Submitted: ${delivery.deliveryReference}`,
          message: `${actorDoc.fullName} submitted a ${payload.paymentMethod} payment of ${formatPaiseToInr(
            payload.amountPaise
          )} for delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}).`,
          type: NOTIFICATION_TYPES.PAYMENT_SUBMITTED,
          relatedEntityType: "PaymentRecord",
          relatedEntityId: delivery._id,
          session,
          throwOnError: true,
        });
      } else {
        await notifyActiveAdmins({
          title: `Direct Payment Recorded: ${delivery.deliveryReference}`,
          message: `${actorDoc.fullName} recorded a direct ${payload.paymentMethod} payment of ${formatPaiseToInr(
            payload.amountPaise
          )} for delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}).`,
          type: NOTIFICATION_TYPES.PAYMENT_SUBMITTED,
          relatedEntityType: "PaymentRecord",
          relatedEntityId: delivery._id,
          session,
          throwOnError: true,
        });
        if (delivery.assignedDeliveryPersonnel) {
          await createNotification({
            recipient: delivery.assignedDeliveryPersonnel,
            title: `Direct Payment Recorded: ${delivery.deliveryReference}`,
            message: `Administrator ${actorDoc.fullName} recorded a ${payload.paymentMethod} payment of ${formatPaiseToInr(
              payload.amountPaise
            )} for delivery ${delivery.deliveryReference}.`,
            type: NOTIFICATION_TYPES.PAYMENT_SUBMITTED,
            relatedEntityType: "PaymentRecord",
            relatedEntityId: delivery._id,
            session,
            throwOnError: true,
          });
        }
      }

      await recordAuditLog({
        userId: actingUser._id,
        action: "PAYMENT_SUBMITTED",
        module: "PAYMENTS",
        entityType: "PaymentRecord",
        entityId: createdPayment._id,
        description: `${actorDoc.fullName} (${actingUser.role}) submitted ${payload.paymentMethod} payment of ${formatPaiseToInr(
          payload.amountPaise
        )} for delivery ${delivery.deliveryReference}`,
        metadata: {
          deliveryId: delivery._id,
          deliveryReference: delivery.deliveryReference,
          amountPaise: payload.amountPaise,
          paymentMethod: payload.paymentMethod,
          isAdminDirectPayment: isAdminActor,
          hasEvidence: Boolean(uploadedEvidence),
          idempotencyKey: idempotencyKey || null,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      const [popPayment, popDelivery] = await Promise.all([
        loadPopulatedPaymentById(createdPayment._id, session),
        loadPopulatedDelivery(delivery._id, session),
      ]);

      return {
        payment: serializePaymentRecord(popPayment),
        delivery: serializeDelivery(popDelivery),
        financialSummary: {
          currency: "INR",
          ...nextBalances,
          pricingConfigured: billing.pricingConfigured,
          lineBreakdowns: billing.lineBreakdowns,
        },
        idempotentReplay: false,
      };
    });
  } catch (error) {
    if (uploadedEvidence?.publicId) {
      await destroyPaymentEvidenceSafe(uploadedEvidence.publicId, {
        deliveryId: preDelivery._id,
        reason: "PAYMENT_SUBMISSION_TX_FAILED",
      });
    }
    if (error?.code === 11000 && error?.keyPattern?.submissionIdempotencyKey) {
      throw AppError.conflict(
        "Duplicate payment submission request detected",
        "DUPLICATE_REQUEST"
      );
    }
    throw error;
  }
};

const applyPaymentVerificationDecision = async ({
  paymentId,
  targetStatus,
  reasonOrNotes = "",
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  if (!ADMIN_ROLES.includes(actingUser.role)) {
    throw AppError.forbidden(
      "Only authorized administrators can verify or reject payments"
    );
  }

  return runTransaction(async (session) => {
    const actorDoc = await User.findById(actingUser._id).session(session);
    if (!actorDoc || actorDoc.accountStatus !== ACCOUNT_STATUSES.ACTIVE) {
      throw AppError.forbidden(
        "Your administrator account is not active to process payment verification"
      );
    }

    const payment = await PaymentRecord.findById(paymentId).session(session);
    if (!payment) {
      throw AppError.notFound("Payment record not found", "PAYMENT_NOT_FOUND");
    }

    if (
      payment.submittedBy.toString() === actingUser._id.toString() &&
      actingUser.role === ROLES.DELIVERY_PERSONNEL
    ) {
      throw AppError.forbidden(
        "Delivery personnel cannot verify or reject their own payment submissions"
      );
    }

    const latestHistory =
      payment.verificationHistory[payment.verificationHistory.length - 1];
    if (
      idempotencyKey &&
      latestHistory?.idempotencyKey === idempotencyKey &&
      payment.verificationStatus === targetStatus
    ) {
      const [popPayment, popDelivery] = await Promise.all([
        loadPopulatedPaymentById(payment._id, session),
        loadPopulatedDelivery(payment.delivery, session),
      ]);
      const sumInTx = await buildFinancialSummary(popDelivery, session);
      return {
        payment: serializePaymentRecord(popPayment),
        delivery: serializeDelivery(popDelivery),
        financialSummary: {
          currency: "INR",
          ...sumInTx.balances,
          pricingConfigured: sumInTx.billing.pricingConfigured,
          lineBreakdowns: sumInTx.billing.lineBreakdowns,
        },
        idempotentReplay: true,
      };
    }

    if (
      payment.verificationStatus !==
      PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION
    ) {
      throw AppError.conflict(
        `Payment record has already been ${payment.verificationStatus} and cannot be modified`,
        "INVALID_PAYMENT_TRANSITION"
      );
    }

    const delivery = await Delivery.findById(payment.delivery).session(session);
    if (!delivery) {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }

    const rec = await DeliveryReconciliation.findById(
      payment.reconciliation
    ).session(session);
    const billing = computeAuthoritativeBilling(delivery, rec);

    const allPayments = await PaymentRecord.find({
      delivery: delivery._id,
    }).session(session);

    const simulatedRecords = allPayments.map((p) => {
      if (p._id.toString() === payment._id.toString()) {
        return {
          ...p.toObject(),
          verificationStatus: targetStatus,
        };
      }
      return p;
    });

    const nextBalances = computePaymentBalancesFromRecords(
      billing.totalAmountDuePaise,
      simulatedRecords
    );

    if (
      targetStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED &&
      nextBalances.verifiedPaidPaise > billing.totalAmountDuePaise
    ) {
      throw AppError.conflict(
        "Verification blocked: cumulative verified payments would exceed delivery amount due",
        "OVERPAYMENT_NOT_ALLOWED"
      );
    }

    const now = new Date();
    const cleanedText = (reasonOrNotes || "").trim();
    const isReject = targetStatus === PAYMENT_VERIFICATION_STATUSES.REJECTED;

    if (isReject && cleanedText.length < 3) {
      throw AppError.badRequest(
        "Rejection reason (minimum 3 characters) is required",
        "REJECTION_REASON_REQUIRED"
      );
    }

    const updatedPayment = await PaymentRecord.findOneAndUpdate(
      {
        _id: payment._id,
        verificationStatus: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
        __v: payment.__v,
      },
      {
        $set: {
          verificationStatus: targetStatus,
          verifiedBy: actingUser._id,
          verifiedAt: now,
          rejectionReason: isReject ? cleanedText : null,
        },
        $push: {
          verificationHistory: {
            status: targetStatus,
            decidedBy: actingUser._id,
            decidedAt: now,
            reason: cleanedText,
            idempotencyKey: idempotencyKey || null,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedPayment) {
      throw AppError.conflict(
        "Payment record was verified or rejected concurrently. Please refresh.",
        "CONCURRENT_PAYMENT_MODIFICATION"
      );
    }

    // Delivery stays RECONCILED (never auto-closed in Phase 7)
    const updatedDelivery = await Delivery.findOneAndUpdate(
      {
        _id: delivery._id,
        __v: delivery.__v,
      },
      {
        $set: {
          totalAmountDuePaise: nextBalances.totalAmountDuePaise,
          verifiedPaidPaise: nextBalances.verifiedPaidPaise,
          pendingVerificationPaise: nextBalances.pendingVerificationPaise,
          rejectedPaymentPaise: nextBalances.rejectedPaymentPaise,
          outstandingPaise: nextBalances.outstandingPaise,
          paymentStatus: nextBalances.paymentStatus,
          lastUpdatedBy: actingUser._id,
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedDelivery) {
      throw AppError.conflict(
        "Delivery balance changed concurrently during payment verification. Please retry.",
        "CONCURRENT_PAYMENT_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, updatedPayment });
    }

    const driverRecipient = delivery.assignedDeliveryPersonnel;
    if (driverRecipient) {
      await createNotification({
        recipient: driverRecipient,
        title:
          targetStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED
            ? `Payment Approved: ${delivery.deliveryReference}`
            : `Payment Rejected: ${delivery.deliveryReference}`,
        message:
          targetStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED
            ? `${payment.paymentMethod} payment of ${formatPaiseToInr(
                payment.amountPaise
              )} for delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) has been verified.`
            : `${payment.paymentMethod} payment of ${formatPaiseToInr(
                payment.amountPaise
              )} for delivery ${delivery.deliveryReference} (${delivery.shopSnapshot.shopName}) was rejected.`,
        type:
          targetStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED
            ? NOTIFICATION_TYPES.PAYMENT_VERIFIED
            : NOTIFICATION_TYPES.PAYMENT_REJECTED,
        relatedEntityType: "PaymentRecord",
        relatedEntityId: delivery._id,
        session,
        throwOnError: true,
      });
    }

    await recordAuditLog({
      userId: actingUser._id,
      action:
        targetStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED
          ? "PAYMENT_VERIFIED"
          : "PAYMENT_REJECTED",
      module: "PAYMENTS",
      entityType: "PaymentRecord",
      entityId: payment._id,
      description: `Administrator ${
        targetStatus === PAYMENT_VERIFICATION_STATUSES.VERIFIED
          ? "approved"
          : "rejected"
      } ${payment.paymentMethod} payment of ${formatPaiseToInr(
        payment.amountPaise
      )} for delivery ${delivery.deliveryReference}`,
      metadata: {
        deliveryId: delivery._id,
        deliveryReference: delivery.deliveryReference,
        paymentId: payment._id,
        amountPaise: payment.amountPaise,
        paymentMethod: payment.paymentMethod,
        decision: targetStatus,
        reason: cleanedText || null,
        balancesAfter: nextBalances,
        idempotencyKey: idempotencyKey || null,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const [popPayment, popDelivery] = await Promise.all([
      loadPopulatedPaymentById(updatedPayment._id, session),
      loadPopulatedDelivery(delivery._id, session),
    ]);

    return {
      payment: serializePaymentRecord(popPayment),
      delivery: serializeDelivery(popDelivery),
      financialSummary: {
        currency: "INR",
        ...nextBalances,
        pricingConfigured: billing.pricingConfigured,
        lineBreakdowns: billing.lineBreakdowns,
      },
      idempotentReplay: false,
    };
  });
};

export const approvePaymentRecord = ({
  paymentId,
  notes = "",
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) =>
  applyPaymentVerificationDecision({
    paymentId,
    targetStatus: PAYMENT_VERIFICATION_STATUSES.VERIFIED,
    reasonOrNotes: notes,
    idempotencyKey,
    actingUser,
    ipAddress,
    beforeCommitHook,
  });

export const rejectPaymentRecord = ({
  paymentId,
  reason,
  idempotencyKey = null,
  actingUser,
  ipAddress = null,
  beforeCommitHook = null,
}) =>
  applyPaymentVerificationDecision({
    paymentId,
    targetStatus: PAYMENT_VERIFICATION_STATUSES.REJECTED,
    reasonOrNotes: reason,
    idempotencyKey,
    actingUser,
    ipAddress,
    beforeCommitHook,
  });
