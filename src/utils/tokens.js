import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import env, { getAllowedOrigins } from "../config/env.js";
import { parseDurationMs } from "./duration.js";

export const ACCESS_COOKIE_NAME = "gve_access_token";
export const REFRESH_COOKIE_NAME = "gve_refresh_token";
export const CSRF_COOKIE_NAME = "gve_csrf";

export const hashToken = (rawToken) =>
  crypto.createHash("sha256").update(String(rawToken)).digest("hex");

export const generateOpaqueToken = (byteLength = 32) =>
  crypto.randomBytes(byteLength).toString("hex");

const getAccessSecret = () => {
  if (!env.JWT_ACCESS_SECRET) {
    throw new Error("JWT_ACCESS_SECRET is not configured");
  }
  return env.JWT_ACCESS_SECRET;
};

const getRefreshSecret = () => {
  if (!env.JWT_REFRESH_SECRET) {
    throw new Error("JWT_REFRESH_SECRET is not configured");
  }
  return env.JWT_REFRESH_SECRET;
};

export const signAccessToken = (user, familyId = null) =>
  jwt.sign(
    {
      sub: user._id.toString(),
      role: user.role,
      tv: user.tokenVersion ?? 0,
      ...(familyId ? { sid: familyId } : {}),
      type: "access",
    },
    getAccessSecret(),
    { expiresIn: env.JWT_ACCESS_EXPIRES_IN }
  );

export const signRefreshToken = ({ userId, familyId, jti, rememberMe }) => {
  const expiresIn = rememberMe
    ? env.JWT_REFRESH_REMEMBER_EXPIRES_IN
    : env.JWT_REFRESH_EXPIRES_IN;

  return jwt.sign(
    {
      sub: userId.toString(),
      familyId,
      jti,
      rememberMe: Boolean(rememberMe),
      type: "refresh",
    },
    getRefreshSecret(),
    { expiresIn }
  );
};

export const verifyAccessToken = (token) =>
  jwt.verify(token, getAccessSecret());

export const verifyAccessTokenIgnoringExpiration = (token) =>
  jwt.verify(token, getAccessSecret(), { ignoreExpiration: true });

export const verifyRefreshToken = (token) =>
  jwt.verify(token, getRefreshSecret());

const hasHttpsFrontendOrigin = (frontendUrl) =>
  getAllowedOrigins(frontendUrl).some((origin) =>
    origin.startsWith("https://")
  );

/**
 * Resolves the SameSite cookie policy, defaulting to `none` for HTTPS/production cross-origin deployments.
 */
export const resolveSameSitePolicy = (targetEnv = env) => {
  if (targetEnv.COOKIE_SAME_SITE) {
    return targetEnv.COOKIE_SAME_SITE;
  }
  if (
    targetEnv.NODE_ENV !== "test" &&
    targetEnv.COOKIE_SECURE !== "false" &&
    (targetEnv.NODE_ENV === "production" ||
      hasHttpsFrontendOrigin(targetEnv.FRONTEND_URL))
  ) {
    return "none";
  }
  return "lax";
};

/**
 * Determines whether auth and CSRF cookies require the `Secure` attribute.
 */
export const isCookieSecure = (targetEnv = env) => {
  if (resolveSameSitePolicy(targetEnv) === "none") return true;
  if (targetEnv.COOKIE_SECURE === "true") return true;
  if (targetEnv.COOKIE_SECURE === "false") return false;
  return targetEnv.NODE_ENV === "production";
};

export const buildCookieOptions = ({ maxAgeMs, path = "/" } = {}) => ({
  httpOnly: true,
  secure: isCookieSecure(),
  sameSite: resolveSameSitePolicy(),
  path,
  ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
});

export const setAuthCookies = (
  res,
  { accessToken, refreshToken, rememberMe = false }
) => {
  const accessMaxAgeMs = parseDurationMs(
    env.JWT_ACCESS_EXPIRES_IN,
    15 * 60 * 1000
  );
  const refreshMaxAgeMs = parseDurationMs(
    rememberMe ? env.JWT_REFRESH_REMEMBER_EXPIRES_IN : env.JWT_REFRESH_EXPIRES_IN,
    7 * 24 * 60 * 60 * 1000
  );

  res.cookie(
    ACCESS_COOKIE_NAME,
    accessToken,
    buildCookieOptions({ maxAgeMs: accessMaxAgeMs, path: "/" })
  );

  res.cookie(
    REFRESH_COOKIE_NAME,
    refreshToken,
    buildCookieOptions({ maxAgeMs: refreshMaxAgeMs, path: "/api/auth" })
  );
};

export const issueCsrfToken = (res, existingToken = null) => {
  const csrfToken = existingToken || generateOpaqueToken(24);
  res.cookie(
    CSRF_COOKIE_NAME,
    csrfToken,
    buildCookieOptions({
      maxAgeMs: 30 * 24 * 60 * 60 * 1000,
      path: "/",
    })
  );
  res.setHeader("X-CSRF-Token", csrfToken);
  return csrfToken;
};

export const clearAuthCookies = (res) => {
  res.clearCookie(ACCESS_COOKIE_NAME, buildCookieOptions({ path: "/" }));
  res.clearCookie(
    REFRESH_COOKIE_NAME,
    buildCookieOptions({ path: "/api/auth" })
  );
  res.clearCookie(CSRF_COOKIE_NAME, buildCookieOptions({ path: "/" }));
};
