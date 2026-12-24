import {
  closeDelivery,
  confirmWarehouseInspection,
  getDeliveryReturnOverview,
  listWarehouseReturns,
  resubmitWarehouseReturn,
  returnWarehouseReturnForCorrection,
  submitWarehouseReturn,
} from "../services/returnClosureService.js";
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

export const getWarehouseReturnsController = asyncHandler(async (req, res) => {
  const result = await listWarehouseReturns(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Warehouse returns retrieved successfully",
    data: result.returns,
    pagination: result.pagination,
  });
});

export const getDeliveryReturnOverviewController = asyncHandler(
  async (req, res) => {
    const result = await getDeliveryReturnOverview({
      deliveryId: req.params.id,
      actingUser: req.user,
    });
    return sendSuccess(res, {
      message: "Delivery return overview retrieved successfully",
      data: result,
    });
  }
);

export const submitWarehouseReturnController = asyncHandler(
  async (req, res) => {
    const result = await submitWarehouseReturn({
      deliveryId: req.params.id,
      payload: req.body,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      statusCode: result.idempotentReplay ? 200 : 201,
      message: result.idempotentReplay
        ? "Warehouse return submission already recorded (idempotent replay)"
        : "Warehouse return declaration submitted for physical inspection",
      data: result,
    });
  }
);

export const resubmitWarehouseReturnController = asyncHandler(
  async (req, res) => {
    const result = await resubmitWarehouseReturn({
      deliveryId: req.params.id,
      payload: req.body,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      statusCode: 200,
      message: result.idempotentReplay
        ? "Warehouse return resubmission already recorded (idempotent replay)"
        : "Corrected warehouse return declaration resubmitted for inspection",
      data: result,
    });
  }
);

export const returnWarehouseForCorrectionController = asyncHandler(
  async (req, res) => {
    const result = await returnWarehouseReturnForCorrection({
      deliveryId: req.params.id,
      reason: req.body.reason,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      statusCode: 200,
      message: result.idempotentReplay
        ? "Correction request already recorded (idempotent replay)"
        : "Warehouse return returned for driver correction",
      data: result,
    });
  }
);

export const confirmWarehouseInspectionController = asyncHandler(
  async (req, res) => {
    const result = await confirmWarehouseInspection({
      deliveryId: req.params.id,
      payload: req.body,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      statusCode: 200,
      message: result.idempotentReplay
        ? "Warehouse inspection already confirmed (idempotent replay)"
        : "Warehouse physical inspection confirmed and inventory ledger updated",
      data: result,
    });
  }
);

export const closeDeliveryController = asyncHandler(async (req, res) => {
  const result = await closeDelivery({
    deliveryId: req.params.id,
    payload: req.body,
    idempotencyKey: extractIdempotencyKey(req),
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  if (result.idempotentReplay) {
    return sendSuccess(res, {
      statusCode: 200,
      message: "Delivery closure already recorded (idempotent replay)",
      data: result,
    });
  }

  return sendSuccess(res, {
    statusCode: 200,
    message: result.delivery?.creditClosure?.authorized
      ? "Delivery closed under approved credit arrangement"
      : "Delivery completed and closed successfully",
    data: result,
  });
});
