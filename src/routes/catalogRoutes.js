import { Router } from "express";
import { ADMIN_ROLES } from "../constants/auth.js";
import {
  createCategoryController,
  deleteShopCatalogOverrideController,
  getAdminCatalogItemsController,
  getCategoriesController,
  getCategoryDetailController,
  getItemPriceHistoryController,
  getShopCatalogOverridesController,
  updateCatalogItemConfigController,
  updateCatalogItemPriceController,
  updateCategoryController,
  upsertShopCatalogOverrideController,
} from "../controllers/catalogController.js";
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
  catalogItemIdParamSchema,
  categoryIdParamSchema,
  createCategorySchema,
  deleteShopCatalogOverrideSchema,
  listAdminCatalogItemsQuerySchema,
  listCategoriesQuerySchema,
  listPriceHistoryQuerySchema,
  shopOverrideParamsSchema,
  shopOverrideShopParamSchema,
  updateCatalogItemConfigSchema,
  updateCatalogPriceSchema,
  updateCategorySchema,
  upsertShopCatalogOverrideSchema,
} from "../validators/catalogValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated, authorizeRoles(...ADMIN_ROLES));

// Category management
router.get(
  "/categories",
  validateQuery(listCategoriesQuerySchema),
  getCategoriesController
);
router.post(
  "/categories",
  validateBody(createCategorySchema),
  createCategoryController
);
router.get(
  "/categories/:id",
  validateParams(categoryIdParamSchema),
  getCategoryDetailController
);
router.patch(
  "/categories/:id",
  validateParams(categoryIdParamSchema),
  validateBody(updateCategorySchema),
  updateCategoryController
);

// Catalog configuration & pricing
router.get(
  "/items",
  validateQuery(listAdminCatalogItemsQuerySchema),
  getAdminCatalogItemsController
);
router.patch(
  "/items/:id/config",
  validateParams(catalogItemIdParamSchema),
  validateBody(updateCatalogItemConfigSchema),
  updateCatalogItemConfigController
);
router.patch(
  "/items/:id/price",
  validateParams(catalogItemIdParamSchema),
  validateBody(updateCatalogPriceSchema),
  updateCatalogItemPriceController
);
router.get(
  "/items/:id/price-history",
  validateParams(catalogItemIdParamSchema),
  validateQuery(listPriceHistoryQuerySchema),
  getItemPriceHistoryController
);

// Shop-specific visibility & contract price overrides
router.get(
  "/shops/:shopId/overrides",
  validateParams(shopOverrideShopParamSchema),
  getShopCatalogOverridesController
);
router.put(
  "/shops/:shopId/overrides/:itemId",
  validateParams(shopOverrideParamsSchema),
  validateBody(upsertShopCatalogOverrideSchema),
  upsertShopCatalogOverrideController
);
router.delete(
  "/shops/:shopId/overrides/:itemId",
  validateParams(shopOverrideParamsSchema),
  validateBody(deleteShopCatalogOverrideSchema),
  deleteShopCatalogOverrideController
);

export default router;
