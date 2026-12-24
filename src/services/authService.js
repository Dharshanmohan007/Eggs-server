import bcrypt from "bcrypt";
import crypto from "node:crypto";
import env from "../config/env.js";
import {
  ACCOUNT_STATUSES,
  APPROVAL_STATUSES,
  DELIVERY_AVAILABILITY,
  ROLES,
} from "../constants/auth.js";
import RefreshToken from "../models/RefreshToken.js";
import Shop from "../models/Shop.js";
import User, { BCRYPT_SALT_ROUNDS } from "../models/User.js";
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
import { runTransaction } from "./inventoryService.js";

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
  linkedShop: user.linkedShop?.toString?.() || null,
  activationPending: Boolean(user.activationPending),
  activatedAt: user.activatedAt || null,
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

  if (user.activationPending) {
    throw AppError.forbidden(
      "Account activation is required via your one-time setup link before signing in.",
      "ACCOUNT_ACTIVATION_REQUIRED"
    );
  }
};

const assertShopkeeperLinkValid = async (user) => {
  if (user.role !== ROLES.SHOPKEEPER) return;
  if (!user.linkedShop) {
    throw AppError.forbidden(
      "Your shopkeeper account is not linked to a shop.",
      "SHOPKEEPER_NOT_LINKED"
    );
  }
  const shop = await Shop.findById(user.linkedShop).select("ownerUser status").lean();
  if (!shop || !shop.ownerUser || shop.ownerUser.toString() !== user._id.toString()) {
    throw AppError.forbidden(
      "Shop ownership linkage is invalid or has been revoked.",
      "SHOP_OWNERSHIP_MISMATCH"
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
  await assertShopkeeperLinkValid(user);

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

export const registerAdminAccount = async ({
  fullName,
  email,
  phone,
  password,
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

  const createdAdmin = await User.create({
    fullName,
    email,
    phone,
    password,
    role: ROLES.ADMIN,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    approvalStatus: APPROVAL_STATUSES.APPROVED,
    approvedAt: new Date(),
    availabilityStatus: DELIVERY_AVAILABILITY.INACTIVE,
    mustChangePassword: false,
  });

  await recordAuditLog({
    userId: createdAdmin._id,
    action: "REGISTER_ADMIN",
    module: "AUTH",
    entityType: "User",
    entityId: createdAdmin._id,
    description: "Administrator account registered and activated",
    metadata: { email: createdAdmin.email, role: createdAdmin.role },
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

    if (existingToken.revokedReason === "SHOP_UNLINKED") {
      throw AppError.forbidden(
        "Your shopkeeper account has been unlinked from its shop.",
        "SHOPKEEPER_UNLINKED"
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
  await assertShopkeeperLinkValid(user);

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

export const activateShopkeeperAccount = async ({
  token,
  newPassword,
  ipAddress = null,
}) => {
  const tokenHash = hashToken(token);
  const now = new Date();
  const hashedPassword = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);

  return runTransaction(async (session) => {
    const user = await User.findOne({
      activationTokenHash: tokenHash,
      activationTokenExpiresAt: { $gt: now },
    })
      .select("+activationTokenHash +activationTokenExpiresAt")
      .session(session);

    if (!user || user.role !== ROLES.SHOPKEEPER || !user.activationPending) {
      throw AppError.badRequest(
        "Account activation link is invalid or has expired",
        "INVALID_OR_EXPIRED_ACTIVATION_TOKEN"
      );
    }

    if (
      user.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
      user.approvalStatus !== APPROVAL_STATUSES.APPROVED
    ) {
      throw AppError.forbidden(
        "This shopkeeper account is not active for activation",
        "ACCOUNT_INACTIVE"
      );
    }

    if (!user.linkedShop) {
      throw AppError.forbidden(
        "This shopkeeper account is not linked to a shop",
        "SHOPKEEPER_NOT_LINKED"
      );
    }

    const shop = await Shop.findById(user.linkedShop).session(session);
    if (
      !shop ||
      !shop.ownerUser ||
      shop.ownerUser.toString() !== user._id.toString()
    ) {
      throw AppError.forbidden(
        "Shop ownership linkage is no longer valid",
        "SHOP_OWNERSHIP_MISMATCH"
      );
    }

    const updatedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        activationTokenHash: tokenHash,
        activationPending: true,
        __v: user.__v,
      },
      {
        $set: {
          password: hashedPassword,
          passwordChangedAt: new Date(Date.now() - 1000),
          activationTokenHash: null,
          activationTokenExpiresAt: null,
          activationPending: false,
          activatedAt: now,
          mustChangePassword: false,
        },
        $inc: { tokenVersion: 1, __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedUser) {
      throw AppError.badRequest(
        "Account activation link has already been used or expired",
        "INVALID_OR_EXPIRED_ACTIVATION_TOKEN"
      );
    }

    await RefreshToken.updateMany(
      { user: user._id, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: "ACCOUNT_ACTIVATED" } },
      { session }
    );

    await recordAuditLog({
      userId: user._id,
      action: "SHOPKEEPER_ACCOUNT_ACTIVATED",
      module: "AUTH",
      entityType: "User",
      entityId: user._id,
      description: `Shopkeeper account activated for shop "${shop.shopName}"`,
      metadata: {
        role: ROLES.SHOPKEEPER,
        linkedShopId: shop._id,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    return serializeUser(updatedUser);
  });
};
