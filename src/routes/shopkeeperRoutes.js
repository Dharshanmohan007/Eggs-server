import { Router } from "express";
import { ROLES } from "../constants/auth.js";
import {
  getShopkeeperDashboard,
  getShopkeeperProfile,
} from "../controllers/shopkeeperController.js";
import {
  authenticate,
  authorizeRoles,
  requireLinkedShopkeeper,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import { validateQuery } from "../middleware/validate.js";
import { shopkeeperDashboardQuerySchema } from "../validators/shopkeeperValidators.js";

const router = Router();

router.use(
  authenticate,
  requirePasswordUpdated,
  authorizeRoles(ROLES.SHOPKEEPER),
  requireLinkedShopkeeper
);

router.get("/profile", getShopkeeperProfile);
router.get(
  "/dashboard",
  validateQuery(shopkeeperDashboardQuerySchema),
  getShopkeeperDashboard
);

export default router;
