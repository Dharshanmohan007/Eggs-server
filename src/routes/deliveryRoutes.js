import { Router } from "express";
import { ROLES } from "../constants/auth.js";
import { getDeliveryProfile } from "../controllers/deliveryProfileController.js";
import {
  authenticate,
  authorizeRoles,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";

const router = Router();

router.use(
  authenticate,
  requirePasswordUpdated,
  authorizeRoles(ROLES.DELIVERY_PERSONNEL)
);

router.get("/profile", getDeliveryProfile);

export default router;
