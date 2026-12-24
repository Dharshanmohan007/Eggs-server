import mongoose from "mongoose";
import { normalizePhone } from "./User.js";

export const SHOP_STATUSES = Object.freeze({
  ACTIVE: "ACTIVE",
  INACTIVE: "INACTIVE",
});

const shopSchema = new mongoose.Schema(
  {
    shopName: {
      type: String,
      required: [true, "Shop name is required"],
      trim: true,
      minlength: [2, "Shop name must be at least 2 characters"],
      maxlength: [150, "Shop name cannot exceed 150 characters"],
    },
    ownerName: {
      type: String,
      required: [true, "Owner or contact person name is required"],
      trim: true,
      minlength: [2, "Owner name must be at least 2 characters"],
      maxlength: [120, "Owner name cannot exceed 120 characters"],
    },
    phone: {
      type: String,
      required: [true, "Primary phone number is required"],
      trim: true,
      set: normalizePhone,
      match: [
        /^\+?[0-9]{7,15}$/,
        "Phone number must contain 7 to 15 digits with optional leading +",
      ],
    },
    alternatePhone: {
      type: String,
      trim: true,
      set: (val) => (val ? normalizePhone(val) : null),
      default: null,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: null,
    },
    address: {
      type: String,
      required: [true, "Shop address is required"],
      trim: true,
      minlength: [4, "Address must be at least 4 characters"],
      maxlength: [300, "Address cannot exceed 300 characters"],
    },
    area: {
      type: String,
      trim: true,
      maxlength: [120, "Area cannot exceed 120 characters"],
      default: null,
    },
    city: {
      type: String,
      required: [true, "City is required"],
      trim: true,
      minlength: [2, "City must be at least 2 characters"],
      maxlength: [100, "City cannot exceed 100 characters"],
    },
    state: {
      type: String,
      trim: true,
      maxlength: [100, "State cannot exceed 100 characters"],
      default: null,
    },
    pincode: {
      type: String,
      trim: true,
      maxlength: [12, "Pincode cannot exceed 12 characters"],
      default: null,
    },
    latitude: {
      type: Number,
      min: [-90, "Latitude must be between -90 and 90"],
      max: [90, "Latitude must be between -90 and 90"],
      default: null,
    },
    longitude: {
      type: Number,
      min: [-180, "Longitude must be between -180 and 180"],
      max: [180, "Longitude must be between -180 and 180"],
      default: null,
    },
    status: {
      type: String,
      enum: Object.values(SHOP_STATUSES),
      default: SHOP_STATUSES.ACTIVE,
    },
    notes: {
      type: String,
      trim: true,
      maxlength: [500, "Notes cannot exceed 500 characters"],
      default: null,
    },
    // Prepared for future Shopkeeper Portal account linking without redesigning Shop.
    ownerUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    deactivatedAt: {
      type: Date,
      default: null,
    },
    deactivatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    deactivationReason: {
      type: String,
      trim: true,
      maxlength: [500, "Deactivation reason cannot exceed 500 characters"],
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

shopSchema.index({ phone: 1 }, { unique: true });
shopSchema.index({ status: 1, city: 1, area: 1 });
shopSchema.index({ shopName: 1 });
shopSchema.index(
  { ownerUser: 1 },
  {
    unique: true,
    partialFilterExpression: { ownerUser: { $type: "objectId" } },
  }
);

const Shop = mongoose.model("Shop", shopSchema);

export default Shop;
