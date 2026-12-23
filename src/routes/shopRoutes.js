import { Router } from "express";
import { ADMIN_ROLES } from "../constants/auth.js";
import {
  changeShopStatus,
  editShop,
  getShopDetail,
  getShops,
  registerShop,
} from "../controllers/shopController.js";
import {
  authenticate,
  authorizeRoles,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../middleware/validate.js";
import {
  createShopSchema,
  listShopsQuerySchema,
  shopIdParamSchema,
  updateShopSchema,
  updateShopStatusSchema,
} from "../validators/shopValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated, authorizeRoles(...ADMIN_ROLES));

router.get("/", validateQuery(listShopsQuerySchema), getShops);
router.post("/", validateBody(createShopSchema), registerShop);
router.get("/:id", validateParams(shopIdParamSchema), getShopDetail);
router.patch(
  "/:id",
  validateParams(shopIdParamSchema),
  validateBody(updateShopSchema),
  editShop
);
router.patch(
  "/:id/status",
  validateParams(shopIdParamSchema),
  validateBody(updateShopStatusSchema),
  changeShopStatus
);

export default router;
