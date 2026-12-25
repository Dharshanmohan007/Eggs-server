import { Router } from "express";
import { ADMIN_ROLES } from "../constants/auth.js";
import { getItemPriceHistoryController } from "../controllers/catalogController.js";
import {
  addInventoryStock,
  adjustInventoryStock,
  createInventoryItem,
  getInventoryDetail,
  getInventoryList,
  getInventoryMovements,
  patchInventoryMetadata,
} from "../controllers/inventoryController.js";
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
import { listPriceHistoryQuerySchema } from "../validators/catalogValidators.js";
import {
  adjustStockSchema,
  createInventoryItemSchema,
  inventoryIdParamSchema,
  listInventoryQuerySchema,
  listMovementsQuerySchema,
  stockInSchema,
  updateInventoryMetadataSchema,
} from "../validators/inventoryValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated, authorizeRoles(...ADMIN_ROLES));

router.get("/", validateQuery(listInventoryQuerySchema), getInventoryList);
router.post("/", validateBody(createInventoryItemSchema), createInventoryItem);
router.get("/:id", validateParams(inventoryIdParamSchema), getInventoryDetail);
router.patch(
  "/:id",
  validateParams(inventoryIdParamSchema),
  validateBody(updateInventoryMetadataSchema),
  patchInventoryMetadata
);
router.post(
  "/:id/stock-in",
  validateParams(inventoryIdParamSchema),
  validateBody(stockInSchema),
  addInventoryStock
);
router.post(
  "/:id/adjust",
  validateParams(inventoryIdParamSchema),
  validateBody(adjustStockSchema),
  adjustInventoryStock
);
router.get(
  "/:id/movements",
  validateParams(inventoryIdParamSchema),
  validateQuery(listMovementsQuerySchema),
  getInventoryMovements
);
router.get(
  "/:id/price-history",
  validateParams(inventoryIdParamSchema),
  validateQuery(listPriceHistoryQuerySchema),
  getItemPriceHistoryController
);

export default router;
