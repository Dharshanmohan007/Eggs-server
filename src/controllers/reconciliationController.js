import {
  approveReconciliation,
  getReconciliationForDelivery,
  listReconciliations,
  rejectReconciliation,
  resubmitReconciliation,
  returnReconciliationForCorrection,
  submitReconciliation,
} from "../services/reconciliationService.js";
import { sendPaginated, sendSuccess } from "../utils/apiResponse.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";

const extractIdempotencyKey = (req) => {
  const headerKey = req.get("Idempotency-Key")?.trim() || null;
  if (headerKey && headerKey.length > 120) {
    throw AppError.badRequest(
      "Idempotency-Key header cannot exceed 120 characters",
      "INVALID_IDEMPOTENCY_KEY"
    );
  }
  return headerKey || req.body?.idempotencyKey || null;
};

export const getReconciliationsController = asyncHandler(async (req, res) => {
  const result = await listReconciliations(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Delivery reconciliations retrieved successfully",
    data: result.reconciliations,
    pagination: result.pagination,
  });
});

export const getDeliveryReconciliationController = asyncHandler(
  async (req, res) => {
    const result = await getReconciliationForDelivery({
      deliveryId: req.params.id,
      actingUser: req.user,
    });
    return sendSuccess(res, {
      message: "Delivery reconciliation details retrieved successfully",
      data: result,
    });
  }
);

export const submitReconciliationController = asyncHandler(
  async (req, res) => {
    const result = await submitReconciliation({
      deliveryId: req.params.id,
      payload: req.body,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      statusCode: result.idempotentReplay ? 200 : 201,
      message: result.idempotentReplay
        ? "Reconciliation submission already recorded (idempotent replay)"
        : "Delivery reconciliation submitted for administrator review",
      data: result,
    });
  }
);

export const resubmitReconciliationController = asyncHandler(
  async (req, res) => {
    const result = await resubmitReconciliation({
      deliveryId: req.params.id,
      payload: req.body,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: result.idempotentReplay
        ? "Reconciliation resubmission already recorded (idempotent replay)"
        : "Corrected delivery reconciliation resubmitted for review",
      data: result,
    });
  }
);

export const approveReconciliationController = asyncHandler(
  async (req, res) => {
    const result = await approveReconciliation({
      deliveryId: req.params.id,
      notes: req.body?.notes || "",
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: result.idempotentReplay
        ? "Reconciliation approval already recorded (idempotent replay)"
        : "Delivery reconciliation approved",
      data: result,
    });
  }
);

export const returnReconciliationController = asyncHandler(
  async (req, res) => {
    const result = await returnReconciliationForCorrection({
      deliveryId: req.params.id,
      reason: req.body.reason,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: result.idempotentReplay
        ? "Reconciliation return already recorded (idempotent replay)"
        : "Delivery reconciliation returned to driver for correction",
      data: result,
    });
  }
);

export const rejectReconciliationController = asyncHandler(
  async (req, res) => {
    const result = await rejectReconciliation({
      deliveryId: req.params.id,
      reason: req.body.reason,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: result.idempotentReplay
        ? "Reconciliation rejection already recorded (idempotent replay)"
        : "Delivery reconciliation rejected",
      data: result,
    });
  }
);
