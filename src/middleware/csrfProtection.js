import crypto from "node:crypto";
import env, { getAllowedOrigins } from "../config/env.js";
import AppError from "../utils/AppError.js";
import {
  ACCESS_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
} from "../utils/tokens.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const extractOriginFromHeader = (value) => {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

const constantTimeEqual = (a, b) => {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Enforces strict Origin/Referer validation and synchronized HttpOnly CSRF token checks
 * on state-changing requests so cookie authentication does not rely on CORS alone.
 */
export const csrfProtection = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  const allowedOrigins = getAllowedOrigins(env.FRONTEND_URL);
  const originHeader = req.get("origin");
  const refererOrigin = extractOriginFromHeader(req.get("referer"));
  const fetchSite = req.get("sec-fetch-site");

  if (originHeader) {
    if (!allowedOrigins.includes(originHeader)) {
      return next(
        AppError.forbidden(
          "Cross-origin state-changing request rejected",
          "CSRF_ORIGIN_MISMATCH"
        )
      );
    }
  } else if (refererOrigin) {
    if (!allowedOrigins.includes(refererOrigin)) {
      return next(
        AppError.forbidden(
          "Cross-origin referer rejected",
          "CSRF_ORIGIN_MISMATCH"
        )
      );
    }
  } else if (fetchSite === "cross-site") {
    return next(
      AppError.forbidden(
        "Cross-site request without trusted origin rejected",
        "CSRF_FORBIDDEN"
      )
    );
  }

  const hasAuthCookie = Boolean(
    req.cookies?.[ACCESS_COOKIE_NAME] || req.cookies?.[REFRESH_COOKIE_NAME]
  );
  const csrfCookie = req.cookies?.[CSRF_COOKIE_NAME];

  if (hasAuthCookie || csrfCookie) {
    const csrfHeader = req.get("x-csrf-token");

    if (!csrfCookie || !csrfHeader || !constantTimeEqual(csrfCookie, csrfHeader)) {
      return next(
        AppError.forbidden(
          "Invalid or missing CSRF verification token",
          "CSRF_TOKEN_INVALID"
        )
      );
    }
  }

  return next();
};
