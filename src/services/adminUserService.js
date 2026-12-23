import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import AuditLog from "../models/AuditLog.js";
import RefreshToken from "../models/RefreshToken.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import { escapeRegex } from "../utils/duration.js";
import { recordAuditLog } from "./auditService.js";
import { serializeUser } from "./authService.js";
import { createNotification } from "./notificationService.js";

const assertAdminCanManageTarget = (actingUser, targetUser) => {
  if (targetUser.role === ROLES.SUPER_ADMIN) {
    throw AppError.forbidden(
      "SUPER_ADMIN accounts cannot be modified through this endpoint",
      "FORBIDDEN"
    );
  }

  if (
    targetUser.role === ROLES.ADMIN &&
    actingUser.role !== ROLES.SUPER_ADMIN
  ) {
    throw AppError.forbidden(
      "Only SUPER_ADMIN can approve, reject, or suspend ADMIN accounts",
      "FORBIDDEN"
    );
  }
};

export const listUsers = async ({
  role,
  accountStatus,
  approvalStatus,
  availabilityStatus,
  search,
  page = 1,
  limit = 20,
}) => {
  const filter = {};

  if (role) filter.role = role;
  if (accountStatus) filter.accountStatus = accountStatus;
  if (approvalStatus) filter.approvalStatus = approvalStatus;
  if (availabilityStatus) filter.availabilityStatus = availabilityStatus;

  if (search) {
    const safePattern = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { fullName: safePattern },
      { email: safePattern },
      { phone: safePattern },
    ];
  }

  const skip = (page - 1) * limit;

  const [users, total] = await Promise.all([
    User.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
    User.countDocuments(filter),
  ]);

  return {
    users: users.map(serializeUser),
    pagination: {
      page,
      limit,
      totalItems: total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
};

export const approveUserAccount = async ({
  targetUserId,
  actingUser,
  ipAddress = null,
}) => {
  const targetUser = await User.findById(targetUserId);
  if (!targetUser) {
    throw AppError.notFound("User account not found", "USER_NOT_FOUND");
  }

  assertAdminCanManageTarget(actingUser, targetUser);

  if (
    targetUser.accountStatus === ACCOUNT_STATUSES.ACTIVE &&
    targetUser.approvalStatus === APPROVAL_STATUSES.APPROVED
  ) {
    return serializeUser(targetUser);
  }

  targetUser.accountStatus = ACCOUNT_STATUSES.ACTIVE;
  targetUser.approvalStatus = APPROVAL_STATUSES.APPROVED;
  targetUser.approvedBy = actingUser._id;
  targetUser.approvedAt = new Date();
  targetUser.rejectedBy = null;
  targetUser.rejectedAt = null;
  targetUser.rejectionReason = null;

  if (
    targetUser.role === ROLES.DELIVERY_PERSONNEL &&
    targetUser.availabilityStatus === DELIVERY_AVAILABILITY.INACTIVE
  ) {
    targetUser.availabilityStatus = DELIVERY_AVAILABILITY.AVAILABLE;
  }

  await targetUser.save();

  await createNotification({
    recipient: targetUser._id,
    title: "Account Approved",
    message:
      "Your Green Valley Eggs account has been approved. You can now sign in.",
    type: NOTIFICATION_TYPES.ACCOUNT_APPROVED,
    relatedEntityType: "User",
    relatedEntityId: targetUser._id,
  });

  await recordAuditLog({
    userId: actingUser._id,
    action: "USER_APPROVED",
    module: "USERS",
    entityType: "User",
    entityId: targetUser._id,
    description: `Approved ${targetUser.role} account for ${targetUser.email}`,
    metadata: { targetRole: targetUser.role },
    ipAddress,
  });

  return serializeUser(targetUser);
};

export const rejectUserAccount = async ({
  targetUserId,
  actingUser,
  reason,
  ipAddress = null,
}) => {
  const targetUser = await User.findById(targetUserId);
  if (!targetUser) {
    throw AppError.notFound("User account not found", "USER_NOT_FOUND");
  }

  assertAdminCanManageTarget(actingUser, targetUser);

  targetUser.accountStatus = ACCOUNT_STATUSES.REJECTED;
  targetUser.approvalStatus = APPROVAL_STATUSES.REJECTED;
  targetUser.rejectedBy = actingUser._id;
  targetUser.rejectedAt = new Date();
  targetUser.rejectionReason = reason;
  targetUser.availabilityStatus = DELIVERY_AVAILABILITY.INACTIVE;
  targetUser.tokenVersion += 1;
  await targetUser.save();

  await RefreshToken.updateMany(
    { user: targetUser._id, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: "ACCOUNT_REJECTED" } }
  );

  await createNotification({
    recipient: targetUser._id,
    title: "Registration Rejected",
    message: `Your registration was rejected: ${reason}`,
    type: NOTIFICATION_TYPES.ACCOUNT_REJECTED,
    relatedEntityType: "User",
    relatedEntityId: targetUser._id,
  });

  await recordAuditLog({
    userId: actingUser._id,
    action: "USER_REJECTED",
    module: "USERS",
    entityType: "User",
    entityId: targetUser._id,
    description: `Rejected ${targetUser.role} account for ${targetUser.email}`,
    metadata: { reason, targetRole: targetUser.role },
    ipAddress,
  });

  return serializeUser(targetUser);
};

export const suspendUserAccount = async ({
  targetUserId,
  actingUser,
  reason,
  ipAddress = null,
}) => {
  if (actingUser._id.toString() === targetUserId) {
    throw AppError.badRequest(
      "You cannot suspend your own account",
      "CANNOT_SUSPEND_SELF"
    );
  }

  const targetUser = await User.findById(targetUserId);
  if (!targetUser) {
    throw AppError.notFound("User account not found", "USER_NOT_FOUND");
  }

  assertAdminCanManageTarget(actingUser, targetUser);

  targetUser.accountStatus = ACCOUNT_STATUSES.SUSPENDED;
  targetUser.availabilityStatus = DELIVERY_AVAILABILITY.INACTIVE;
  targetUser.suspendedBy = actingUser._id;
  targetUser.suspendedAt = new Date();
  targetUser.suspensionReason = reason;
  targetUser.tokenVersion += 1;
  await targetUser.save();

  await RefreshToken.updateMany(
    { user: targetUser._id, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: "ACCOUNT_SUSPENDED" } }
  );

  await createNotification({
    recipient: targetUser._id,
    title: "Account Suspended",
    message: `Your account has been suspended: ${reason}`,
    type: NOTIFICATION_TYPES.ACCOUNT_SUSPENDED,
    relatedEntityType: "User",
    relatedEntityId: targetUser._id,
  });

  await recordAuditLog({
    userId: actingUser._id,
    action: "USER_SUSPENDED",
    module: "USERS",
    entityType: "User",
    entityId: targetUser._id,
    description: `Suspended ${targetUser.role} account for ${targetUser.email}`,
    metadata: { reason, targetRole: targetUser.role },
    ipAddress,
  });

  return serializeUser(targetUser);
};

export const getUserDetails = async ({ targetUserId }) => {
  const targetUser = await User.findById(targetUserId)
    .populate("approvedBy", "fullName email")
    .populate("rejectedBy", "fullName email")
    .populate("suspendedBy", "fullName email");

  if (!targetUser) {
    throw AppError.notFound("User account not found", "USER_NOT_FOUND");
  }

  const auditLogs = await AuditLog.find({
    $or: [{ entityId: targetUser._id }, { user: targetUser._id }],
  })
    .populate("user", "fullName email role")
    .sort({ createdAt: -1 })
    .limit(25)
    .lean();

  return {
    user: {
      ...serializeUser(targetUser),
      approvedAt: targetUser.approvedAt,
      approvedBy: targetUser.approvedBy
        ? {
            id: targetUser.approvedBy._id.toString(),
            fullName: targetUser.approvedBy.fullName,
            email: targetUser.approvedBy.email,
          }
        : null,
      rejectedAt: targetUser.rejectedAt,
      rejectionReason: targetUser.rejectionReason,
      rejectedBy: targetUser.rejectedBy
        ? {
            id: targetUser.rejectedBy._id.toString(),
            fullName: targetUser.rejectedBy.fullName,
            email: targetUser.rejectedBy.email,
          }
        : null,
      suspendedAt: targetUser.suspendedAt,
      suspensionReason: targetUser.suspensionReason,
      suspendedBy: targetUser.suspendedBy
        ? {
            id: targetUser.suspendedBy._id.toString(),
            fullName: targetUser.suspendedBy.fullName,
            email: targetUser.suspendedBy.email,
          }
        : null,
    },
    auditLogs: auditLogs.map((log) => ({
      id: log._id.toString(),
      action: log.action,
      module: log.module,
      description: log.description,
      metadata: log.metadata,
      createdAt: log.createdAt,
      actor: log.user
        ? {
            id: log.user._id.toString(),
            fullName: log.user.fullName,
            email: log.user.email,
            role: log.user.role,
          }
        : null,
    })),
  };
};

export const reactivateUserAccount = async ({
  targetUserId,
  actingUser,
  reason = "",
  ipAddress = null,
}) => {
  const targetUser = await User.findById(targetUserId);
  if (!targetUser) {
    throw AppError.notFound("User account not found", "USER_NOT_FOUND");
  }

  assertAdminCanManageTarget(actingUser, targetUser);

  if (targetUser.accountStatus !== ACCOUNT_STATUSES.SUSPENDED) {
    throw AppError.badRequest(
      "Only suspended accounts can be reactivated",
      "INVALID_STATUS_TRANSITION"
    );
  }

  targetUser.accountStatus = ACCOUNT_STATUSES.ACTIVE;
  targetUser.approvalStatus = APPROVAL_STATUSES.APPROVED;
  targetUser.suspendedBy = null;
  targetUser.suspendedAt = null;
  targetUser.suspensionReason = null;

  if (targetUser.role === ROLES.DELIVERY_PERSONNEL) {
    targetUser.availabilityStatus = DELIVERY_AVAILABILITY.AVAILABLE;
  }

  await targetUser.save();

  await createNotification({
    recipient: targetUser._id,
    title: "Account Reactivated",
    message: reason
      ? `Your account has been reactivated: ${reason}`
      : "Your Green Valley Eggs account has been reactivated.",
    type: NOTIFICATION_TYPES.ACCOUNT_REACTIVATED,
    relatedEntityType: "User",
    relatedEntityId: targetUser._id,
  });

  await recordAuditLog({
    userId: actingUser._id,
    action: "USER_REACTIVATED",
    module: "USERS",
    entityType: "User",
    entityId: targetUser._id,
    description: `Reactivated ${targetUser.role} account for ${targetUser.email}`,
    metadata: { reason: reason || null, targetRole: targetUser.role },
    ipAddress,
  });

  return serializeUser(targetUser);
};
