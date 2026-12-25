import mongoose from "mongoose";
import {
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNIT_LIST,
  REASON_CATEGORIES,
  WRITE_OFF_MOVEMENT_TYPES,
} from "../constants/inventory.js";

const packagingSnapshotSchema = new mongoose.Schema(
  {
    eggsPerTray: { type: Number, required: true },
    traysPerBox: { type: Number, required: true },
    traysPerRack: { type: Number, required: true },
  },
  { _id: false }
);

const inventoryMovementSchema = new mongoose.Schema(
  {
    inventoryItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: true,
      index: true,
    },
    movementType: {
      type: String,
      enum: Object.values(INVENTORY_MOVEMENT_TYPES),
      required: true,
    },
    adjustmentDirection: {
      type: String,
      enum: Object.values(ADJUSTMENT_DIRECTIONS),
      required: true,
    },
    enteredQuantity: {
      type: Number,
      required: true,
      validate: {
        validator: (val) => Number.isInteger(val) && val >= 1,
        message: "Entered quantity must be a positive integer",
      },
    },
    enteredUnit: {
      type: String,
      enum: INVENTORY_UNIT_LIST,
      required: true,
    },
    conversionFactorUsed: {
      type: Number,
      required: true,
      validate: {
        validator: (val) => Number.isInteger(val) && val >= 1,
        message: "Conversion factor must be a positive integer",
      },
    },
    packagingSnapshot: {
      type: packagingSnapshotSchema,
      required: true,
    },
    baseQuantityDelta: {
      type: Number,
      required: true,
      validate: {
        validator: (val) => Number.isInteger(val),
        message: "Base quantity delta must be an integer",
      },
    },
    affectedBaseEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (val) =>
          val === null || (Number.isInteger(val) && val >= 1),
        message: "Affected base eggs must be null or a positive integer",
      },
    },
    previousBaseQuantity: {
      type: Number,
      required: true,
      min: 0,
    },
    newBaseQuantity: {
      type: Number,
      required: true,
      min: 0,
    },
    reasonCategory: {
      type: String,
      enum: Object.values(REASON_CATEGORIES),
      default: REASON_CATEGORIES.OTHER,
    },
    reason: {
      type: String,
      required: [true, "Reason is required for inventory movements"],
      trim: true,
      minlength: [3, "Reason must be at least 3 characters"],
      maxlength: [500, "Reason cannot exceed 500 characters"],
    },
    referenceType: {
      type: String,
      trim: true,
      default: "MANUAL_OPERATION",
    },
    referenceId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    deliveryReference: {
      type: String,
      trim: true,
      maxlength: 40,
      default: null,
    },
    orderReference: {
      type: String,
      trim: true,
      maxlength: 40,
      default: null,
    },
    itemSnapshot: {
      type: new mongoose.Schema(
        {
          itemName: { type: String, trim: true },
          eggType: { type: String, trim: true },
          grade: { type: String, trim: true, default: "" },
        },
        { _id: false }
      ),
      default: null,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    operationKey: {
      type: String,
      trim: true,
      maxlength: 180,
      default: null,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

inventoryMovementSchema.pre("validate", async function validateLedgerBalanceRule() {
  const isWriteOff = WRITE_OFF_MOVEMENT_TYPES.includes(this.movementType);

  if (isWriteOff) {
    if (this.adjustmentDirection !== ADJUSTMENT_DIRECTIONS.NONE) {
      throw new Error(
        "Write-off ledger movements must use adjustmentDirection NONE"
      );
    }
    if (this.baseQuantityDelta !== 0) {
      throw new Error(
        "Zero-balance write-off movements must record baseQuantityDelta === 0"
      );
    }
    if (this.previousBaseQuantity !== this.newBaseQuantity) {
      throw new Error(
        "Write-off movements must not modify sellable or total inventory balances"
      );
    }
    if (!Number.isInteger(this.affectedBaseEggs) || this.affectedBaseEggs < 1) {
      throw new Error(
        "Write-off movements must record positive affectedBaseEggs"
      );
    }
    return;
  }

  if (
    ![ADJUSTMENT_DIRECTIONS.INCREASE, ADJUSTMENT_DIRECTIONS.DECREASE].includes(
      this.adjustmentDirection
    )
  ) {
    throw new Error(
      "Stock-changing movements must use adjustmentDirection INCREASE or DECREASE"
    );
  }

  if (!Number.isInteger(this.baseQuantityDelta) || this.baseQuantityDelta === 0) {
    throw new Error("Base quantity delta must be a non-zero integer");
  }
});

inventoryMovementSchema.index({ createdAt: -1 });
inventoryMovementSchema.index({ inventoryItem: 1, createdAt: -1 });
inventoryMovementSchema.index({ movementType: 1, createdAt: -1 });
inventoryMovementSchema.index({ performedBy: 1, createdAt: -1 });
inventoryMovementSchema.index({ referenceType: 1, referenceId: 1, movementType: 1 });
inventoryMovementSchema.index(
  { inventoryItem: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);
inventoryMovementSchema.index(
  { operationKey: 1 },
  {
    unique: true,
    partialFilterExpression: { operationKey: { $type: "string" } },
  }
);

const InventoryMovement = mongoose.model(
  "InventoryMovement",
  inventoryMovementSchema
);

export default InventoryMovement;
