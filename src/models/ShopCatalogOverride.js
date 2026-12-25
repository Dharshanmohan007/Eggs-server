import mongoose from "mongoose";

const shopCatalogOverrideSchema = new mongoose.Schema(
  {
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      required: [true, "Shop reference is required"],
    },
    inventoryItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: [true, "Inventory item reference is required"],
    },
    isVisible: {
      type: Boolean,
      default: true,
    },
    contractPricePerEggPaise: {
      type: Number,
      default: null,
      validate: {
        validator: (value) =>
          value === null || (Number.isInteger(value) && value >= 1),
        message:
          "Contract price per egg (paise) must be null or a positive integer",
      },
    },
    notes: {
      type: String,
      trim: true,
      maxlength: [500, "Notes cannot exceed 500 characters"],
      default: "",
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

shopCatalogOverrideSchema.index(
  { shop: 1, inventoryItem: 1 },
  { unique: true }
);
shopCatalogOverrideSchema.index({ inventoryItem: 1, isVisible: 1 });

const ShopCatalogOverride =
  mongoose.models.ShopCatalogOverride ||
  mongoose.model("ShopCatalogOverride", shopCatalogOverrideSchema);

export default ShopCatalogOverride;
