import {
  changeUserPassword,
  createAdminInvitation,
  loginUser,
  logoutSession,
  refreshUserSession,
  requestPasswordReset,
  resetPasswordWithToken,
  serializeUser,
  signupAdminWithInvitation,
  signupDeliveryPersonnel,
} from "../services/authService.js";
import { sendCreated, sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";
import {
  ACCESS_COOKIE_NAME,
  clearAuthCookies,
  CSRF_COOKIE_NAME,
  issueCsrfToken,
  REFRESH_COOKIE_NAME,
  setAuthCookies,
} from "../utils/tokens.js";

const getClientMeta = (req) => ({
  ipAddress: req.ip || null,
  userAgent: req.get("user-agent") || null,
});

export const getCsrfToken = asyncHandler(async (req, res) => {
  const csrfToken = issueCsrfToken(res, req.cookies?.[CSRF_COOKIE_NAME]);
  return sendSuccess(res, {
    message: "CSRF token issued",
    data: { csrfToken },
  });
});

export const login = asyncHandler(async (req, res) => {
  const { ipAddress, userAgent } = getClientMeta(req);
  const result = await loginUser({
    ...req.body,
    ipAddress,
    userAgent,
  });

  setAuthCookies(res, {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    rememberMe: result.rememberMe,
  });
  issueCsrfToken(res);

  return sendSuccess(res, {
    message: "Signed in successfully",
    data: { user: result.user },
  });
});

export const signupDelivery = asyncHandler(async (req, res) => {
  const { ipAddress } = getClientMeta(req);
  const user = await signupDeliveryPersonnel({
    ...req.body,
    ipAddress,
  });

  return sendCreated(res, {
    message:
      "Registration submitted. Your account is pending administrator approval.",
    data: { user },
  });
});

export const createInvitation = asyncHandler(async (req, res) => {
  const { ipAddress } = getClientMeta(req);
  const invitation = await createAdminInvitation({
    ...req.body,
    invitedByUser: req.user,
    ipAddress,
  });

  return sendCreated(res, {
    message: "Administrator invitation created",
    data: { invitation },
  });
});

export const signupAdmin = asyncHandler(async (req, res) => {
  const { ipAddress } = getClientMeta(req);
  const user = await signupAdminWithInvitation({
    ...req.body,
    ipAddress,
  });

  return sendCreated(res, {
    message:
      "Admin registration submitted and awaiting SUPER_ADMIN approval.",
    data: { user },
  });
});

export const refresh = asyncHandler(async (req, res) => {
  const { ipAddress, userAgent } = getClientMeta(req);
  const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];

  try {
    const result = await refreshUserSession({
      rawRefreshToken,
      ipAddress,
      userAgent,
    });

    setAuthCookies(res, {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      rememberMe: result.rememberMe,
    });
    issueCsrfToken(res);

    return sendSuccess(res, {
      message: "Session refreshed",
      data: { user: result.user },
    });
  } catch (error) {
    clearAuthCookies(res);
    throw error;
  }
});

export const logout = asyncHandler(async (req, res) => {
  const { ipAddress } = getClientMeta(req);
  const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
  const rawAccessToken = req.cookies?.[ACCESS_COOKIE_NAME];

  await logoutSession({
    rawRefreshToken,
    rawAccessToken,
    userId: req.user?._id || null,
    ipAddress,
  });

  clearAuthCookies(res);

  return sendSuccess(res, {
    message: "Logged out successfully",
  });
});

export const getMe = asyncHandler(async (req, res) => {
  issueCsrfToken(res, req.cookies?.[CSRF_COOKIE_NAME]);
  return sendSuccess(res, {
    message: "Authenticated user retrieved",
    data: { user: serializeUser(req.user) },
  });
});

export const changePassword = asyncHandler(async (req, res) => {
  const { ipAddress, userAgent } = getClientMeta(req);
  const result = await changeUserPassword({
    userId: req.user._id,
    currentPassword: req.body.currentPassword,
    newPassword: req.body.newPassword,
    ipAddress,
    userAgent,
  });

  setAuthCookies(res, {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    rememberMe: result.rememberMe,
  });
  issueCsrfToken(res);

  return sendSuccess(res, {
    message: "Password updated successfully",
    data: { user: result.user },
  });
});

export const forgotPassword = asyncHandler(async (req, res) => {
  const { ipAddress } = getClientMeta(req);
  await requestPasswordReset({
    email: req.body.email,
    ipAddress,
  });

  return sendSuccess(res, {
    message:
      "If an eligible account matches that email, password reset instructions have been prepared.",
  });
});

export const resetPassword = asyncHandler(async (req, res) => {
  const { ipAddress } = getClientMeta(req);
  await resetPasswordWithToken({
    token: req.body.token,
    newPassword: req.body.password,
    ipAddress,
  });

  clearAuthCookies(res);

  return sendSuccess(res, {
    message: "Password has been reset successfully. You may now sign in.",
  });
});
