import {
  approvePaymentRecord,
  getAuthorizedPaymentEvidenceBinary,
  getDeliveryPaymentsOverview,
  getPaymentRecordDetail,
  listPaymentRecords,
  rejectPaymentRecord,
  submitDeliveryPayment,
} from "../services/paymentService.js";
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

export const getPaymentsListController = asyncHandler(async (req, res) => {
  const result = await listPaymentRecords(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Payment records retrieved successfully",
    data: result.payments,
    pagination: result.pagination,
  });
});

export const getPaymentDetailController = asyncHandler(async (req, res) => {
  const result = await getPaymentRecordDetail({
    paymentId: req.params.paymentId,
    actingUser: req.user,
  });
  return sendSuccess(res, {
    message: "Payment record retrieved successfully",
    data: result,
  });
});

export const getPaymentEvidenceController = asyncHandler(async (req, res) => {
  const result = await getAuthorizedPaymentEvidenceBinary({
    paymentId: req.params.paymentId,
    actingUser: req.user,
  });

  res.setHeader("Content-Type", result.mimeType);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(200).send(result.buffer);
});

export const getDeliveryPaymentsOverviewController = asyncHandler(
  async (req, res) => {
    const result = await getDeliveryPaymentsOverview({
      deliveryId: req.params.id,
      actingUser: req.user,
    });
    return sendSuccess(res, {
      message: "Delivery payment overview retrieved successfully",
      data: result,
    });
  }
);

export const submitDeliveryPaymentController = asyncHandler(
  async (req, res) => {
    const result = await submitDeliveryPayment({
      deliveryId: req.params.id,
      payload: req.body,
      file: req.file || null,
      idempotencyKey: extractIdempotencyKey(req),
      actingUser: req.user,
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      statusCode: result.idempotentReplay ? 200 : 201,
      message: result.idempotentReplay
        ? "Payment submission already recorded (idempotent replay)"
        : "Payment submitted for administrator verification",
      data: result,
    });
  }
);

export const verifyPaymentController = asyncHandler(async (req, res) => {
  const result = await approvePaymentRecord({
    paymentId: req.params.paymentId,
    notes: req.body?.notes || "",
    idempotencyKey: extractIdempotencyKey(req),
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: result.idempotentReplay
      ? "Payment verification already recorded (idempotent replay)"
      : "Payment verified and delivery balance updated",
    data: result,
  });
});

export const rejectPaymentController = asyncHandler(async (req, res) => {
  const result = await rejectPaymentRecord({
    paymentId: req.params.paymentId,
    reason: req.body.reason,
    idempotencyKey: extractIdempotencyKey(req),
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: result.idempotentReplay
      ? "Payment rejection already recorded (idempotent replay)"
      : "Payment rejected and headroom released",
    data: result,
  });
});
