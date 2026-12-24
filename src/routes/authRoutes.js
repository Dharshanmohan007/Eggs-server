import { Router } from "express";
import {
  activateAccount,
  changePassword,
  forgotPassword,
  getCsrfToken,
  getMe,
  login,
  logout,
  refresh,
  resetPassword,
  signupAdmin,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import {
  loginRateLimiter,
  passwordResetRateLimiter,
  signupRateLimiter,
} from "../middleware/rateLimiter.js";
import { validateBody } from "../middleware/validate.js";
import {
  activateAccountSchema,
  adminRegisterSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
} from "../validators/authValidators.js";

const router = Router();

router.get("/csrf", getCsrfToken);
router.post("/login", loginRateLimiter, validateBody(loginSchema), login);
router.post(
  "/signup/admin",
  signupRateLimiter,
  validateBody(adminRegisterSchema),
  signupAdmin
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
router.post(
  "/activate-account",
  passwordResetRateLimiter,
  validateBody(activateAccountSchema),
  activateAccount
);

export default router;
