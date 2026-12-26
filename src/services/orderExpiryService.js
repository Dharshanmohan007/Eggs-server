import mongoose from "mongoose";
import { NOTIFICATION_TYPES } from "../constants/auth.js";
import { INVENTORY_MOVEMENT_TYPES } from "../constants/inventory.js";
import {
  canTransitionOrderStatus,
  ORDER_EXPIRY_BASE_RETRY_DELAY_MS,
  ORDER_EXPIRY_HARD_MAX_SCAN,
  ORDER_EXPIRY_MAX_RETRY_DELAY_MS,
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

const INFRASTRUCTURE_DB_ERROR_NAMES = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerSelectionError",
  "MongoWaitQueueTimeoutError",
  "MongoNotConnectedError",
  "MongoTopologyClosedError",
  "MongoExpiredSessionError",
  "MongooseServerSelectionError",
]);

/**
 * Distinguishes per-order domain/concurrency expiry failures from infrastructure DB failures.
 */
export const isRecoverableExpiryError = (error) => {
  if (!error) return false;
  if (INFRASTRUCTURE_DB_ERROR_NAMES.has(error.name)) {
    return false;
  }
  if (
    error instanceof AppError &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  ) {
    return true;
  }
  return false;
};

export const classifyExpiryFailure = (error) => {
  const isInfraDb = INFRASTRUCTURE_DB_ERROR_NAMES.has(error?.name);
  const rawCode = isInfraDb
    ? "ORDER_EXPIRY_DB_ERROR"
    : error?.code || error?.name || "ORDER_EXPIRY_FAILED";
  const safeCode = String(rawCode).trim().slice(0, 80) || "ORDER_EXPIRY_FAILED";

  const rawMsg =
    error?.message || "Order expiry failed due to an unexpected condition";
  const safeMsg = String(rawMsg).replace(/\s+/g, " ").trim().slice(0, 300);

  return {
    errorCode: safeCode,
    errorMessage: safeMsg,
    isInfraDb,
  };
};

/**
 * Atomically records failure diagnostics and bounded exponential backoff ONLY while
 * the order remains PENDING_REVIEW and RESERVED. Never overwrites a committed EXPIRED state.
 */
export const recordExpiryFailureMetadata = async ({
  orderId,
  error,
  now = new Date(),
  overrideUpdateFn = null,
}) => {
  const { errorCode, errorMessage } = classifyExpiryFailure(error);
  const attemptNow = new Date(now);

  try {
    if (typeof overrideUpdateFn === "function") {
      await overrideUpdateFn({ orderId, errorCode, errorMessage, now: attemptNow });
    }

    const objectId =
      typeof orderId === "string"
        ? new mongoose.Types.ObjectId(orderId)
        : orderId;

    const res = await Order.collection.updateOne(
      {
        _id: objectId,
        orderStatus: ORDER_STATUSES.PENDING_REVIEW,
        reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
      },
      [
        {
          $set: {
            "expiryMetadata.attemptCount": {
              $add: [{ $ifNull: ["$expiryMetadata.attemptCount", 0] }, 1],
            },
            "expiryMetadata.lastAttemptAt": attemptNow,
            "expiryMetadata.lastFailureAt": attemptNow,
            "expiryMetadata.lastErrorCode": { $literal: errorCode },
            "expiryMetadata.lastErrorMessage": { $literal: errorMessage },
            "expiryMetadata.nextRetryAt": {
              $add: [
                attemptNow,
                {
                  $min: [
                    ORDER_EXPIRY_MAX_RETRY_DELAY_MS,
                    {
                      $multiply: [
                        ORDER_EXPIRY_BASE_RETRY_DELAY_MS,
                        {
                          $pow: [
                            2,
                            {
                              $min: [
                                4,
                                { $ifNull: ["$expiryMetadata.attemptCount", 0] },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            updatedAt: attemptNow,
          },
        },
      ]
    );

    if (res.matchedCount === 0) {
      return {
        recorded: false,
        reason: "NO_LONGER_PENDING",
        errorCode,
        metadataErrorCode: null,
      };
    }

    return {
      recorded: true,
      reason: "RECORDED",
      errorCode,
      metadataErrorCode: null,
    };
  } catch (metadataError) {
    const metadataCode = String(
      metadataError?.code || metadataError?.name || "METADATA_WRITE_FAILED"
    )
      .trim()
      .slice(0, 80);
    logger.error(
      { err: metadataError, orderId, expiryErrorCode: errorCode },
      "Failed to persist order expiry retry metadata"
    );
    return {
      recorded: false,
      reason: "METADATA_WRITE_FAILED",
      errorCode,
      metadataErrorCode: metadataCode,
    };
  }
};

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
          "expiryMetadata.lastAttemptAt": now,
          "expiryMetadata.nextRetryAt": null,
          "expiryMetadata.lastErrorCode": null,
          "expiryMetadata.lastErrorMessage": null,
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
 * Enforces a hard candidate scan cap, uses persistent exponential backoff on failed records,
 * and continues past failures in the current sweep so poison-pill orders never starve valid ones.
 */
export const expireOverduePendingOrders = async ({
  shopId = null,
  actingUserId = null,
  source = ORDER_MUTATION_SOURCES.EXPIRY_SWEEP,
  limit = 25,
  maxScan = null,
  now = new Date(),
  ipAddress = null,
  expireOrderFn = expireOrderById,
  recordFailureFn = recordExpiryFailureMetadata,
} = {}) => {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const defaultMaxScan = Math.min(safeLimit * 3, ORDER_EXPIRY_HARD_MAX_SCAN);
  const hardMaxScan = Math.min(
    Math.max(Number(maxScan) || defaultMaxScan, safeLimit),
    ORDER_EXPIRY_HARD_MAX_SCAN
  );

  const attemptedIds = [];
  const expiredOrderIds = [];
  const expiredOrderReferences = [];
  const failedOrders = [];
  let scannedCount = 0;
  let processedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let metadataFailureCount = 0;

  while (processedCount < safeLimit && scannedCount < hardMaxScan) {
    const remainingToProcess = safeLimit - processedCount;
    const remainingScanBudget = hardMaxScan - scannedCount;
    const batchLimit = Math.min(remainingToProcess, remainingScanBudget);

    const filter = {
      orderStatus: ORDER_STATUSES.PENDING_REVIEW,
      reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
      reviewDeadline: { $lte: now },
      $or: [
        { "expiryMetadata.nextRetryAt": null },
        { "expiryMetadata.nextRetryAt": { $lte: now } },
      ],
      ...(attemptedIds.length > 0 ? { _id: { $nin: attemptedIds } } : {}),
      ...(shopId ? { shop: shopId } : {}),
    };

    const candidates = await Order.find(filter)
      .sort({ reviewDeadline: 1 })
      .limit(batchLimit)
      .select("_id orderReference")
      .lean();

    if (candidates.length === 0) {
      break;
    }

    for (const candidate of candidates) {
      if (scannedCount >= hardMaxScan || processedCount >= safeLimit) {
        break;
      }
      scannedCount += 1;
      attemptedIds.push(candidate._id);

      try {
        const outcome = await expireOrderFn({
          orderId: candidate._id,
          actingUserId,
          source,
          now,
          ipAddress,
        });
        if (outcome?.expired && outcome.order) {
          processedCount += 1;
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

        const metaResult = await recordFailureFn({
          orderId: candidate._id,
          error,
          now,
        });

        const metadataPersisted = Boolean(
          metaResult?.recorded || metaResult?.reason === "NO_LONGER_PENDING"
        );
        if (metaResult?.reason === "METADATA_WRITE_FAILED") {
          metadataFailureCount += 1;
        }

        failedOrders.push({
          orderId: candidate._id.toString(),
          orderReference: candidate.orderReference || null,
          errorCode:
            metaResult?.errorCode || classifyExpiryFailure(error).errorCode,
          metadataPersisted,
          metadataReason: metaResult?.reason || null,
          metadataErrorCode: metaResult?.metadataErrorCode || null,
        });
      }
    }
  }

  return {
    scannedCount,
    processedCount,
    skippedCount,
    failedCount,
    metadataFailureCount,
    scanCapReached: scannedCount >= hardMaxScan && processedCount < safeLimit,
    maxScanLimit: hardMaxScan,
    expiredOrderIds,
    expiredOrderReferences,
    failedOrders,
  };
};
