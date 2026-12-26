import { ORDER_MUTATION_SOURCES } from "../constants/order.js";
import { createDeliveryFromOrder } from "../services/orderDeliveryService.js";
import { expireOverduePendingOrders } from "../services/orderExpiryService.js";
import {
  approveAdminOrder,
  cancelShopkeeperOrder,
  checkoutCart,
  getAdminOrderById,
  getShopkeeperOrderById,
  listAdminOrders,
  listShopkeeperOrders,
  rejectAdminOrder,
} from "../services/orderService.js";
import {
  sendCreated,
  sendPaginated,
  sendSuccess,
} from "../utils/apiResponse.js";
import AppError from "../utils/AppError.js";
import asyncHandler from "../utils/asyncHandler.js";

const extractIdempotencyKey = (req) => {
  const rawHeader = req.get("Idempotency-Key");
  if (rawHeader !== undefined) {
    const trimmed = rawHeader.trim();
    if (!trimmed) {
      throw AppError.badRequest(
        "Idempotency-Key header cannot be blank",
        "INVALID_IDEMPOTENCY_KEY"
      );
    }
    if (trimmed.length > 120) {
      throw AppError.badRequest(
        "Idempotency-Key header cannot exceed 120 characters",
        "INVALID_IDEMPOTENCY_KEY"
      );
    }
    return trimmed;
  }

  return req.body?.idempotencyKey?.trim?.() || null;
};

export const checkoutCartController = asyncHandler(async (req, res) => {
  const idempotencyKey = extractIdempotencyKey(req);
  const result = await checkoutCart({
    linkedShop: req.linkedShop,
    actingUser: req.user,
    payload: req.body,
    idempotencyKey,
    ipAddress: req.ip || null,
  });

  if (result.idempotentReplay) {
    return sendSuccess(res, {
      message: "Order already submitted (idempotent replay)",
      data: {
        order: result.order,
        idempotentReplay: true,
      },
    });
  }

  return sendCreated(res, {
    message: "Order submitted successfully and inventory reserved",
    data: {
      order: result.order,
      idempotentReplay: false,
    },
  });
});

export const getShopkeeperOrdersController = asyncHandler(async (req, res) => {
  const result = await listShopkeeperOrders({
    linkedShop: req.linkedShop,
    query: req.validatedQuery || req.query,
  });

  return sendPaginated(res, {
    message: "Shop orders retrieved successfully",
    data: result.orders,
    pagination: result.pagination,
  });
});

export const getShopkeeperOrderByIdController = asyncHandler(
  async (req, res) => {
    const order = await getShopkeeperOrderById({
      linkedShop: req.linkedShop,
      orderId: req.params.orderId,
    });

    return sendSuccess(res, {
      message: "Order details retrieved successfully",
      data: { order },
    });
  }
);

export const cancelShopkeeperOrderController = asyncHandler(
  async (req, res) => {
    const result = await cancelShopkeeperOrder({
      linkedShop: req.linkedShop,
      actingUser: req.user,
      orderId: req.params.orderId,
      reason: req.body?.reason || "",
      ipAddress: req.ip || null,
    });

    return sendSuccess(res, {
      message: result.alreadyCancelled
        ? "Order was already cancelled"
        : "Order cancelled and reserved inventory released",
      data: {
        order: result.order,
        alreadyCancelled: result.alreadyCancelled,
      },
    });
  }
);

export const getAdminOrdersController = asyncHandler(async (req, res) => {
  const result = await listAdminOrders({
    query: req.validatedQuery || req.query,
  });

  return sendPaginated(res, {
    message: "Shop orders retrieved successfully",
    data: result.orders,
    pagination: result.pagination,
  });
});

export const getAdminOrderByIdController = asyncHandler(async (req, res) => {
  const order = await getAdminOrderById({
    orderId: req.params.orderId,
  });

  return sendSuccess(res, {
    message: "Order details retrieved successfully",
    data: { order },
  });
});

export const approveAdminOrderController = asyncHandler(async (req, res) => {
  const order = await approveAdminOrder({
    orderId: req.params.orderId,
    actingUser: req.user,
    adminNotes: req.body?.adminNotes || "",
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Order approved successfully",
    data: { order },
  });
});

export const rejectAdminOrderController = asyncHandler(async (req, res) => {
  const order = await rejectAdminOrder({
    orderId: req.params.orderId,
    actingUser: req.user,
    rejectionReason: req.body.rejectionReason,
    adminNotes: req.body?.adminNotes || "",
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "Order rejected and reserved inventory released",
    data: { order },
  });
});

export const expireOverdueOrdersController = asyncHandler(async (req, res) => {
  const result = await expireOverduePendingOrders({
    actingUserId: req.user._id,
    source: ORDER_MUTATION_SOURCES.EXPIRY_SWEEP,
    limit: req.body?.limit || 25,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: `Processed ${result.processedCount} overdue pending order(s)`,
    data: result,
  });
});

export const createDeliveryFromOrderController = asyncHandler(
  async (req, res) => {
    const idempotencyKey = extractIdempotencyKey(req);
    const result = await createDeliveryFromOrder({
      orderId: req.params.orderId,
      actingUser: req.user,
      payload: req.body,
      idempotencyKey,
      ipAddress: req.ip || null,
    });

    if (result.idempotentReplay) {
      return sendSuccess(res, {
        message: "Delivery already created for this order (idempotent replay)",
        data: {
          order: result.order,
          delivery: result.delivery,
          idempotentReplay: true,
        },
      });
    }

    return sendCreated(res, {
      message: result.delivery?.assignedDeliveryPersonnel
        ? "Delivery created from approved order and assigned to delivery personnel"
        : "Delivery created from approved order awaiting manual driver assignment",
      data: {
        order: result.order,
        delivery: result.delivery,
        idempotentReplay: false,
      },
    });
  }
);
