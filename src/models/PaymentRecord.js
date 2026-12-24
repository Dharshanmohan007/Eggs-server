import mongoose from "mongoose";
import { ROLES } from "../constants/auth.js";
import {
  PAYMENT_METHOD_LIST,
  PAYMENT_VERIFICATION_STATUSES,
  PAYMENT_VERIFICATION_STATUS_LIST,
} from "../constants/delivery.js";

const evidenceMetadataSchema = new mongoose.Schema(
  {
    storageProvider: {
      type: String,
      enum: ["CLOUDINARY"],
      required: true,
      default: "CLOUDINARY",
    },
    publicId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 300,
    },
    assetId: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    originalFilename: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
    format: {
      type: String,
      enum: ["jpg", "jpeg", "png", "webp"],
      required: true,
    },
    mimeType: {
      type: String,
      enum: ["image/jpeg", "image/png", "image/webp"],
      required: true,
    },
    bytes: {
      type: Number,
      required: true,
      min: 1,
      max: 5 * 1024 * 1024,
      validate: {
        validator: Number.isInteger,
        message: "Evidence byte size must be an integer",
      },
    },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    resourceType: {
      type: String,
      enum: ["image"],
      default: "image",
    },
    deliveryType: {
      type: String,
      enum: ["authenticated", "private"],
      default: "authenticated",
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    uploadedAt: {
      type: Date,
      required: true,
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
    city: { type: String, trim: true, maxlength: 120, default: "" },
  },
  { _id: false }
);

const verificationDecisionHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: [
        PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
        PAYMENT_VERIFICATION_STATUSES.VERIFIED,
        PAYMENT_VERIFICATION_STATUSES.REJECTED,
      ],
      required: true,
    },
    decidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    decidedAt: {
      type: Date,
      required: true,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
  },
  { _id: false }
);

const paymentRecordSchema = new mongoose.Schema(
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
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    submittedByRole: {
      type: String,
      enum: Object.values(ROLES),
      required: true,
    },
    isAdminDirectPayment: {
      type: Boolean,
      required: true,
      default: false,
    },
    adminDirectReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    submittedAt: {
      type: Date,
      required: true,
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: (val) => Number.isSafeInteger(val) && val >= 1,
        message: "Payment amount must be a positive integer in paise",
      },
    },
    paymentMethod: {
      type: String,
      enum: PAYMENT_METHOD_LIST,
      required: true,
    },
    transactionReference: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    collectorNotes: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    evidence: {
      type: evidenceMetadataSchema,
      default: null,
    },
    verificationStatus: {
      type: String,
      enum: PAYMENT_VERIFICATION_STATUS_LIST,
      required: true,
      default: PAYMENT_VERIFICATION_STATUSES.PENDING_VERIFICATION,
    },
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    verifiedAt: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null,
    },
    submissionIdempotencyKey: {
      type: String,
      trim: true,
      maxlength: 120,
      default: null,
    },
    verificationHistory: {
      type: [verificationDecisionHistorySchema],
      required: true,
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

paymentRecordSchema.index({ delivery: 1, createdAt: -1 });
paymentRecordSchema.index({ verificationStatus: 1, submittedAt: -1 });
paymentRecordSchema.index({ verificationStatus: 1, verifiedAt: -1 });
paymentRecordSchema.index({ paymentMethod: 1, verificationStatus: 1, verifiedAt: -1 });
paymentRecordSchema.index({ assignedDeliveryPersonnel: 1, submittedAt: -1 });
paymentRecordSchema.index({ submittedBy: 1, submittedAt: -1 });
paymentRecordSchema.index({ shop: 1, createdAt: -1 });
paymentRecordSchema.index(
  { delivery: 1, submissionIdempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      submissionIdempotencyKey: { $type: "string" },
    },
  }
);

const PaymentRecord =
  mongoose.models.PaymentRecord ||
  mongoose.model("PaymentRecord", paymentRecordSchema);

export default PaymentRecord;
