import mongoose from "mongoose";
import {
  RETURN_INSPECTION_DECISIONS,
  RETURN_INSPECTION_DECISION_LIST,
  RETURN_STATUSES,
  RETURN_STATUS_LIST,
  WAREHOUSE_SURPLUS_CLASSIFICATION_LIST,
  WAREHOUSE_VARIANCE_TYPES,
  WAREHOUSE_VARIANCE_TYPE_LIST,
} from "../constants/delivery.js";

const nonNegativeIntValidator = {
  validator: (v) => Number.isInteger(v) && v >= 0,
  message: "Quantity must be a non-negative integer",
};

const positiveIntValidator = {
  validator: (v) => Number.isInteger(v) && v >= 1,
  message: "Quantity must be a positive integer",
};

const returnItemSchema = new mongoose.Schema(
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
    approvedUndeliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    approvedReconciledDamagedEggs: {
      type: Number,
      required: true,
      default: 0,
      validate: nonNegativeIntValidator,
    },
    driverReturnedEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverShortageEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverDiscrepancyReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    warehouseReceivedEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Warehouse received eggs must be null or a non-negative integer",
      },
    },
    acceptedSoundEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Accepted sound eggs must be null or a non-negative integer",
      },
    },
    rejectedDamagedEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Rejected damaged eggs must be null or a non-negative integer",
      },
    },
    warehouseVarianceEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || Number.isInteger(v),
        message: "Warehouse variance eggs must be null or an integer",
      },
    },
    varianceType: {
      type: String,
      enum: [
        null,
        WAREHOUSE_VARIANCE_TYPES.NONE,
        WAREHOUSE_VARIANCE_TYPES.SHORTAGE,
        WAREHOUSE_VARIANCE_TYPES.SURPLUS,
      ],
      default: null,
    },
    warehouseShortageEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message:
          "Warehouse shortage eggs must be null or a non-negative integer",
      },
    },
    warehouseSurplusEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message:
          "Warehouse surplus eggs must be null or a non-negative integer",
      },
    },
    surplusAuthorized: {
      type: Boolean,
      required: true,
      default: false,
    },
    surplusClassification: {
      type: String,
      enum: [null, ...WAREHOUSE_SURPLUS_CLASSIFICATION_LIST],
      default: null,
    },
    surplusReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    surplusAuthorizedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    surplusAuthorizedAt: {
      type: Date,
      default: null,
    },
    finalMissingEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Final missing eggs must be null or a non-negative integer",
      },
    },
    discrepancyReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    damageInspectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
  },
  { _id: false }
);

const driverSubmissionSnapshotSchema = new mongoose.Schema(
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
    approvedUndeliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverReturnedEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverShortageEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverDiscrepancyReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
  },
  { _id: false }
);

const returnTotalsSchema = new mongoose.Schema(
  {
    approvedUndeliveredEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverReturnedEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    driverShortageEggs: {
      type: Number,
      required: true,
      validate: nonNegativeIntValidator,
    },
    warehouseReceivedEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Total warehouse received must be null or a non-negative integer",
      },
    },
    acceptedSoundEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Total accepted sound must be null or a non-negative integer",
      },
    },
    rejectedDamagedEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Total rejected damaged must be null or a non-negative integer",
      },
    },
    warehouseVarianceEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || Number.isInteger(v),
        message: "Total warehouse variance must be null or an integer",
      },
    },
    varianceType: {
      type: String,
      enum: [null, ...WAREHOUSE_VARIANCE_TYPE_LIST],
      default: null,
    },
    warehouseShortageEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message:
          "Total warehouse shortage must be null or a non-negative integer",
      },
    },
    warehouseSurplusEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message:
          "Total warehouse surplus must be null or a non-negative integer",
      },
    },
    finalMissingEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 0),
        message: "Total final missing must be null or a non-negative integer",
      },
    },
  },
  { _id: false }
);

const returnSubmissionEntrySchema = new mongoose.Schema(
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
      type: [driverSubmissionSnapshotSchema],
      required: true,
    },
    inspectionDecision: {
      status: {
        type: String,
        enum: RETURN_INSPECTION_DECISION_LIST,
        required: true,
        default: RETURN_INSPECTION_DECISIONS.PENDING,
      },
      inspectedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      inspectedAt: {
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

const returnInspectionHistorySchema = new mongoose.Schema(
  {
    submissionNumber: {
      type: Number,
      required: true,
      validate: positiveIntValidator,
    },
    decision: {
      type: String,
      enum: [
        RETURN_INSPECTION_DECISIONS.CONFIRMED,
        RETURN_INSPECTION_DECISIONS.RETURNED_FOR_CORRECTION,
      ],
      required: true,
    },
    inspectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    inspectedAt: {
      type: Date,
      required: true,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    notes: {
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
    totals: {
      type: returnTotalsSchema,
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

const warehouseReturnSchema = new mongoose.Schema(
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
    reconciliation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DeliveryReconciliation",
      required: true,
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
      enum: RETURN_STATUS_LIST,
      required: true,
      default: RETURN_STATUSES.SUBMITTED,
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
    driverNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    inspectedAt: {
      type: Date,
      default: null,
    },
    inspectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    inspectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    inspectionNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    hasDiscrepancy: {
      type: Boolean,
      required: true,
      default: false,
    },
    hasShortage: {
      type: Boolean,
      required: true,
      default: false,
    },
    hasSurplus: {
      type: Boolean,
      required: true,
      default: false,
    },
    items: {
      type: [returnItemSchema],
      required: true,
      validate: {
        validator(items) {
          if (!Array.isArray(items) || items.length === 0) return false;
          const unique = new Set(
            items.map((item) => item.inventoryItem?.toString?.())
          );
          return unique.size === items.length;
        },
        message: "Warehouse return must contain unique delivery item entries",
      },
    },
    totals: {
      type: returnTotalsSchema,
      required: true,
    },
    inventoryMovementIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "InventoryMovement",
      default: [],
    },
    submissions: {
      type: [returnSubmissionEntrySchema],
      required: true,
      default: [],
    },
    inspectionHistory: {
      type: [returnInspectionHistorySchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

export const assertReturnAccountingInvariants = (doc) => {
  for (const item of doc.items || []) {
    if (
      item.driverReturnedEggs + item.driverShortageEggs !==
      item.approvedUndeliveredEggs
    ) {
      throw new Error(
        `Driver return declaration mismatch for "${item.itemNameSnapshot}": returned + shortage must equal approved undelivered`
      );
    }

    if (doc.status === RETURN_STATUSES.CONFIRMED) {
      if (
        !Number.isInteger(item.warehouseReceivedEggs) ||
        !Number.isInteger(item.acceptedSoundEggs) ||
        !Number.isInteger(item.rejectedDamagedEggs) ||
        !Number.isInteger(item.warehouseVarianceEggs) ||
        !Number.isInteger(item.warehouseShortageEggs) ||
        !Number.isInteger(item.warehouseSurplusEggs) ||
        !Number.isInteger(item.finalMissingEggs)
      ) {
        throw new Error(
          `Warehouse physical inspection counts are incomplete for "${item.itemNameSnapshot}"`
        );
      }

      if (item.warehouseReceivedEggs > item.approvedUndeliveredEggs) {
        throw new Error(
          `Warehouse received eggs cannot exceed approved undelivered eggs for "${item.itemNameSnapshot}"`
        );
      }

      if (
        item.acceptedSoundEggs > item.approvedUndeliveredEggs ||
        item.acceptedSoundEggs > item.warehouseReceivedEggs
      ) {
        throw new Error(
          `Accepted sound eggs exceed physical or authorized undelivered quantity for "${item.itemNameSnapshot}"`
        );
      }

      if (
        item.acceptedSoundEggs + item.rejectedDamagedEggs !==
        item.warehouseReceivedEggs
      ) {
        throw new Error(
          `Sound + damaged rejected must equal warehouse received eggs for "${item.itemNameSnapshot}"`
        );
      }

      const expectedDockShortage = Math.max(
        0,
        item.driverReturnedEggs - item.warehouseReceivedEggs
      );
      const expectedDockSurplus = Math.max(
        0,
        item.warehouseReceivedEggs - item.driverReturnedEggs
      );

      if (
        item.warehouseShortageEggs !== expectedDockShortage ||
        item.warehouseSurplusEggs !== expectedDockSurplus
      ) {
        throw new Error(
          `Warehouse shortage/surplus decomposition mismatch for "${item.itemNameSnapshot}"`
        );
      }

      if (item.warehouseShortageEggs > 0 && item.warehouseSurplusEggs > 0) {
        throw new Error(
          `Line item cannot hold both dock shortage and surplus for "${item.itemNameSnapshot}"`
        );
      }

      if (item.warehouseSurplusEggs > item.driverShortageEggs) {
        throw new Error(
          `Warehouse surplus cannot exceed driver-declared shortage for "${item.itemNameSnapshot}"`
        );
      }

      if (
        item.warehouseVarianceEggs !==
          item.driverReturnedEggs - item.warehouseReceivedEggs ||
        item.warehouseVarianceEggs !==
          item.warehouseShortageEggs - item.warehouseSurplusEggs
      ) {
        throw new Error(
          `Warehouse variance mismatch for "${item.itemNameSnapshot}"`
        );
      }

      if (item.warehouseSurplusEggs > 0) {
        if (
          item.varianceType !== WAREHOUSE_VARIANCE_TYPES.SURPLUS ||
          item.surplusAuthorized !== true ||
          !item.surplusClassification ||
          (item.surplusReason || "").trim().length < 5 ||
          !item.surplusAuthorizedBy ||
          !item.surplusAuthorizedAt
        ) {
          throw new Error(
            `Warehouse surplus must be explicitly classified, justified, and authorized for "${item.itemNameSnapshot}"`
          );
        }
      } else {
        if (item.surplusAuthorized) {
          throw new Error(
            `Surplus authorization flag cannot be set when there is no surplus for "${item.itemNameSnapshot}"`
          );
        }
        const expectedType =
          item.warehouseShortageEggs > 0
            ? WAREHOUSE_VARIANCE_TYPES.SHORTAGE
            : WAREHOUSE_VARIANCE_TYPES.NONE;
        if (item.varianceType !== expectedType) {
          throw new Error(
            `Warehouse variance type mismatch for "${item.itemNameSnapshot}"`
          );
        }
      }

      if (
        item.finalMissingEggs !==
        item.approvedUndeliveredEggs - item.warehouseReceivedEggs
      ) {
        throw new Error(
          `Final missing quantity mismatch for "${item.itemNameSnapshot}"`
        );
      }

      if (
        item.driverShortageEggs +
          item.warehouseShortageEggs -
          item.warehouseSurplusEggs !==
        item.finalMissingEggs
      ) {
        throw new Error(
          `Shortage accounting invariant violated for "${item.itemNameSnapshot}"`
        );
      }

      if (
        item.acceptedSoundEggs +
          item.rejectedDamagedEggs +
          item.finalMissingEggs !==
        item.approvedUndeliveredEggs
      ) {
        throw new Error(
          `Total physical partition (sound + damaged + missing) mismatch for "${item.itemNameSnapshot}"`
        );
      }
    }
  }

  for (const sub of doc.submissions || []) {
    for (const sItem of sub.items || []) {
      if (
        sItem.driverReturnedEggs + sItem.driverShortageEggs !==
        sItem.approvedUndeliveredEggs
      ) {
        throw new Error(
          `Historical submission declaration mismatch for "${sItem.itemNameSnapshot}"`
        );
      }
    }
  }
};

warehouseReturnSchema.pre("save", async function validateReturnDoc() {
  assertReturnAccountingInvariants(this);
});

warehouseReturnSchema.index({ delivery: 1 }, { unique: true });
warehouseReturnSchema.index({ deliveryReference: 1 });
warehouseReturnSchema.index({ status: 1, updatedAt: -1 });
warehouseReturnSchema.index({ status: 1, inspectedAt: -1 });
warehouseReturnSchema.index({ hasDiscrepancy: 1, inspectedAt: -1 });
warehouseReturnSchema.index({
  assignedDeliveryPersonnel: 1,
  status: 1,
  updatedAt: -1,
});
warehouseReturnSchema.index({ shop: 1, createdAt: -1 });

const WarehouseReturn =
  mongoose.models.WarehouseReturn ||
  mongoose.model("WarehouseReturn", warehouseReturnSchema);

export default WarehouseReturn;
