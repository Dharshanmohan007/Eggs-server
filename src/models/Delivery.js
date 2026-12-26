import mongoose from "mongoose";
import {
  ASSIGNMENT_HISTORY_OUTCOME_LIST,
  ASSIGNMENT_STATUSES,
  ASSIGNMENT_STATUS_LIST,
  DELIVERY_PAYMENT_STATUSES,
  DELIVERY_PAYMENT_STATUS_LIST,
  DELIVERY_STATUSES,
  DELIVERY_STATUS_LIST,
  PRICE_SOURCES,
  PRICE_SOURCE_LIST,
  RECONCILIATION_STATUSES,
  RECONCILIATION_STATUS_LIST,
  RESERVATION_STATUSES,
  RESERVATION_STATUS_LIST,
  RETURN_STATUSES,
  RETURN_STATUS_LIST,
} from "../constants/delivery.js";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";

const packagingSnapshotSchema = new mongoose.Schema(
  {
    eggsPerTray: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Packaging snapshot eggsPerTray must be a positive integer",
      },
    },
    traysPerBox: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Packaging snapshot traysPerBox must be a positive integer",
      },
    },
    traysPerRack: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Packaging snapshot traysPerRack must be a positive integer",
      },
    },
  },
  { _id: false }
);

const deliveryItemSchema = new mongoose.Schema(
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
    requestedQuantity: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Requested quantity must be a positive integer",
      },
    },
    requestedUnit: {
      type: String,
      enum: INVENTORY_UNIT_LIST,
      required: true,
    },
    conversionFactorUsed: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Conversion factor must be a positive integer",
      },
    },
    packagingSnapshot: {
      type: packagingSnapshotSchema,
      required: true,
    },
    neededEggs: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Needed eggs must be a positive integer",
      },
    },
    dispatchedEggs: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Dispatched eggs must be a non-negative integer",
      },
    },
    pricePerEggPaise: {
      type: Number,
      default: null,
      validate: {
        validator: (val) =>
          val === null || (Number.isInteger(val) && val >= 1),
        message: "Item price snapshot must be null or a positive integer in paise",
      },
    },
    priceSource: {
      type: String,
      enum: PRICE_SOURCE_LIST,
      required: true,
      default: PRICE_SOURCES.UNPRICED,
    },
    priceOverrideReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    priceOverriddenBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    priceOverriddenAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const shopSnapshotSchema = new mongoose.Schema(
  {
    shopName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 150,
    },
    ownerName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      maxlength: 25,
    },
    address: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
    },
    area: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    city: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    state: {
      type: String,
      trim: true,
      maxlength: 120,
      default: "",
    },
    pincode: {
      type: String,
      trim: true,
      maxlength: 20,
      default: "",
    },
    latitude: {
      type: Number,
      default: null,
    },
    longitude: {
      type: Number,
      default: null,
    },
  },
  { _id: false }
);

const assignmentHistoryEntrySchema = new mongoose.Schema(
  {
    cycle: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Assignment cycle must be a positive integer",
      },
    },
    deliveryPersonnel: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    assignedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    assignedAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    outcome: {
      type: String,
      enum: ASSIGNMENT_HISTORY_OUTCOME_LIST,
      required: true,
    },
    respondedAt: {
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
  { _id: false }
);

const deliverySchema = new mongoose.Schema(
  {
    deliveryReference: {
      type: String,
      required: [true, "Delivery reference is required"],
      trim: true,
      uppercase: true,
      maxlength: 40,
    },
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      required: [true, "Shop is required"],
    },
    shopSnapshot: {
      type: shopSnapshotSchema,
      required: true,
    },
    assignedDeliveryPersonnel: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    lastUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    items: {
      type: [deliveryItemSchema],
      required: true,
      validate: {
        validator(items) {
          if (!Array.isArray(items) || items.length === 0) return false;
          const uniqueIds = new Set(
            items.map((item) => item.inventoryItem?.toString?.())
          );
          return uniqueIds.size === items.length;
        },
        message:
          "Delivery must include at least one unique inventory product line",
      },
    },
    totalRequestedBaseEggs: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Total requested base eggs must be a positive integer",
      },
    },
    deliveryStatus: {
      type: String,
      enum: DELIVERY_STATUS_LIST,
      required: true,
      default: DELIVERY_STATUSES.ASSIGNED,
    },
    assignmentStatus: {
      type: String,
      enum: ASSIGNMENT_STATUS_LIST,
      required: true,
      default: ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE,
    },
    reservationStatus: {
      type: String,
      enum: RESERVATION_STATUS_LIST,
      required: true,
      default: RESERVATION_STATUSES.RESERVED,
    },
    assignmentCycle: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
      validate: {
        validator: Number.isInteger,
        message: "Assignment cycle must be a positive integer",
      },
    },
    assignedAt: {
      type: Date,
      default: null,
    },
    assignmentExpiresAt: {
      type: Date,
      default: null,
    },
    expiredAt: {
      type: Date,
      default: null,
    },
    expiredNotifiedAt: {
      type: Date,
      default: null,
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    dispatchedAt: {
      type: Date,
      default: null,
    },
    dispatchedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    dispatchNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    dispatchIdempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    startIdempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    reachedShopAt: {
      type: Date,
      default: null,
    },
    reachedShopIdempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    reconciliationStatus: {
      type: String,
      enum: RECONCILIATION_STATUS_LIST,
      required: true,
      default: RECONCILIATION_STATUSES.NOT_SUBMITTED,
    },
    reconciliation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DeliveryReconciliation",
      default: null,
    },
    reconciliationSubmittedAt: {
      type: Date,
      default: null,
    },
    reconciledAt: {
      type: Date,
      default: null,
    },
    reconciledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    paymentStatus: {
      type: String,
      enum: DELIVERY_PAYMENT_STATUS_LIST,
      required: true,
      default: DELIVERY_PAYMENT_STATUSES.UNPAID,
    },
    totalAmountDuePaise: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Total amount due (paise) must be null or a non-negative integer",
      },
    },
    verifiedPaidPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Verified paid amount must be a non-negative integer",
      },
    },
    pendingVerificationPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Pending verification amount must be a non-negative integer",
      },
    },
    rejectedPaymentPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Rejected payment amount must be a non-negative integer",
      },
    },
    outstandingPaise: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Outstanding balance must be null or a non-negative integer",
      },
    },
    returnStatus: {
      type: String,
      enum: RETURN_STATUS_LIST,
      required: true,
      default: RETURN_STATUSES.NOT_APPLICABLE,
    },
    warehouseReturn: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "WarehouseReturn",
      default: null,
    },
    returnSubmittedAt: {
      type: Date,
      default: null,
    },
    returnConfirmedAt: {
      type: Date,
      default: null,
    },
    returnConfirmedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reconciledDamageWriteOffRecordedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    closedAt: {
      type: Date,
      default: null,
    },
    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    closureNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    closureIdempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    creditClosure: {
      type: new mongoose.Schema(
        {
          authorized: { type: Boolean, required: true, default: false },
          reason: { type: String, trim: true, maxlength: 500, default: "" },
          authorizedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          authorizedAt: { type: Date, default: null },
          outstandingBalanceAtClosurePaise: {
            type: Number,
            default: null,
            validate: {
              validator: (v) =>
                v === null || (Number.isSafeInteger(v) && v >= 0),
              message:
                "Credit closure outstanding balance must be null or a non-negative integer",
            },
          },
        },
        { _id: false }
      ),
      default: null,
    },
    legacyUnpricedClosure: {
      type: new mongoose.Schema(
        {
          authorized: { type: Boolean, required: true, default: false },
          reason: { type: String, trim: true, maxlength: 500, default: "" },
          authorizedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          authorizedAt: { type: Date, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    cancelledBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    cancellationReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    deliveryInstructions: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    adminNotes: {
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
    sourceOrder: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
    },
    sourceOrderReference: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 40,
      default: null,
    },
    requestFingerprint: {
      type: String,
      trim: true,
      maxlength: 128,
      default: null,
    },
    assignmentHistory: {
      type: [assignmentHistoryEntrySchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

deliverySchema.pre("save", async function validateTotals() {
  const computedSum = (this.items || []).reduce(
    (sum, item) => sum + item.neededEggs,
    0
  );
  if (this.totalRequestedBaseEggs !== computedSum) {
    throw new Error(
      "Delivery totalRequestedBaseEggs must equal the sum of item neededEggs"
    );
  }
});

deliverySchema.index({ deliveryReference: 1 }, { unique: true });
deliverySchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);
deliverySchema.index({ shop: 1, createdAt: -1 });
deliverySchema.index({
  assignedDeliveryPersonnel: 1,
  assignmentStatus: 1,
  createdAt: -1,
});
deliverySchema.index({
  deliveryStatus: 1,
  assignmentStatus: 1,
  createdAt: -1,
});
deliverySchema.index({ assignmentStatus: 1, assignmentExpiresAt: 1 });
deliverySchema.index({ returnStatus: 1, updatedAt: -1 });
deliverySchema.index({
  assignedDeliveryPersonnel: 1,
  deliveryStatus: 1,
  completedAt: -1,
});
deliverySchema.index({ deliveryStatus: 1, completedAt: -1 });
deliverySchema.index({ returnStatus: 1, returnConfirmedAt: -1 });
deliverySchema.index({ dispatchedAt: -1 });
deliverySchema.index({ reconciledAt: -1 });
deliverySchema.index({ paymentStatus: 1, reconciledAt: -1 });
deliverySchema.index({ "creditClosure.authorized": 1, completedAt: -1 });
deliverySchema.index({ createdAt: -1 });
deliverySchema.index(
  { sourceOrder: 1 },
  {
    name: "delivery_source_order_unique",
    unique: true,
    partialFilterExpression: { sourceOrder: { $type: "objectId" } },
  }
);

const Delivery =
  mongoose.models.Delivery || mongoose.model("Delivery", deliverySchema);

export default Delivery;
