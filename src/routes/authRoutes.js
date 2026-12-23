import { Router } from "express";
import { ROLES } from "../constants/auth.js";
import {
  changePassword,
  createInvitation,
  forgotPassword,
  getCsrfToken,
  getMe,
  login,
  logout,
  refresh,
  resetPassword,
  signupAdmin,
  signupDelivery,
} from "../controllers/authController.js";
import {
  authenticate,
  authorizeRoles,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import {
  loginRateLimiter,
  passwordResetRateLimiter,
  signupRateLimiter,
} from "../middleware/rateLimiter.js";
import { validateBody } from "../middleware/validate.js";
import {
  adminSignupSchema,
  changePasswordSchema,
  createAdminInvitationSchema,
  deliverySignupSchema,
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
} from "../validators/authValidators.js";

const router = Router();

router.get("/csrf", getCsrfToken);
router.post("/login", loginRateLimiter, validateBody(loginSchema), login);
router.post(
  "/signup/delivery",
  signupRateLimiter,
  validateBody(deliverySignupSchema),
  signupDelivery
);
router.post(
  "/signup/admin",
  signupRateLimiter,
  validateBody(adminSignupSchema),
  signupAdmin
);
router.post(
  "/invitations/admin",
  authenticate,
  requirePasswordUpdated,
  authorizeRoles(ROLES.SUPER_ADMIN),
  validateBody(createAdminInvitationSchema),
  createInvitation
);
router.post("/refresh", refresh);
router.post("/logout", logout);
router.get("/me", authenticate, getMe);
router.post(
  "/change-password",
  authenticate,
  validateBody(changePasswordSchema),
  changePassword
);
router.post(
  "/forgot-password",
  passwordResetRateLimiter,
  validateBody(forgotPasswordSchema),
  forgotPassword
);
router.post(
  "/reset-password",
  passwordResetRateLimiter,
  validateBody(resetPasswordSchema),
  resetPassword
);

export default router;
