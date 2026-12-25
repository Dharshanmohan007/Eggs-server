import { Router } from "express";
import { ROLES } from "../constants/auth.js";
import {
  addCartItemController,
  clearCartController,
  getCartController,
  removeCartItemController,
  updateCartItemController,
} from "../controllers/cartController.js";
import {
  getShopkeeperCatalogController,
  getShopkeeperCatalogItemController,
} from "../controllers/catalogController.js";
import {
  cancelShopkeeperOrderController,
  checkoutCartController,
  getShopkeeperOrderByIdController,
  getShopkeeperOrdersController,
} from "../controllers/orderController.js";
import {
  getShopkeeperDashboard,
  getShopkeeperProfile,
} from "../controllers/shopkeeperController.js";
import {
  authenticate,
  authorizeRoles,
  requireActiveLinkedShop,
  requireLinkedShopkeeper,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../middleware/validate.js";
import {
  addCartItemSchema,
  cartItemIdParamSchema,
  updateCartItemSchema,
} from "../validators/cartValidators.js";
import {
  shopkeeperCatalogItemParamSchema,
  shopkeeperCatalogQuerySchema,
} from "../validators/catalogValidators.js";
import {
  cancelOrderSchema,
  checkoutCartSchema,
  orderIdParamSchema,
  shopkeeperOrderListQuerySchema,
} from "../validators/orderValidators.js";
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
router.get(
  "/catalog",
  validateQuery(shopkeeperCatalogQuerySchema),
  getShopkeeperCatalogController
);
router.get(
  "/catalog/:itemId",
  validateParams(shopkeeperCatalogItemParamSchema),
  getShopkeeperCatalogItemController
);

// Cart APIs (mutations restricted to ACTIVE linked shops)
router.get("/cart", getCartController);
router.post(
  "/cart/items",
  requireActiveLinkedShop,
  validateBody(addCartItemSchema),
  addCartItemController
);
router.patch(
  "/cart/items/:itemId",
  requireActiveLinkedShop,
  validateParams(cartItemIdParamSchema),
  validateBody(updateCartItemSchema),
  updateCartItemController
);
router.delete(
  "/cart/items/:itemId",
  requireActiveLinkedShop,
  validateParams(cartItemIdParamSchema),
  removeCartItemController
);
router.delete("/cart", requireActiveLinkedShop, clearCartController);
router.post(
  "/cart/checkout",
  requireActiveLinkedShop,
  validateBody(checkoutCartSchema),
  checkoutCartController
);

// Shopkeeper Order APIs
router.get(
  "/orders",
  validateQuery(shopkeeperOrderListQuerySchema),
  getShopkeeperOrdersController
);
router.get(
  "/orders/:orderId",
  validateParams(orderIdParamSchema),
  getShopkeeperOrderByIdController
);
router.post(
  "/orders/:orderId/cancel",
  requireActiveLinkedShop,
  validateParams(orderIdParamSchema),
  validateBody(cancelOrderSchema),
  cancelShopkeeperOrderController
);

export default router;
