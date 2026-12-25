import mongoose from "mongoose";
import { CATALOG_PRICE_SOURCE_LIST } from "../constants/catalog.js";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";

const cartItemSchema = new mongoose.Schema(
  {
    inventoryItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: true,
    },
    requestedUnit: {
      type: String,
      required: true,
      enum: INVENTORY_UNIT_LIST,
      uppercase: true,
      trim: true,
    },
    requestedQuantity: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Cart item requestedQuantity must be a positive integer",
      },
    },
    unitPricePerEggPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Cart item unitPricePerEggPaise must be a positive integer",
      },
    },
    lineUnitPricePaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Cart item lineUnitPricePaise must be a positive integer",
      },
    },
    lineTotalPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Cart item lineTotalPaise must be a positive integer",
      },
    },
    baseEggs: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Cart item baseEggs must be a positive integer",
      },
    },
    priceSource: {
      type: String,
      required: true,
      enum: CATALOG_PRICE_SOURCE_LIST,
    },
  },
  { _id: true }
);

const cartSchema = new mongoose.Schema(
  {
    shop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      required: true,
    },
    shopkeeper: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    items: {
      type: [cartItemSchema],
      default: [],
      validate: {
        validator: function validateUniqueInventoryItems(items) {
          if (!Array.isArray(items)) return false;
          const seen = new Set();
          for (const line of items) {
            const id = line?.inventoryItem?.toString?.();
            if (!id || seen.has(id)) {
              return false;
            }
            seen.add(id);
          }
          return true;
        },
        message: "Cart cannot contain duplicate inventory item lines",
      },
    },
    currency: {
      type: String,
      required: true,
      enum: ["INR"],
      default: "INR",
    },
    subtotalPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "subtotalPaise must be a non-negative integer",
      },
    },
    totalPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "totalPaise must be a non-negative integer",
      },
    },
    priceChecksum: {
      type: String,
      trim: true,
      default: "",
      maxlength: 128,
    },
    lastSyncedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

cartSchema.index({ shop: 1 }, { unique: true });
cartSchema.index({ shopkeeper: 1, updatedAt: -1 });

const Cart = mongoose.models.Cart || mongoose.model("Cart", cartSchema);

export default Cart;
