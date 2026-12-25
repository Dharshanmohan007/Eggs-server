import mongoose from "mongoose";
import { CATALOG_PRICE_SOURCE_LIST } from "../constants/catalog.js";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";
import {
  ORDER_RESERVATION_STATUS_LIST,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUS_LIST,
  ORDER_STATUSES,
} from "../constants/order.js";

const shopSnapshotSchema = new mongoose.Schema(
  {
    shopName: { type: String, required: true, trim: true },
    ownerName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    area: { type: String, trim: true, default: "" },
    city: { type: String, required: true, trim: true },
    state: { type: String, trim: true, default: "" },
    pincode: { type: String, trim: true, default: "" },
  },
  { _id: false }
);

const categorySnapshotSchema = new mongoose.Schema(
  {
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ProductCategory",
      default: null,
    },
    eggTypeKey: {
      type: String,
      trim: true,
      default: null,
    },
    name: {
      type: String,
      trim: true,
      default: null,
    },
  },
  { _id: false }
);

const packagingSnapshotSchema = new mongoose.Schema(
  {
    eggsPerTray: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "eggsPerTray must be a positive integer",
      },
    },
    traysPerBox: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "traysPerBox must be a positive integer",
      },
    },
    traysPerRack: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "traysPerRack must be a positive integer",
      },
    },
  },
  { _id: false }
);

const orderItemSnapshotSchema = new mongoose.Schema(
  {
    inventoryItem: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "InventoryItem",
      required: true,
    },
    sku: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    itemName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    eggType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    grade: {
      type: String,
      trim: true,
      default: "",
      maxlength: 60,
    },
    categorySnapshot: {
      type: categorySnapshotSchema,
      default: null,
    },
    packagingSnapshot: {
      type: packagingSnapshotSchema,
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
        message: "Order item requestedQuantity must be a positive integer",
      },
    },
    baseEggs: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Order item baseEggs must be a positive integer",
      },
    },
    pricePerEggPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Order item pricePerEggPaise must be a positive integer",
      },
    },
    priceSource: {
      type: String,
      required: true,
      enum: CATALOG_PRICE_SOURCE_LIST,
    },
    unitPricePaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Order item unitPricePaise must be a positive integer",
      },
    },
    lineTotalPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Order item lineTotalPaise must be a positive integer",
      },
    },
  },
  { _id: true }
);

const statusHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      required: true,
      enum: ORDER_STATUS_LIST,
    },
    previousStatus: {
      type: String,
      enum: [...ORDER_STATUS_LIST, null],
      default: null,
    },
    changedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    changedByRole: {
      type: String,
      trim: true,
      default: "SYSTEM",
    },
    source: {
      type: String,
      trim: true,
      required: true,
    },
    reason: {
      type: String,
      trim: true,
      default: "",
      maxlength: 500,
    },
    changedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  { _id: false }
);

const reservationMetadataSchema = new mongoose.Schema(
  {
    reservedAt: {
      type: Date,
      required: true,
    },
    releasedAt: {
      type: Date,
      default: null,
    },
    releaseReason: {
      type: String,
      trim: true,
      default: "",
      maxlength: 500,
    },
    operationKeyPrefix: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    orderReference: {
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
      type: shopSnapshotSchema,
      required: true,
    },
    shopkeeper: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    items: {
      type: [orderItemSnapshotSchema],
      required: true,
      validate: {
        validator: function validateOrderItems(items) {
          if (!Array.isArray(items) || items.length < 1) {
            return false;
          }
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
        message: "Order must contain at least one unique inventory item line",
      },
    },
    totalBaseEggs: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "totalBaseEggs must be a positive integer",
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
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "subtotalPaise must be a positive integer",
      },
    },
    totalPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "totalPaise must be a positive integer",
      },
    },
    priceChecksum: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
    },
    orderStatus: {
      type: String,
      required: true,
      enum: ORDER_STATUS_LIST,
      default: ORDER_STATUSES.PENDING_REVIEW,
    },
    reservationStatus: {
      type: String,
      required: true,
      enum: ORDER_RESERVATION_STATUS_LIST,
      default: ORDER_RESERVATION_STATUSES.RESERVED,
    },
    statusHistory: {
      type: [statusHistorySchema],
      default: [],
    },
    reservationMetadata: {
      type: reservationMetadataSchema,
      required: true,
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    requestFingerprint: {
      type: String,
      trim: true,
      maxlength: 128,
      default: null,
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    submittedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    reviewDeadline: {
      type: Date,
      required: true,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    cancelledAt: {
      type: Date,
      default: null,
    },
    expiredAt: {
      type: Date,
      default: null,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    adminNotes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    cancellationReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    lastUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

orderSchema.pre("validate", function validateTotals() {
  if (Array.isArray(this.items) && this.items.length > 0) {
    const computedBaseEggs = this.items.reduce(
      (sum, item) => sum + (Number.isInteger(item.baseEggs) ? item.baseEggs : 0),
      0
    );
    const computedSubtotal = this.items.reduce(
      (sum, item) =>
        sum + (Number.isInteger(item.lineTotalPaise) ? item.lineTotalPaise : 0),
      0
    );

    if (this.totalBaseEggs !== computedBaseEggs) {
      this.invalidate(
        "totalBaseEggs",
        "totalBaseEggs must equal the sum of order item baseEggs"
      );
    }

    if (this.subtotalPaise !== computedSubtotal || this.totalPaise !== computedSubtotal) {
      this.invalidate(
        "totalPaise",
        "Order subtotalPaise and totalPaise must equal the sum of item line totals"
      );
    }
  }
});

orderSchema.index({ orderReference: 1 }, { unique: true });
orderSchema.index(
  { shop: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);
orderSchema.index({ shop: 1, createdAt: -1 });
orderSchema.index({ shop: 1, orderStatus: 1, createdAt: -1 });
orderSchema.index({ orderStatus: 1, reviewDeadline: 1 });
orderSchema.index({ orderStatus: 1, submittedAt: -1 });
orderSchema.index({ shopkeeper: 1, createdAt: -1 });

const Order = mongoose.models.Order || mongoose.model("Order", orderSchema);

export default Order;
