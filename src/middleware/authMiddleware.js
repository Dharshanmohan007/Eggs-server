import { ACCOUNT_STATUSES, APPROVAL_STATUSES, ROLES } from "../constants/auth.js";
import RefreshToken from "../models/RefreshToken.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";
import logger from "../utils/logger.js";
import { ACCESS_COOKIE_NAME, verifyAccessToken } from "../utils/tokens.js";

export const authenticate = asyncHandler(async (req, _res, next) => {
  const token = req.cookies?.[ACCESS_COOKIE_NAME];

  if (!token) {
    throw AppError.unauthorized("Authentication required", "UNAUTHORIZED");
  }

  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch {
    throw AppError.unauthorized(
      "Session expired or invalid",
      "INVALID_ACCESS_TOKEN"
    );
  }

  if (decoded?.type !== "access" || !decoded?.sub) {
    throw AppError.unauthorized("Invalid token payload", "INVALID_ACCESS_TOKEN");
  }

  const user = await User.findById(decoded.sub);
  if (!user) {
    throw AppError.unauthorized("User account not found", "UNAUTHORIZED");
  }

  if (decoded.tv !== user.tokenVersion) {
    throw AppError.unauthorized(
      "Session has been invalidated. Please sign in again.",
      "TOKEN_INVALIDATED"
    );
  }

  if (typeof decoded.sid !== "string" || !decoded.sid.trim()) {
    throw AppError.unauthorized(
      "Session identifier missing or invalid. Please sign in again.",
      "INVALID_ACCESS_TOKEN"
    );
  }

  const activeSession = await RefreshToken.exists({
    familyId: decoded.sid,
    user: user._id,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });

  if (!activeSession) {
    throw AppError.unauthorized(
      "Session has been revoked. Please sign in again.",
      "SESSION_REVOKED"
    );
  }

  if (user.accountStatus === ACCOUNT_STATUSES.PENDING_APPROVAL) {
    throw AppError.forbidden(
      "Your account is pending administrator approval.",
      "ACCOUNT_PENDING_APPROVAL"
    );
  }

  if (user.accountStatus === ACCOUNT_STATUSES.SUSPENDED) {
    throw AppError.forbidden(
      "Your account has been suspended.",
      "ACCOUNT_SUSPENDED"
    );
  }

  if (
    user.accountStatus !== ACCOUNT_STATUSES.ACTIVE ||
    user.approvalStatus !== APPROVAL_STATUSES.APPROVED
  ) {
    throw AppError.forbidden(
      "Account is not active.",
      "ACCOUNT_INACTIVE"
    );
  }

  if (user.activationPending) {
    throw AppError.forbidden(
      "Account activation is required before accessing the portal.",
      "ACCOUNT_ACTIVATION_REQUIRED"
    );
  }

  req.user = user;
  next();
});

export const authorizeRoles =
  (...allowedRoles) =>
  (req, _res, next) => {
    if (!req.user) {
      return next(AppError.unauthorized("Authentication required"));
    }

    if (!allowedRoles.includes(req.user.role)) {
      logger.warn(
        {
          event: "AUTHORIZATION_DENIED",
          userId: req.user._id?.toString(),
          role: req.user.role,
          allowedRoles,
          method: req.method,
          path: req.originalUrl,
          ip: req.ip || null,
        },
        "Blocked request lacking required role permission"
      );
      return next(
        AppError.forbidden(
          "You do not have permission to perform this action",
          "FORBIDDEN"
        )
      );
    }

    return next();
  };

export const requirePasswordUpdated = (req, _res, next) => {
  if (req.user?.mustChangePassword) {
    return next(
      AppError.forbidden(
        "Password change is required before accessing operations",
        "PASSWORD_CHANGE_REQUIRED"
      )
    );
  }

  return next();
};

export const requireLinkedShopkeeper = asyncHandler(async (req, _res, next) => {
  if (!req.user || req.user.role !== ROLES.SHOPKEEPER) {
    throw AppError.forbidden(
      "Only authorized shopkeeper accounts can access this resource",
      "FORBIDDEN"
    );
  }

  if (!req.user.linkedShop) {
    throw AppError.forbidden(
      "Your shopkeeper account is not linked to a shop.",
      "SHOPKEEPER_NOT_LINKED"
    );
  }

  const shop = await Shop.findById(req.user.linkedShop).lean();
  if (!shop) {
    throw AppError.forbidden(
      "Linked shop record was not found.",
      "LINKED_SHOP_NOT_FOUND"
    );
  }

  if (
    !shop.ownerUser ||
    shop.ownerUser.toString() !== req.user._id.toString()
  ) {
    throw AppError.forbidden(
      "Shop ownership linkage is invalid or has been revoked.",
      "SHOP_OWNERSHIP_MISMATCH"
    );
  }

  req.linkedShop = shop;
  next();
});

export const requireActiveLinkedShop = (req, _res, next) => {
  if (!req.linkedShop) {
    return next(
      AppError.forbidden(
        "Shop ownership verification is required.",
        "SHOPKEEPER_NOT_LINKED"
      )
    );
  }

  if (req.linkedShop.status !== SHOP_STATUSES.ACTIVE) {
    return next(
      AppError.forbidden(
        "This shop is currently INACTIVE. Active business operations are disabled while historical records remain read-only.",
        "SHOP_INACTIVE"
      )
    );
  }

  return next();
};
