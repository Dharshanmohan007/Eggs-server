import mongoose from "mongoose";
import { SKU_REGEX } from "../constants/catalog.js";
import { INVENTORY_UNIT_LIST, INVENTORY_UNITS } from "../constants/inventory.js";
import { convertToBaseEggs } from "../utils/inventoryConversions.js";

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
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ProductCategory",
      default: null,
    },
    sku: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: [40, "SKU cannot exceed 40 characters"],
      default: null,
      validate: {
        validator: (value) => value === null || SKU_REGEX.test(value),
        message:
          "SKU must be 2–40 characters of uppercase letters, digits, hyphens, or underscores",
      },
    },
    catalogDescription: {
      type: String,
      trim: true,
      maxlength: [500, "Catalog description cannot exceed 500 characters"],
      default: "",
    },
    catalogVisible: {
      type: Boolean,
      default: true,
    },
    allowedOrderUnits: {
      type: [String],
      enum: INVENTORY_UNIT_LIST,
      default: () => [...INVENTORY_UNIT_LIST],
      validate: {
        validator: (units) =>
          Array.isArray(units) &&
          units.length >= 1 &&
          new Set(units).size === units.length,
        message:
          "Allowed order units must contain at least one unique supported unit",
      },
    },
    minOrderQuantity: {
      type: Number,
      default: 1,
      validate: positiveIntegerValidator,
    },
    minOrderUnit: {
      type: String,
      enum: INVENTORY_UNIT_LIST,
      default: INVENTORY_UNITS.INDIVIDUAL_EGGS,
    },
    maxOrderBaseEggs: {
      type: Number,
      default: null,
      validate: {
        validator: (value) =>
          value === null || (Number.isInteger(value) && value >= 1),
        message: "Max order base eggs must be null or a positive integer",
      },
    },
    displayOrder: {
      type: Number,
      default: 0,
      validate: nonNegativeIntegerValidator,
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
inventoryItemSchema.index({ isActive: 1, catalogVisible: 1, displayOrder: 1 });
inventoryItemSchema.index({ category: 1, isActive: 1, catalogVisible: 1 });
inventoryItemSchema.index(
  { sku: 1 },
  {
    unique: true,
    partialFilterExpression: { sku: { $type: "string" } },
  }
);

inventoryItemSchema.pre("validate", function () {
  if (this.itemName) {
    this.normalizedName = this.itemName.trim().toLowerCase();
  }
  if (this.sku === "") {
    this.sku = null;
  }
  if (
    Array.isArray(this.allowedOrderUnits) &&
    this.allowedOrderUnits.length > 0 &&
    !this.allowedOrderUnits.includes(this.minOrderUnit)
  ) {
    throw new Error(
      "Minimum order unit must be included in allowedOrderUnits"
    );
  }
  if (
    this.packagingConfig &&
    Number.isInteger(this.packagingConfig.eggsPerTray) &&
    this.packagingConfig.eggsPerTray >= 1 &&
    Number.isInteger(this.packagingConfig.traysPerBox) &&
    this.packagingConfig.traysPerBox >= 1 &&
    Number.isInteger(this.packagingConfig.traysPerRack) &&
    this.packagingConfig.traysPerRack >= 1 &&
    Number.isInteger(this.minOrderQuantity) &&
    this.minOrderQuantity >= 1 &&
    INVENTORY_UNIT_LIST.includes(this.minOrderUnit)
  ) {
    const { baseEggs: minOrderBaseEggs } = convertToBaseEggs(
      this.minOrderQuantity,
      this.minOrderUnit,
      this.packagingConfig
    );
    if (
      this.maxOrderBaseEggs !== null &&
      this.maxOrderBaseEggs !== undefined &&
      this.maxOrderBaseEggs < minOrderBaseEggs
    ) {
      throw new Error(
        "Maximum order base eggs cannot be less than minimum order base eggs"
      );
    }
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
