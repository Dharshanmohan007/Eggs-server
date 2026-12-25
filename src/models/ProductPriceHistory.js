import mongoose from "mongoose";

const nullablePriceValidator = {
  validator: (value) =>
    value === null || (Number.isInteger(value) && value >= 1),
  message: "Price per egg (paise) must be null or a positive integer",
};

const productPriceHistorySchema = new mongoose.Schema(
  {
    inventoryItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: [true, "Inventory item reference is required"],
      immutable: true,
    },
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      default: null,
      immutable: true,
    },
    previousPricePerEggPaise: {
      type: Number,
      default: null,
      immutable: true,
      validate: nullablePriceValidator,
    },
    newPricePerEggPaise: {
      type: Number,
      default: null,
      immutable: true,
      validate: nullablePriceValidator,
    },
    effectiveFrom: {
      type: Date,
      required: [true, "Effective start date is required"],
      immutable: true,
    },
    effectiveTo: {
      type: Date,
      default: null,
    },
    changeReason: {
      type: String,
      required: [true, "Price change reason is required"],
      trim: true,
      minlength: [3, "Price change reason must be at least 3 characters"],
      maxlength: [500, "Price change reason cannot exceed 500 characters"],
      immutable: true,
    },
    changedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "ChangedBy user reference is required"],
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

productPriceHistorySchema.index({
  inventoryItem: 1,
  shop: 1,
  effectiveFrom: -1,
});
productPriceHistorySchema.index({
  inventoryItem: 1,
  shop: 1,
  effectiveTo: 1,
});
productPriceHistorySchema.index({ changedBy: 1, createdAt: -1 });

productPriceHistorySchema.pre("validate", function validatePriceWindow() {
  if (
    this.previousPricePerEggPaise === null &&
    this.newPricePerEggPaise === null
  ) {
    throw new Error(
      "Price history entry must record at least one non-null price"
    );
  }
  if (this.previousPricePerEggPaise === this.newPricePerEggPaise) {
    throw new Error(
      "Price history entry requires a change between previous and new price"
    );
  }
  if (
    this.effectiveTo !== null &&
    this.effectiveTo !== undefined &&
    this.effectiveFrom &&
    this.effectiveTo.getTime() < this.effectiveFrom.getTime()
  ) {
    throw new Error("Price history effectiveTo cannot precede effectiveFrom");
  }
});

const assertWindowClosureOnly = function () {
  const filter = this.getFilter ? this.getFilter() : {};
  const update = this.getUpdate ? this.getUpdate() : {};
  const updateKeys = Object.keys(update || {});

  const isOnlySet =
    updateKeys.length === 1 && updateKeys[0] === "$set";
  const setFields = isOnlySet ? Object.keys(update.$set || {}) : [];
  const isOnlyEffectiveTo =
    setFields.length === 1 &&
    setFields[0] === "effectiveTo" &&
    update.$set.effectiveTo instanceof Date;
  const requiresOpenWindow =
    Object.prototype.hasOwnProperty.call(filter || {}, "effectiveTo") &&
    filter.effectiveTo === null;

  if (!isOnlyEffectiveTo || !requiresOpenWindow) {
    throw new Error(
      "ProductPriceHistory records are append-only and cannot be modified"
    );
  }
};

productPriceHistorySchema.pre("save", function blockExistingDocSave() {
  if (!this.isNew) {
    throw new Error(
      "ProductPriceHistory records are append-only and cannot be modified"
    );
  }
});

for (const hook of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
]) {
  productPriceHistorySchema.pre(hook, assertWindowClosureOnly);
}

for (const hook of [
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
  "findByIdAndDelete",
]) {
  productPriceHistorySchema.pre(hook, function blockDelete() {
    throw new Error(
      "ProductPriceHistory records are append-only and cannot be deleted"
    );
  });
}

const ProductPriceHistory =
  mongoose.models.ProductPriceHistory ||
  mongoose.model("ProductPriceHistory", productPriceHistorySchema);

export default ProductPriceHistory;
