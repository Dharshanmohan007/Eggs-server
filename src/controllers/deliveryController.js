import {
  acceptDeliveryAssignment,
  cancelDelivery,
  createDeliveryAndAssign,
  dispatchDelivery,
  expireDeliveryAssignmentById,
  expireOverdueAssignments,
  getDeliveryById,
  listAvailableDeliveryPersonnel,
  listDeliveries,
  listMyDeliveries,
  markReachedShop,
  reassignDelivery,
  rejectDeliveryAssignment,
  startDeliveryJourney,
} from "../services/deliveryService.js";
import {
  sendCreated,
  sendPaginated,
  sendSuccess,
} from "../utils/apiResponse.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getAvailablePersonnel = asyncHandler(async (req, res) => {
  const result = await listAvailableDeliveryPersonnel(
    req.validatedQuery || req.query
  );
  return sendPaginated(res, {
    message: "Available delivery personnel retrieved successfully",
    data: result.users,
    pagination: result.pagination,
  });
});

export const getDeliveries = asyncHandler(async (req, res) => {
  const result = await listDeliveries(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Deliveries retrieved successfully",
    data: result.deliveries,
    pagination: result.pagination,
  });
});

export const getMyDeliveries = asyncHandler(async (req, res) => {
  const query = req.validatedQuery || req.query;
  const result = await listMyDeliveries({
    driverUser: req.user,
    ...query,
  });
  return sendPaginated(res, {
    message: "Assigned deliveries retrieved successfully",
    data: result.deliveries,
    pagination: result.pagination,
  });
});

export const getDeliveryDetail = asyncHandler(async (req, res) => {
  const delivery = await getDeliveryById({
    deliveryId: req.params.id,
    actingUser: req.user,
  });
  return sendSuccess(res, {
    message: "Delivery retrieved successfully",
    data: { delivery },
  });
});

export const createDelivery = asyncHandler(async (req, res) => {
  const headerKey = req.get("Idempotency-Key")?.trim() || null;
  if (headerKey && headerKey.length > 120) {
    throw AppError.badRequest(
      "Idempotency-Key header cannot exceed 120 characters",
      "INVALID_IDEMPOTENCY_KEY"
    );
  }

  const delivery = await createDeliveryAndAssign({
    payload: req.body,
    actingUser: req.user,
    idempotencyKey: headerKey || req.body.idempotencyKey || null,
    ipAddress: req.ip || null,
  });

  return sendCreated(res, {
    message: "Delivery created and assigned successfully",
    data: { delivery },
  });
});

export const acceptAssignment = asyncHandler(async (req, res) => {
  const delivery = await acceptDeliveryAssignment({
    deliveryId: req.params.id,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });
  return sendSuccess(res, {
    message: "Delivery assignment accepted",
    data: { delivery },
  });
});

export const rejectAssignment = asyncHandler(async (req, res) => {
  const delivery = await rejectDeliveryAssignment({
    deliveryId: req.params.id,
    reason: req.body.reason,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });
  return sendSuccess(res, {
    message: delivery.sourceOrder
      ? "Delivery assignment rejected; reserved order inventory remains held for reassignment"
      : "Delivery assignment rejected and reserved inventory has been released",
    data: { delivery },
  });
});

export const reassignDeliveryController = asyncHandler(async (req, res) => {
  const delivery = await reassignDelivery({
    deliveryId: req.params.id,
    deliveryPersonnelId: req.body.deliveryPersonnelId,
    deliveryInstructions: req.body.deliveryInstructions,
    adminNotes: req.body.adminNotes,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });
  return sendSuccess(res, {
    message: delivery.sourceOrder
      ? "Order delivery reassigned and existing inventory reservation preserved"
      : "Delivery reassigned and inventory reserved successfully",
    data: { delivery },
  });
});

export const cancelDeliveryController = asyncHandler(async (req, res) => {
  const delivery = await cancelDelivery({
    deliveryId: req.params.id,
    reason: req.body.reason,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });
  return sendSuccess(res, {
    message: delivery.sourceOrder
      ? "Order-originated delivery and linked order cancelled; reserved inventory released"
      : "Delivery cancelled and reserved inventory released",
    data: { delivery },
  });
});

export const expireSingleDeliveryController = asyncHandler(async (req, res) => {
  const outcome = await expireDeliveryAssignmentById({
    deliveryId: req.params.id,
    actingUserId: req.user._id,
    source: "ADMIN_MANUAL_EXPIRY",
    ipAddress: req.ip || null,
  });

  if (!outcome.expired) {
    if (outcome.reason === "NOT_FOUND") {
      throw AppError.notFound("Delivery order not found", "DELIVERY_NOT_FOUND");
    }
    throw AppError.conflict(
      "Delivery assignment is either not pending acceptance or has not expired yet",
      "DELIVERY_NOT_OVERDUE"
    );
  }

  return sendSuccess(res, {
    message: outcome.delivery?.sourceOrder
      ? "Expired order delivery assignment processed; reserved inventory remains held for reassignment"
      : "Expired delivery assignment processed and stock released",
    data: { delivery: outcome.delivery },
  });
});

export const expireOverdueDeliveriesController = asyncHandler(
  async (req, res) => {
    const result = await expireOverdueAssignments({
      actingUserId: req.user._id,
      source: "ADMIN_BATCH_EXPIRY",
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: `Processed ${result.processedCount} overdue delivery assignment(s)`,
      data: result,
    });
  }
);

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

export const dispatchDeliveryController = asyncHandler(async (req, res) => {
  const result = await dispatchDelivery({
    deliveryId: req.params.id,
    dispatchNotes: req.body?.dispatchNotes || "",
    idempotencyKey: extractIdempotencyKey(req),
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: result.idempotentReplay
      ? "Delivery dispatch already confirmed (idempotent replay)"
      : "Delivery dispatched from warehouse and inventory updated",
    data: {
      delivery: result.delivery,
      idempotentReplay: result.idempotentReplay,
    },
  });
});

export const startJourneyController = asyncHandler(async (req, res) => {
  const result = await startDeliveryJourney({
    deliveryId: req.params.id,
    idempotencyKey: extractIdempotencyKey(req),
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: result.idempotentReplay
      ? "Delivery journey already started (idempotent replay)"
      : "Delivery journey started (IN_TRANSIT)",
    data: {
      delivery: result.delivery,
      idempotentReplay: result.idempotentReplay,
    },
  });
});

export const reachedShopController = asyncHandler(async (req, res) => {
  const result = await markReachedShop({
    deliveryId: req.params.id,
    idempotencyKey: extractIdempotencyKey(req),
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: result.idempotentReplay
      ? "Arrival at shop already recorded (idempotent replay)"
      : "Marked delivery as reached shop",
    data: {
      delivery: result.delivery,
      idempotentReplay: result.idempotentReplay,
    },
  });
});
