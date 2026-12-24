import mongoose from "mongoose";
import {
  RECONCILIATION_REVIEW_DECISIONS,
  RECONCILIATION_REVIEW_DECISION_LIST,
  RECONCILIATION_STATUSES,
  RECONCILIATION_STATUS_LIST,
} from "../constants/delivery.js";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";

const nonNegativeIntValidator = {
  validator: (v) => Number.isInteger(v) && v >= 0,
  message: "Quantity must be a non-negative integer",
};

const positiveIntValidator = {
  validator: (v) => Number.isInteger(v) && v >= 1,
  message: "Quantity must be a positive integer",
};

const reconciliationItemSchema = new mongoose.Schema(
  {
    inventoryItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: true,
    },
    itemNameSnapshot: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    eggTypeSnapshot: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    gradeSnapshot: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "",
    },
    requestedQuantitySnapshot: {
      type: Number,
      required: true,
      validate: positiveIntValidator,
    },
    requestedUnitSnapshot: {
      type: String,
      enum: INVENTORY_UNIT_LIST,
      required: true,
    },
    dispatchedEggs: {
      type: Number,
      required: true,
      validate: positiveIntValidator,
    },
    deliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    undeliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    damagedEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    pendingWarehouseReturnEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    pendingDamageWriteOffEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    undeliveredReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    damagedReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
  },
  { _id: false }
);

const totalsSnapshotSchema = new mongoose.Schema(
  {
    dispatchedEggs: {
      type: Number,
      required: true,
      validate: positiveIntValidator,
    },
    deliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    undeliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    damagedEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    pendingWarehouseReturnEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    pendingDamageWriteOffEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
  },
  { _id: false }
);

const reconciliationSubmissionRecordSchema = new mongoose.Schema(
  {
    submissionNumber: {
      type: Number,
      required: true,
      validate: positiveIntValidator,
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    submittedAt: {
      type: Date,
      required: true,
    },
    driverNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    items: {
      type: [reconciliationItemSchema],
      required: true,
    },
    totals: {
      type: totalsSnapshotSchema,
      required: true,
    },
    reviewDecision: {
      status: {
        type: String,
        enum: RECONCILIATION_REVIEW_DECISION_LIST,
        required: true,
        default: RECONCILIATION_REVIEW_DECISIONS.PENDING,
      },
      reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      reviewedAt: {
        type: Date,
        default: null,
      },
      reason: {
        type: String,
        trim: true,
        maxlength: 500,
        default: null,
      },
    },
  },
  { _id: false }
);

const reconciliationReviewHistoryEntrySchema = new mongoose.Schema(
  {
    submissionNumber: {
      type: Number,
      required: true,
      validate: positiveIntValidator,
    },
    decision: {
      type: String,
      enum: [
        RECONCILIATION_REVIEW_DECISIONS.APPROVED,
        RECONCILIATION_REVIEW_DECISIONS.RETURNED_FOR_CORRECTION,
        RECONCILIATION_REVIEW_DECISIONS.REJECTED,
      ],
      required: true,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    reviewedAt: {
      type: Date,
      required: true,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
  },
  { _id: false }
);

const shopSnapshotCopySchema = new mongoose.Schema(
  {
    shopName: { type: String, required: true, trim: true, maxlength: 150 },
    ownerName: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, trim: true, maxlength: 25 },
    address: { type: String, required: true, trim: true, maxlength: 300 },
    area: { type: String, trim: true, maxlength: 120, default: "" },
    city: { type: String, trim: true, maxlength: 120, default: "" },
  },
  { _id: false }
);

const deliveryReconciliationSchema = new mongoose.Schema(
  {
    delivery: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Delivery",
      required: true,
    },
    deliveryReference: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 40,
    },
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      required: true,
    },
    shopSnapshot: {
      type: shopSnapshotCopySchema,
      required: true,
    },
    assignedDeliveryPersonnel: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    status: {
      type: String,
      enum: RECONCILIATION_STATUS_LIST,
      required: true,
      default: RECONCILIATION_STATUSES.SUBMITTED,
    },
    submissionCount: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
      validate: positiveIntValidator,
    },
    originalSubmittedAt: {
      type: Date,
      required: true,
    },
    submittedAt: {
      type: Date,
      required: true,
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    driverNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    items: {
      type: [reconciliationItemSchema],
      required: true,
      validate: {
        validator(items) {
          if (!Array.isArray(items) || items.length === 0) return false;
          const unique = new Set(
            items.map((item) => item.inventoryItem?.toString?.())
          );
          return unique.size === items.length;
        },
        message: "Reconciliation must contain unique delivery item entries",
      },
    },
    totals: {
      type: totalsSnapshotSchema,
      required: true,
    },
    submissions: {
      type: [reconciliationSubmissionRecordSchema],
      required: true,
      default: [],
    },
    reviewHistory: {
      type: [reconciliationReviewHistoryEntrySchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

const assertItemsBalance = (items, totals) => {
  let sumDispatched = 0;
  let sumDelivered = 0;
  let sumUndelivered = 0;
  let sumDamaged = 0;

  for (const item of items) {
    if (
      item.deliveredEggs + item.undeliveredEggs + item.damagedEggs !==
      item.dispatchedEggs
    ) {
      throw new Error(
        `Reconciliation equation violated for item "${item.itemNameSnapshot}": delivered + undelivered + damaged must equal dispatched`
      );
    }
    if (
      item.pendingWarehouseReturnEggs !== item.undeliveredEggs ||
      item.pendingDamageWriteOffEggs !== item.damagedEggs
    ) {
      throw new Error(
        `Pending warehouse return and damage classification mismatch for "${item.itemNameSnapshot}"`
      );
    }
    sumDispatched += item.dispatchedEggs;
    sumDelivered += item.deliveredEggs;
    sumUndelivered += item.undeliveredEggs;
    sumDamaged += item.damagedEggs;
  }

  if (
    totals.dispatchedEggs !== sumDispatched ||
    totals.deliveredEggs !== sumDelivered ||
    totals.undeliveredEggs !== sumUndelivered ||
    totals.damagedEggs !== sumDamaged ||
    totals.pendingWarehouseReturnEggs !== sumUndelivered ||
    totals.pendingDamageWriteOffEggs !== sumDamaged
  ) {
    throw new Error("Reconciliation totals do not match item sums");
  }
};

deliveryReconciliationSchema.pre("save", async function validateReconciliation() {
  assertItemsBalance(this.items || [], this.totals || {});
  for (const sub of this.submissions || []) {
    assertItemsBalance(sub.items || [], sub.totals || {});
  }
});

deliveryReconciliationSchema.index({ delivery: 1 }, { unique: true });
deliveryReconciliationSchema.index({ deliveryReference: 1 });
deliveryReconciliationSchema.index({ status: 1, updatedAt: -1 });
deliveryReconciliationSchema.index({ status: 1, reviewedAt: -1 });
deliveryReconciliationSchema.index({
  assignedDeliveryPersonnel: 1,
  status: 1,
  updatedAt: -1,
});
deliveryReconciliationSchema.index({ shop: 1, createdAt: -1 });

const DeliveryReconciliation =
  mongoose.models.DeliveryReconciliation ||
  mongoose.model("DeliveryReconciliation", deliveryReconciliationSchema);

export default DeliveryReconciliation;
