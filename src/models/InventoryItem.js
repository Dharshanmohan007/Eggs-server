import mongoose from "mongoose";
import { INVENTORY_UNIT_LIST, INVENTORY_UNITS } from "../constants/inventory.js";

const positiveIntegerValidator = {
  validator: (value) => Number.isInteger(value) && value >= 1,
  message: "Value must be a positive integer",
};

const nonNegativeIntegerValidator = {
  validator: (value) => Number.isInteger(value) && value >= 0,
  message: "Value must be a non-negative integer",
};

const packagingConfigSchema = new mongoose.Schema(
  {
    eggsPerTray: {
      type: Number,
      required: [true, "Eggs per tray is required"],
      validate: positiveIntegerValidator,
    },
    traysPerBox: {
      type: Number,
      required: [true, "Trays per box is required"],
      validate: positiveIntegerValidator,
    },
    traysPerRack: {
      type: Number,
      required: [true, "Trays per rack is required"],
      validate: positiveIntegerValidator,
    },
  },
  { _id: false }
);

const minimumStockConfigSchema = new mongoose.Schema(
  {
    inputQuantity: {
      type: Number,
      required: true,
      validate: nonNegativeIntegerValidator,
    },
    inputUnit: {
      type: String,
      enum: INVENTORY_UNIT_LIST,
      required: true,
    },
  },
  { _id: false }
);

const inventoryItemSchema = new mongoose.Schema(
  {
    itemName: {
      type: String,
      required: [true, "Product name is required"],
      trim: true,
      minlength: [2, "Product name must be at least 2 characters"],
      maxlength: [120, "Product name cannot exceed 120 characters"],
    },
    normalizedName: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    eggType: {
      type: String,
      required: [true, "Egg type is required"],
      trim: true,
      minlength: [2, "Egg type must be at least 2 characters"],
      maxlength: [60, "Egg type cannot exceed 60 characters"],
    },
    grade: {
      type: String,
      trim: true,
      maxlength: [60, "Grade cannot exceed 60 characters"],
      default: null,
    },
    baseUnit: {
      type: String,
      enum: [INVENTORY_UNITS.INDIVIDUAL_EGGS],
      default: INVENTORY_UNITS.INDIVIDUAL_EGGS,
      immutable: true,
    },
    packagingConfig: {
      type: packagingConfigSchema,
      required: [true, "Packaging conversion configuration is required"],
    },
    totalBaseEggs: {
      type: Number,
      required: true,
      default: 0,
      validate: nonNegativeIntegerValidator,
    },
    reservedBaseEggs: {
      type: Number,
      required: true,
      default: 0,
      validate: nonNegativeIntegerValidator,
    },
    availableBaseEggs: {
      type: Number,
      required: true,
      default: 0,
      validate: nonNegativeIntegerValidator,
    },
    minimumStockBaseEggs: {
      type: Number,
      required: true,
      default: 0,
      validate: nonNegativeIntegerValidator,
    },
    minimumStockConfig: {
      type: minimumStockConfigSchema,
      required: true,
    },
    pricePerEggPaise: {
      type: Number,
      default: null,
      validate: {
        validator: (value) =>
          value === null || (Number.isInteger(value) && value >= 1),
        message: "Price per egg (paise) must be null or a positive integer",
      },
    },
    priceUpdatedAt: {
      type: Date,
      default: null,
    },
    priceUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    notes: {
      type: String,
      trim: true,
      maxlength: [500, "Notes cannot exceed 500 characters"],
      default: null,
    },
    lastMovementAt: {
      type: Date,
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
  },
  {
    timestamps: true,
  }
);

inventoryItemSchema.index({ normalizedName: 1 }, { unique: true });
inventoryItemSchema.index({ isActive: 1, availableBaseEggs: 1 });
inventoryItemSchema.index({ eggType: 1, grade: 1 });

inventoryItemSchema.pre("validate", function () {
  if (this.itemName) {
    this.normalizedName = this.itemName.trim().toLowerCase();
  }
});

inventoryItemSchema.pre("save", function () {
  if (this.availableBaseEggs + this.reservedBaseEggs !== this.totalBaseEggs) {
    throw new Error(
      "Inventory invariant violated: availableBaseEggs + reservedBaseEggs must equal totalBaseEggs"
    );
  }
});

const InventoryItem = mongoose.model("InventoryItem", inventoryItemSchema);

export default InventoryItem;
