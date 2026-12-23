import { ACCOUNT_STATUSES, APPROVAL_STATUSES } from "../constants/auth.js";
import RefreshToken from "../models/RefreshToken.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";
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

  if (decoded.sid) {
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
