import bcrypt from "bcrypt";
import crypto from "node:crypto";
import env from "../config/env.js";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  NOTIFICATION_TYPES,
  ROLES,
} from "../constants/auth.js";
import AdminInvitation from "../models/AdminInvitation.js";
import RefreshToken from "../models/RefreshToken.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import { parseDurationMs } from "../utils/duration.js";
import {
  generateOpaqueToken,
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyAccessTokenIgnoringExpiration,
  verifyRefreshToken,
} from "../utils/tokens.js";
import { recordAuditLog } from "./auditService.js";
import { notifyActiveAdmins } from "./notificationService.js";

// Valid bcrypt hash used for constant-time check when email is not registered.
const DUMMY_BCRYPT_HASH =
  "$2b$12$C6UzMDM.H6dfI/f/IKcEe.6d9R8xY7A1k6M4N8O2P5Q7R9S1T3U5W";

export const serializeUser = (user) => ({
  id: user._id.toString(),
  fullName: user.fullName,
  email: user.email,
  phone: user.phone,
  role: user.role,
  accountStatus: user.accountStatus,
  approvalStatus: user.approvalStatus,
  availabilityStatus: user.availabilityStatus,
  address: user.address,
  mustChangePassword: Boolean(user.mustChangePassword),
  lastLoginAt: user.lastLoginAt,
  createdAt: user.createdAt,
});

const issueSessionTokens = async ({
  user,
  rememberMe = false,
  familyId = crypto.randomUUID(),
  ipAddress = null,
  userAgent = null,
}) => {
  const jti = generateOpaqueToken(16);
  const accessToken = signAccessToken(user, familyId);
  const refreshToken = signRefreshToken({
    userId: user._id,
    familyId,
    jti,
    rememberMe,
  });

  const refreshDurationMs = parseDurationMs(
    rememberMe
      ? env.JWT_REFRESH_REMEMBER_EXPIRES_IN
      : env.JWT_REFRESH_EXPIRES_IN,
    7 * 24 * 60 * 60 * 1000
  );

  await RefreshToken.create({
    user: user._id,
    tokenHash: hashToken(refreshToken),
    familyId,
    rememberMe: Boolean(rememberMe),
    expiresAt: new Date(Date.now() + refreshDurationMs),
    ipAddress,
    userAgent,
  });

  return {
    accessToken,
    refreshToken,
    rememberMe: Boolean(rememberMe),
    familyId,
  };
};

const assertAccountLoginAllowed = (user) => {
  if (user.accountStatus === ACCOUNT_STATUSES.PENDING_APPROVAL) {
    throw AppError.forbidden(
      "Your account is pending administrator approval.",
      "ACCOUNT_PENDING_APPROVAL"
    );
  }

  if (user.accountStatus === ACCOUNT_STATUSES.REJECTED) {
    throw AppError.forbidden(
      "Your account registration was rejected.",
      "ACCOUNT_REJECTED"
    );
  }

  if (user.accountStatus === ACCOUNT_STATUSES.SUSPENDED) {
    throw AppError.forbidden(
      "Your account has been suspended. Please contact an administrator.",
      "ACCOUNT_SUSPENDED"
    );
  }

  if (
    user.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
    user.approvalStatus !== APPROVAL_STATUSES.APPROVED
  ) {
    throw AppError.forbidden(
      "Your account is not active for login.",
      "ACCOUNT_INACTIVE"
    );
  }
};

export const loginUser = async ({
  email,
  password,
  rememberMe = false,
  ipAddress = null,
  userAgent = null,
}) => {
  const user = await User.findOne({ email }).select("+password");

  const passwordMatches = user
    ? await user.comparePassword(password)
    : await bcrypt.compare(password, DUMMY_BCRYPT_HASH);

  if (!user || !passwordMatches) {
    await recordAuditLog({
      userId: user?._id || null,
      action: "LOGIN_FAILED",
      module: "AUTH",
      entityType: "User",
      entityId: user?._id || null,
      description: "Failed login attempt with invalid credentials",
      metadata: { email },
      ipAddress,
    });
    throw AppError.unauthorized(
      "Invalid email or password",
      "INVALID_CREDENTIALS"
    );
  }

  assertAccountLoginAllowed(user);

  const now = new Date();
  await User.updateOne({ _id: user._id }, { $set: { lastLoginAt: now } });
  user.lastLoginAt = now;

  const session = await issueSessionTokens({
    user,
    rememberMe,
    ipAddress,
    userAgent,
  });

  await recordAuditLog({
    userId: user._id,
    action: "LOGIN_SUCCESS",
    module: "AUTH",
    entityType: "User",
    entityId: user._id,
    description: `User signed in (${user.role})`,
    metadata: { role: user.role, rememberMe: Boolean(rememberMe) },
    ipAddress,
  });

  return {
    user: serializeUser(user),
    ...session,
  };
};

export const signupDeliveryPersonnel = async ({
  fullName,
  email,
  phone,
  password,
  address = "",
  ipAddress = null,
}) => {
  const existing = await User.findOne({
    $or: [{ email }, { phone }],
  })
    .select("_id")
    .lean();

  if (existing) {
    throw AppError.conflict(
      "An account with this email or phone number already exists",
      "DUPLICATE_USER"
    );
  }

  const createdUser = await User.create({
    fullName,
    email,
    phone,
    password,
    role: ROLES.DELIVERY_PERSONNEL,
    accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
    approvalStatus: APPROVAL_STATUSES.PENDING,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    address: address || null,
    mustChangePassword: false,
  });

  await notifyActiveAdmins({
    title: "New Delivery Personnel Signup",
    message: `${createdUser.fullName} (${createdUser.email}) registered and is awaiting approval.`,
    type: NOTIFICATION_TYPES.NEW_DELIVERY_SIGNUP,
    relatedEntityType: "User",
    relatedEntityId: createdUser._id,
  });

  await recordAuditLog({
    userId: createdUser._id,
    action: "SIGNUP_DELIVERY",
    module: "AUTH",
    entityType: "User",
    entityId: createdUser._id,
    description: "Delivery personnel account registered and set to PENDING_APPROVAL",
    metadata: { email: createdUser.email },
    ipAddress,
  });

  return serializeUser(createdUser);
};

export const createAdminInvitation = async ({
  email,
  invitedByUser,
  expiresInHours = 48,
  ipAddress = null,
}) => {
  if (!invitedByUser || invitedByUser.role !== ROLES.SUPER_ADMIN) {
    throw AppError.forbidden(
      "Only SUPER_ADMIN can issue administrator invitations",
      "FORBIDDEN"
    );
  }

  const existingUser = await User.findOne({ email }).select("_id").lean();
  if (existingUser) {
    throw AppError.conflict(
      "An account with this email already exists",
      "DUPLICATE_USER"
    );
  }

  await AdminInvitation.updateMany(
    { email, usedAt: null, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );

  const rawToken = generateOpaqueToken(24);
  const invitation = await AdminInvitation.create({
    email,
    tokenHash: hashToken(rawToken),
    roleToGrant: ROLES.ADMIN,
    invitedBy: invitedByUser._id,
    expiresAt: new Date(Date.now() + expiresInHours * 60 * 60 * 1000),
  });

  await recordAuditLog({
    userId: invitedByUser._id,
    action: "ADMIN_INVITE_CREATED",
    module: "AUTH",
    entityType: "AdminInvitation",
    entityId: invitation._id,
    description: `Admin invitation created for ${email}`,
    metadata: { invitedEmail: email, expiresInHours },
    ipAddress,
  });

  return {
    id: invitation._id.toString(),
    email: invitation.email,
    roleToGrant: invitation.roleToGrant,
    expiresAt: invitation.expiresAt,
    invitationToken: rawToken,
  };
};

export const signupAdminWithInvitation = async ({
  fullName,
  email,
  phone,
  password,
  invitationToken,
  ipAddress = null,
}) => {
  const tokenHash = hashToken(invitationToken);

  const invitation = await AdminInvitation.findOne({
    tokenHash,
    email,
    usedAt: null,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });

  if (!invitation) {
    await recordAuditLog({
      userId: null,
      action: "ADMIN_SIGNUP_UNAUTHORIZED",
      module: "AUTH",
      entityType: "AdminInvitation",
      description: "Rejected unauthorized or invalid admin signup attempt",
      metadata: { email },
      ipAddress,
    });
    throw AppError.forbidden(
      "A valid administrator invitation is required to register an admin account",
      "ADMIN_SIGNUP_UNAUTHORIZED"
    );
  }

  const existing = await User.findOne({
    $or: [{ email }, { phone }],
  })
    .select("_id")
    .lean();

  if (existing) {
    throw AppError.conflict(
      "An account with this email or phone number already exists",
      "DUPLICATE_USER"
    );
  }

  // Newly registered admin accounts always remain pending approval until explicitly approved.
  const createdAdmin = await User.create({
    fullName,
    email,
    phone,
    password,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.PENDING_APPROVAL,
    approvalStatus: APPROVAL_STATUSES.PENDING,
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  const claimed = await AdminInvitation.findOneAndUpdate(
    { _id: invitation._id, usedAt: null, revokedAt: null },
    { $set: { usedAt: new Date(), usedBy: createdAdmin._id } }
  );

  if (!claimed) {
    await User.deleteOne({ _id: createdAdmin._id });
    throw AppError.forbidden(
      "Administrator invitation has already been used",
      "ADMIN_SIGNUP_UNAUTHORIZED"
    );
  }

  await notifyActiveAdmins({
    title: "New Admin Account Pending Approval",
    message: `${createdAdmin.fullName} (${createdAdmin.email}) completed invited admin registration and awaits SUPER_ADMIN approval.`,
    type: NOTIFICATION_TYPES.NEW_ADMIN_SIGNUP,
    relatedEntityType: "User",
    relatedEntityId: createdAdmin._id,
    superAdminsOnly: true,
  });

  await recordAuditLog({
    userId: createdAdmin._id,
    action: "SIGNUP_ADMIN",
    module: "AUTH",
    entityType: "User",
    entityId: createdAdmin._id,
    description:
      "Invited admin account registered and set to PENDING_APPROVAL",
    metadata: { email: createdAdmin.email, invitationId: invitation._id },
    ipAddress,
  });

  return serializeUser(createdAdmin);
};

export const refreshUserSession = async ({
  rawRefreshToken,
  ipAddress = null,
  userAgent = null,
}) => {
  if (!rawRefreshToken) {
    throw AppError.unauthorized(
      "Refresh token is missing",
      "REFRESH_TOKEN_MISSING"
    );
  }

  let decoded;
  try {
    decoded = verifyRefreshToken(rawRefreshToken);
  } catch {
    throw AppError.unauthorized(
      "Refresh token is invalid or expired",
      "INVALID_REFRESH_TOKEN"
    );
  }

  if (decoded?.type !== "refresh" || !decoded?.sub || !decoded?.familyId) {
    throw AppError.unauthorized(
      "Invalid refresh token payload",
      "INVALID_REFRESH_TOKEN"
    );
  }

  const currentHash = hashToken(rawRefreshToken);
  const existingToken = await RefreshToken.findOne({ tokenHash: currentHash });

  if (!existingToken) {
    throw AppError.unauthorized(
      "Refresh session not found",
      "INVALID_REFRESH_TOKEN"
    );
  }

  if (existingToken.revokedAt !== null) {
    if (existingToken.revokedReason === "ACCOUNT_SUSPENDED") {
      throw AppError.forbidden(
        "Your account has been suspended. Please contact an administrator.",
        "ACCOUNT_SUSPENDED"
      );
    }

    if (existingToken.revokedReason === "ACCOUNT_REJECTED") {
      throw AppError.forbidden(
        "Your account registration was rejected.",
        "ACCOUNT_REJECTED"
      );
    }

    if (existingToken.revokedReason === "LOGOUT") {
      throw AppError.unauthorized(
        "Session has been logged out",
        "SESSION_REVOKED"
      );
    }

    await RefreshToken.updateMany(
      { familyId: existingToken.familyId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: "TOKEN_REUSE_DETECTED" } }
    );

    await recordAuditLog({
      userId: existingToken.user,
      action: "TOKEN_REFRESH_REUSE_DETECTED",
      module: "AUTH",
      entityType: "RefreshToken",
      entityId: existingToken._id,
      description:
        "Revoked token reuse detected; invalidated entire refresh token family",
      metadata: { familyId: existingToken.familyId },
      ipAddress,
    });

    throw AppError.unauthorized(
      "Session has been invalidated due to token reuse",
      "TOKEN_REUSE_DETECTED"
    );
  }

  if (existingToken.expiresAt <= new Date()) {
    throw AppError.unauthorized(
      "Refresh session expired",
      "INVALID_REFRESH_TOKEN"
    );
  }

  const user = await User.findById(existingToken.user);
  if (!user) {
    throw AppError.unauthorized("Account not found", "INVALID_REFRESH_TOKEN");
  }

  assertAccountLoginAllowed(user);

  const newJti = generateOpaqueToken(16);
  const newAccessToken = signAccessToken(user, existingToken.familyId);
  const newRefreshToken = signRefreshToken({
    userId: user._id,
    familyId: existingToken.familyId,
    jti: newJti,
    rememberMe: existingToken.rememberMe,
  });
  const newHash = hashToken(newRefreshToken);

  const rotated = await RefreshToken.findOneAndUpdate(
    { _id: existingToken._id, revokedAt: null },
    {
      $set: {
        revokedAt: new Date(),
        revokedReason: "ROTATED",
        replacedByTokenHash: newHash,
      },
    }
  );

  if (!rotated) {
    await RefreshToken.updateMany(
      { familyId: existingToken.familyId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: "TOKEN_REUSE_DETECTED" } }
    );
    throw AppError.unauthorized(
      "Refresh token was already rotated",
      "TOKEN_REUSE_DETECTED"
    );
  }

  const refreshDurationMs = parseDurationMs(
    existingToken.rememberMe
      ? env.JWT_REFRESH_REMEMBER_EXPIRES_IN
      : env.JWT_REFRESH_EXPIRES_IN,
    7 * 24 * 60 * 60 * 1000
  );

  await RefreshToken.create({
    user: user._id,
    tokenHash: newHash,
    familyId: existingToken.familyId,
    rememberMe: existingToken.rememberMe,
    expiresAt: new Date(Date.now() + refreshDurationMs),
    ipAddress,
    userAgent,
  });

  return {
    user: serializeUser(user),
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
    rememberMe: existingToken.rememberMe,
  };
};

export const logoutSession = async ({
  rawRefreshToken,
  rawAccessToken = null,
  userId = null,
  ipAddress = null,
}) => {
  let resolvedUserId = userId;
  let resolvedFamilyId = null;

  if (rawRefreshToken) {
    const tokenDoc = await RefreshToken.findOne({
      tokenHash: hashToken(rawRefreshToken),
    });

    if (tokenDoc) {
      resolvedUserId = resolvedUserId || tokenDoc.user;
      resolvedFamilyId = tokenDoc.familyId;
    }
  }

  if (!resolvedFamilyId && rawAccessToken) {
    try {
      const decodedAccess = verifyAccessTokenIgnoringExpiration(rawAccessToken);
      if (decodedAccess?.sid) {
        resolvedFamilyId = decodedAccess.sid;
        resolvedUserId = resolvedUserId || decodedAccess.sub;
      }
    } catch {
      // Ignore malformed access tokens on logout
    }
  }

  if (resolvedFamilyId) {
    await RefreshToken.updateMany(
      { familyId: resolvedFamilyId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: "LOGOUT" } }
    );
  }

  if (resolvedUserId) {
    await recordAuditLog({
      userId: resolvedUserId,
      action: "LOGOUT",
      module: "AUTH",
      entityType: "User",
      entityId: resolvedUserId,
      description: "User logged out and refresh session revoked",
      ipAddress,
    });
  }
};

export const changeUserPassword = async ({
  userId,
  currentPassword,
  newPassword,
  ipAddress = null,
  userAgent = null,
}) => {
  const user = await User.findById(userId).select("+password");
  if (!user) {
    throw AppError.notFound("User account not found", "USER_NOT_FOUND");
  }

  const matches = await user.comparePassword(currentPassword);
  if (!matches) {
    throw AppError.unauthorized(
      "Current password is incorrect",
      "INVALID_CURRENT_PASSWORD"
    );
  }

  user.password = newPassword;
  user.mustChangePassword = false;
  user.tokenVersion += 1;
  await user.save();

  await RefreshToken.updateMany(
    { user: user._id, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: "PASSWORD_CHANGED" } }
  );

  const session = await issueSessionTokens({
    user,
    rememberMe: false,
    ipAddress,
    userAgent,
  });

  await recordAuditLog({
    userId: user._id,
    action: "PASSWORD_CHANGED",
    module: "AUTH",
    entityType: "User",
    entityId: user._id,
    description: "User updated password and rotated active sessions",
    ipAddress,
  });

  return {
    user: serializeUser(user),
    ...session,
  };
};

export const requestPasswordReset = async ({ email, ipAddress = null }) => {
  const user = await User.findOne({ email });

  if (!user || user.accountStatus === ACCOUNT_STATUSES.REJECTED) {
    return;
  }

  const rawToken = generateOpaqueToken(32);
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        passwordResetTokenHash: hashToken(rawToken),
        passwordResetExpiresAt: new Date(Date.now() + 15 * 60 * 1000),
      },
    }
  );

  await recordAuditLog({
    userId: user._id,
    action: "PASSWORD_RESET_REQUESTED",
    module: "AUTH",
    entityType: "User",
    entityId: user._id,
    description: "Password reset token generated",
    ipAddress,
  });
};

export const resetPasswordWithToken = async ({
  token,
  newPassword,
  ipAddress = null,
}) => {
  const tokenHash = hashToken(token);
  const user = await User.findOne({
    passwordResetTokenHash: tokenHash,
    passwordResetExpiresAt: { $gt: new Date() },
  }).select("+passwordResetTokenHash +passwordResetExpiresAt");

  if (!user) {
    throw AppError.badRequest(
      "Password reset token is invalid or has expired",
      "INVALID_OR_EXPIRED_RESET_TOKEN"
    );
  }

  user.password = newPassword;
  user.mustChangePassword = false;
  user.passwordResetTokenHash = null;
  user.passwordResetExpiresAt = null;
  user.tokenVersion += 1;
  await user.save();

  await RefreshToken.updateMany(
    { user: user._id, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: "PASSWORD_RESET" } }
  );

  await recordAuditLog({
    userId: user._id,
    action: "PASSWORD_RESET_COMPLETED",
    module: "AUTH",
    entityType: "User",
    entityId: user._id,
    description: "Password reset completed and active sessions revoked",
    ipAddress,
  });
};
