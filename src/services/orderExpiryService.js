import { NOTIFICATION_TYPES } from "../constants/auth.js";
import { INVENTORY_MOVEMENT_TYPES } from "../constants/inventory.js";
import {
  canTransitionOrderStatus,
  ORDER_MUTATION_SOURCES,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} from "../constants/order.js";
import Order from "../models/Order.js";
import AppError from "../utils/AppError.js";
import logger from "../utils/logger.js";
import { recordAuditLog } from "./auditService.js";
import { releaseStockForOrder, runTransaction } from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";

/**
 * Expires one overdue PENDING_REVIEW order inside an isolated MongoDB transaction.
 * Releases reserved inventory atomically and prevents double release under concurrent callers.
 */
export const expireOrderById = async ({
  orderId,
  actingUserId = null,
  source = ORDER_MUTATION_SOURCES.EXPIRY_SWEEP,
  now = new Date(),
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  return runTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      return { expired: false, reason: "NOT_FOUND", order: null };
    }

    if (order.orderStatus !== ORDER_STATUSES.PENDING_REVIEW) {
      return { expired: false, reason: "NOT_PENDING", order };
    }

    if (!order.reviewDeadline || order.reviewDeadline.getTime() > now.getTime()) {
      return { expired: false, reason: "NOT_OVERDUE", order };
    }

    if (!canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.EXPIRED)) {
      throw AppError.conflict(
        "Order cannot transition to EXPIRED from current status",
        "INVALID_STATUS_TRANSITION"
      );
    }

    const effectiveActorId = actingUserId || order.shopkeeper;
    const reasonText =
      "Pending review window expired after 24 hours; reserved inventory released";

    const updatedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        orderStatus: ORDER_STATUSES.PENDING_REVIEW,
        reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
        reviewDeadline: { $lte: now },
        __v: order.__v,
      },
      {
        $set: {
          orderStatus: ORDER_STATUSES.EXPIRED,
          reservationStatus: ORDER_RESERVATION_STATUSES.RELEASED,
          expiredAt: now,
          lastUpdatedBy: effectiveActorId,
          "reservationMetadata.releasedAt": now,
          "reservationMetadata.releaseReason": reasonText,
        },
        $push: {
          statusHistory: {
            status: ORDER_STATUSES.EXPIRED,
            previousStatus: ORDER_STATUSES.PENDING_REVIEW,
            changedBy: actingUserId || null,
            changedByRole: actingUserId ? "ADMIN" : "SYSTEM",
            source,
            reason: reasonText,
            changedAt: now,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updatedOrder) {
      return { expired: false, reason: "ALREADY_PROCESSED", order: null };
    }

    await releaseStockForOrder({
      orderItems: order.items,
      orderId: order._id,
      orderReference: order.orderReference,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
      reason: `24-hour pending order expired (${order.orderReference}, source: ${source})`,
      actingUserId: effectiveActorId,
      session,
    });

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, order: updatedOrder });
    }

    if (order.shopkeeper) {
      await createNotification({
        recipient: order.shopkeeper,
        title: `Order Expired: ${order.orderReference}`,
        message: `Your pending order ${order.orderReference} expired because it was not reviewed within 24 hours.`,
        type: NOTIFICATION_TYPES.ORDER_EXPIRED,
        relatedEntityType: "Order",
        relatedEntityId: order._id,
        session,
        throwOnError: true,
      });
    }

    await notifyActiveAdmins({
      title: `Pending Order Expired: ${order.orderReference}`,
      message: `Order ${order.orderReference} for ${order.shopSnapshot.shopName} exceeded the 24-hour review window. Reserved inventory (${order.totalBaseEggs} eggs) has been released.`,
      type: NOTIFICATION_TYPES.ORDER_EXPIRED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUserId || null,
      action: "ORDER_EXPIRED",
      module: "ORDERS",
      entityType: "Order",
      entityId: order._id,
      description: `Pending order ${order.orderReference} expired after 24 hours (${source}); released ${order.totalBaseEggs} reserved eggs`,
      metadata: {
        orderReference: order.orderReference,
        shopId: order.shop.toString(),
        releasedBaseEggs: order.totalBaseEggs,
        source,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    return { expired: true, reason: "EXPIRED", order: updatedOrder };
  });
};

/**
 * Bounded, serverless-compatible lazy expiry processor for overdue PENDING_REVIEW orders.
 */
export const expireOverduePendingOrders = async ({
  shopId = null,
  actingUserId = null,
  source = ORDER_MUTATION_SOURCES.EXPIRY_SWEEP,
  limit = 25,
  now = new Date(),
  ipAddress = null,
} = {}) => {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const filter = {
    orderStatus: ORDER_STATUSES.PENDING_REVIEW,
    reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
    reviewDeadline: { $lte: now },
    ...(shopId ? { shop: shopId } : {}),
  };

  const candidates = await Order.find(filter)
    .sort({ reviewDeadline: 1 })
    .limit(safeLimit)
    .select("_id orderReference")
    .lean();

  const expiredOrderIds = [];
  const expiredOrderReferences = [];
  let skippedCount = 0;
  let failedCount = 0;

  for (const candidate of candidates) {
    try {
      const outcome = await expireOrderById({
        orderId: candidate._id,
        actingUserId,
        source,
        now,
        ipAddress,
      });
      if (outcome.expired && outcome.order) {
        expiredOrderIds.push(outcome.order._id.toString());
        expiredOrderReferences.push(outcome.order.orderReference);
      } else {
        skippedCount += 1;
      }
    } catch (error) {
      failedCount += 1;
      logger.error(
        { err: error, orderId: candidate._id, source },
        "Failed to process overdue pending order expiry"
      );
    }
  }

  return {
    scannedCount: candidates.length,
    processedCount: expiredOrderIds.length,
    skippedCount,
    failedCount,
    expiredOrderIds,
    expiredOrderReferences,
  };
};
