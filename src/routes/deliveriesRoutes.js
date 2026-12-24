import { Router } from "express";
import { ADMIN_ROLES, ROLES } from "../constants/auth.js";
import {
  acceptAssignment,
  cancelDeliveryController,
  createDelivery,
  dispatchDeliveryController,
  expireOverdueDeliveriesController,
  expireSingleDeliveryController,
  getAvailablePersonnel,
  getDeliveries,
  getDeliveryDetail,
  getMyDeliveries,
  reachedShopController,
  reassignDeliveryController,
  rejectAssignment,
  startJourneyController,
} from "../controllers/deliveryController.js";
import {
  getDeliveryPaymentsOverviewController,
  getPaymentDetailController,
  getPaymentEvidenceController,
  getPaymentsListController,
  rejectPaymentController,
  submitDeliveryPaymentController,
  verifyPaymentController,
} from "../controllers/paymentController.js";
import {
  approveReconciliationController,
  getDeliveryReconciliationController,
  getReconciliationsController,
  rejectReconciliationController,
  resubmitReconciliationController,
  returnReconciliationController,
  submitReconciliationController,
} from "../controllers/reconciliationController.js";
import {
  closeDeliveryController,
  confirmWarehouseInspectionController,
  getDeliveryReturnOverviewController,
  getWarehouseReturnsController,
  resubmitWarehouseReturnController,
  returnWarehouseForCorrectionController,
  submitWarehouseReturnController,
} from "../controllers/returnClosureController.js";
import {
  authenticate,
  authorizeRoles,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import { optionalPaymentEvidenceUpload } from "../middleware/uploadMiddleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../middleware/validate.js";
import {
  cancelDeliverySchema,
  createDeliverySchema,
  deliveryIdParamSchema,
  dispatchDeliverySchema,
  driverProgressActionSchema,
  listAvailablePersonnelQuerySchema,
  listDeliveriesQuerySchema,
  listMyDeliveriesQuerySchema,
  reassignDeliverySchema,
  rejectDeliverySchema,
} from "../validators/deliveryValidators.js";
import {
  listPaymentsQuerySchema,
  paymentIdParamSchema,
  rejectPaymentSchema,
  submitPaymentSchema,
  verifyPaymentSchema,
} from "../validators/paymentValidators.js";
import {
  approveReconciliationSchema,
  listReconciliationsQuerySchema,
  reconciliationReasonSchema,
  submitReconciliationSchema,
} from "../validators/reconciliationValidators.js";
import {
  closeDeliverySchema,
  inspectWarehouseReturnSchema,
  listWarehouseReturnsQuerySchema,
  returnForCorrectionSchema,
  submitReturnSchema,
} from "../validators/returnClosureValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated);

router.get(
  "/available-personnel",
  authorizeRoles(...ADMIN_ROLES),
  validateQuery(listAvailablePersonnelQuerySchema),
  getAvailablePersonnel
);

router.get(
  "/my",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateQuery(listMyDeliveriesQuerySchema),
  getMyDeliveries
);

router.get(
  "/reconciliations",
  authorizeRoles(...ADMIN_ROLES),
  validateQuery(listReconciliationsQuerySchema),
  getReconciliationsController
);

router.get(
  "/returns",
  authorizeRoles(...ADMIN_ROLES),
  validateQuery(listWarehouseReturnsQuerySchema),
  getWarehouseReturnsController
);

router.get(
  "/payments",
  authorizeRoles(...ADMIN_ROLES),
  validateQuery(listPaymentsQuerySchema),
  getPaymentsListController
);

router.get(
  "/payments/:paymentId",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(paymentIdParamSchema),
  getPaymentDetailController
);

router.get(
  "/payments/:paymentId/evidence",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(paymentIdParamSchema),
  getPaymentEvidenceController
);

router.post(
  "/payments/:paymentId/verify",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(paymentIdParamSchema),
  validateBody(verifyPaymentSchema),
  verifyPaymentController
);

router.post(
  "/payments/:paymentId/reject",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(paymentIdParamSchema),
  validateBody(rejectPaymentSchema),
  rejectPaymentController
);

router.post(
  "/expire-overdue",
  authorizeRoles(...ADMIN_ROLES),
  expireOverdueDeliveriesController
);

router.get(
  "/",
  authorizeRoles(...ADMIN_ROLES),
  validateQuery(listDeliveriesQuerySchema),
  getDeliveries
);

router.post(
  "/",
  authorizeRoles(...ADMIN_ROLES),
  validateBody(createDeliverySchema),
  createDelivery
);

router.get(
  "/:id",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  getDeliveryDetail
);

router.post(
  "/:id/accept",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  acceptAssignment
);

router.post(
  "/:id/reject",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(rejectDeliverySchema),
  rejectAssignment
);

router.post(
  "/:id/reassign",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(reassignDeliverySchema),
  reassignDeliveryController
);

router.post(
  "/:id/cancel",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(cancelDeliverySchema),
  cancelDeliveryController
);

router.post(
  "/:id/expire",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  expireSingleDeliveryController
);

router.post(
  "/:id/dispatch",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(dispatchDeliverySchema),
  dispatchDeliveryController
);

router.post(
  "/:id/start",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(driverProgressActionSchema),
  startJourneyController
);

router.post(
  "/:id/reached-shop",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(driverProgressActionSchema),
  reachedShopController
);

router.get(
  "/:id/reconciliation",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  getDeliveryReconciliationController
);

router.post(
  "/:id/reconciliation",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(submitReconciliationSchema),
  submitReconciliationController
);

router.post(
  "/:id/reconciliation/resubmit",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(submitReconciliationSchema),
  resubmitReconciliationController
);

router.post(
  "/:id/reconciliation/approve",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(approveReconciliationSchema),
  approveReconciliationController
);

router.post(
  "/:id/reconciliation/return-for-correction",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(reconciliationReasonSchema),
  returnReconciliationController
);

router.post(
  "/:id/reconciliation/reject",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(reconciliationReasonSchema),
  rejectReconciliationController
);

router.get(
  "/:id/payments",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  getDeliveryPaymentsOverviewController
);

router.post(
  "/:id/payments",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  optionalPaymentEvidenceUpload,
  validateBody(submitPaymentSchema),
  submitDeliveryPaymentController
);

router.get(
  "/:id/return",
  authorizeRoles(...ADMIN_ROLES, ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  getDeliveryReturnOverviewController
);

router.post(
  "/:id/return",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(submitReturnSchema),
  submitWarehouseReturnController
);

router.post(
  "/:id/return/resubmit",
  authorizeRoles(ROLES.DELIVERY_PERSONNEL),
  validateParams(deliveryIdParamSchema),
  validateBody(submitReturnSchema),
  resubmitWarehouseReturnController
);

router.post(
  "/:id/return/inspect",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(inspectWarehouseReturnSchema),
  confirmWarehouseInspectionController
);

router.post(
  "/:id/return/return-for-correction",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(returnForCorrectionSchema),
  returnWarehouseForCorrectionController
);

router.post(
  "/:id/close",
  authorizeRoles(...ADMIN_ROLES),
  validateParams(deliveryIdParamSchema),
  validateBody(closeDeliverySchema),
  closeDeliveryController
);

export default router;
