import mongoose from "mongoose";
import { ROLES } from "../constants/auth.js";

const adminInvitationSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: [true, "Invited email is required"],
      trim: true,
      lowercase: true,
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    roleToGrant: {
      type: String,
      enum: [ROLES.ADMIN],
      default: ROLES.ADMIN,
      required: true,
    },
    invitedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    usedAt: {
      type: Date,
      default: null,
    },
    usedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

adminInvitationSchema.index({ email: 1, usedAt: 1, revokedAt: 1 });
adminInvitationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const AdminInvitation = mongoose.model(
  "AdminInvitation",
  adminInvitationSchema
);

export default AdminInvitation;
