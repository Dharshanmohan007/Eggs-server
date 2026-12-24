import { Router } from "express";
import { ADMIN_ROLES } from "../constants/auth.js";
import {
  exportReportController,
  getDashboardAnalyticsController,
  getDeliveriesReportController,
  getInventoryMovementsReportController,
  getInventoryReportController,
  getPaymentReconciliationReportController,
  getPaymentsReportController,
  getPersonnelPerformanceReportController,
  getReceivablesReportController,
  getReturnsDiscrepancyReportController,
  getSalesReportController,
  getShopPerformanceReportController,
} from "../controllers/reportController.js";
import {
  authenticate,
  authorizeRoles,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import { validateParams, validateQuery } from "../middleware/validate.js";
import {
  dashboardReportQuerySchema,
  deliveriesReportQuerySchema,
  exportParamsSchema,
  exportQuerySchema,
  inventoryMovementsReportQuerySchema,
  inventoryReportQuerySchema,
  paymentReconciliationQuerySchema,
  paymentsReportQuerySchema,
  personnelPerformanceQuerySchema,
  receivablesReportQuerySchema,
  returnsDiscrepancyReportQuerySchema,
  salesReportQuerySchema,
  shopPerformanceQuerySchema,
} from "../validators/reportValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated, authorizeRoles(...ADMIN_ROLES));

router.get(
  "/dashboard",
  validateQuery(dashboardReportQuerySchema),
  getDashboardAnalyticsController
);

router.get(
  "/deliveries",
  validateQuery(deliveriesReportQuerySchema),
  getDeliveriesReportController
);

router.get(
  "/sales",
  validateQuery(salesReportQuerySchema),
  getSalesReportController
);

router.get(
  "/payments",
  validateQuery(paymentsReportQuerySchema),
  getPaymentsReportController
);

router.get(
  "/receivables",
  validateQuery(receivablesReportQuerySchema),
  getReceivablesReportController
);

router.get(
  "/payment-reconciliation",
  validateQuery(paymentReconciliationQuerySchema),
  getPaymentReconciliationReportController
);

router.get(
  "/inventory",
  validateQuery(inventoryReportQuerySchema),
  getInventoryReportController
);

router.get(
  "/inventory-movements",
  validateQuery(inventoryMovementsReportQuerySchema),
  getInventoryMovementsReportController
);

router.get(
  "/returns",
  validateQuery(returnsDiscrepancyReportQuerySchema),
  getReturnsDiscrepancyReportController
);

router.get(
  "/discrepancies",
  validateQuery(returnsDiscrepancyReportQuerySchema),
  getReturnsDiscrepancyReportController
);

router.get(
  "/shops",
  validateQuery(shopPerformanceQuerySchema),
  getShopPerformanceReportController
);

router.get(
  "/delivery-personnel",
  validateQuery(personnelPerformanceQuerySchema),
  getPersonnelPerformanceReportController
);

router.get(
  "/export/:reportType",
  validateParams(exportParamsSchema),
  validateQuery(exportQuerySchema),
  exportReportController
);

export default router;
