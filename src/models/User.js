import bcrypt from "bcrypt";
import mongoose from "mongoose";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} from "../constants/auth.js";

export const BCRYPT_SALT_ROUNDS = 12;

export const normalizePhone = (phone = "") =>
  String(phone).trim().replace(/[\s()-]/g, "");

const userSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: [true, "Full name is required"],
      trim: true,
      minlength: [2, "Full name must be at least 2 characters"],
      maxlength: [120, "Full name cannot exceed 120 characters"],
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      trim: true,
      lowercase: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please enter a valid email"],
    },
    phone: {
      type: String,
      required: [true, "Phone number is required"],
      trim: true,
      set: normalizePhone,
      match: [
        /^\+?[0-9]{7,15}$/,
        "Phone number must contain 7 to 15 digits with optional leading +",
      ],
    },
    password: {
      type: String,
      required: [true, "Password is required"],
      minlength: [8, "Password must be at least 8 characters"],
      select: false,
    },
    role: {
      type: String,
      enum: Object.values(ROLES),
      required: [true, "Role is required"],
    },
    accountStatus: {
      type: String,
      enum: Object.values(ACCOUNT_STATUSES),
      default: ACCOUNT_STATUSES.PENDING_APPROVAL,
    },
    approvalStatus: {
      type: String,
      enum: Object.values(APPROVAL_STATUSES),
      default: APPROVAL_STATUSES.PENDING,
    },
    availabilityStatus: {
      type: String,
      enum: Object.values(DELIVERY_AVAILABILITY),
      default: DELIVERY_AVAILABILITY.INACTIVE,
    },
    address: {
      type: String,
      trim: true,
      maxlength: [300, "Address cannot exceed 300 characters"],
      default: null,
    },
    mustChangePassword: {
      type: Boolean,
      default: false,
    },
    isSeededAccount: {
      type: Boolean,
      default: false,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: [500, "Rejection reason cannot exceed 500 characters"],
      default: null,
    },
    suspendedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    suspendedAt: {
      type: Date,
      default: null,
    },
    suspensionReason: {
      type: String,
      trim: true,
      maxlength: [500, "Suspension reason cannot exceed 500 characters"],
      default: null,
    },
    profileImage: {
      type: String,
      default: null,
    },
    linkedShop: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Shop",
      default: null,
    },
    activationPending: {
      type: Boolean,
      default: false,
    },
    activatedAt: {
      type: Date,
      default: null,
    },
    activationTokenHash: {
      type: String,
      select: false,
      default: null,
    },
    activationTokenExpiresAt: {
      type: Date,
      select: false,
      default: null,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
    passwordChangedAt: {
      type: Date,
      default: null,
    },
    tokenVersion: {
      type: Number,
      default: 0,
    },
    passwordResetTokenHash: {
      type: String,
      select: false,
      default: null,
    },
    passwordResetExpiresAt: {
      type: Date,
      select: false,
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.password;
        delete ret.passwordResetTokenHash;
        delete ret.passwordResetExpiresAt;
        delete ret.activationTokenHash;
        delete ret.activationTokenExpiresAt;
        delete ret.__v;
        return ret;
      },
    },
  }
);

userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ phone: 1 }, { unique: true });
userSchema.index({ role: 1, accountStatus: 1, approvalStatus: 1 });
userSchema.index(
  { linkedShop: 1 },
  {
    unique: true,
    partialFilterExpression: { linkedShop: { $type: "objectId" } },
  }
);

userSchema.pre("validate", function () {
  if (
    this.role !== ROLES.SHOPKEEPER &&
    this.linkedShop !== null &&
    this.linkedShop !== undefined
  ) {
    throw new Error("Only SHOPKEEPER accounts can be linked to a shop");
  }
});

userSchema.pre("save", async function () {
  if (!this.isModified("password")) {
    return;
  }

  this.password = await bcrypt.hash(this.password, BCRYPT_SALT_ROUNDS);

  if (!this.isNew) {
    // Backdate by 1 second so tokens minted right after save remain valid if issued concurrently.
    this.passwordChangedAt = new Date(Date.now() - 1000);
  }
});

userSchema.methods.comparePassword = function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

const User = mongoose.model("User", userSchema);

export default User;
