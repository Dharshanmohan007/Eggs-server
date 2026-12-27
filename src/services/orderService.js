import crypto from "crypto";
import mongoose from "mongoose";
import { NOTIFICATION_TYPES, ROLES } from "../constants/auth.js";
import { INVENTORY_MOVEMENT_TYPES } from "../constants/inventory.js";
import {
  canTransitionOrderStatus,
  ORDER_MUTATION_SOURCES,
  ORDER_PENDING_EXPIRY_MS,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
  OVERDUE_PENDING_EXPIRY_STATUS,
} from "../constants/order.js";
import Cart from "../models/Cart.js";
import {
  ensureOrderCounterInitialized,
  generateOrderReference,
} from "../models/Counter.js";
import Order from "../models/Order.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import AppError from "../utils/AppError.js";
import { sumPaise } from "../utils/currency.js";
import { escapeRegex } from "../utils/duration.js";
import { recordAuditLog } from "./auditService.js";
import {
  computeOrderPriceChecksum,
  validateCatalogLineForShop,
} from "./cartService.js";
import { resolveShopCatalogItemsMap } from "./catalogService.js";
import { reserveStockForOrder, releaseStockForOrder, runTransaction } from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";
import {
  expireOrderById,
  expireOverduePendingOrders,
  isRecoverableExpiryError,
  recordExpiryFailureMetadata,
} from "./orderExpiryService.js";
import {
  buildAdminLinkedDeliverySummary,
  buildShopkeeperBillingSummary,
  loadAdminOrderDeliveryContext,
  loadShopkeeperOrderDeliveryContext,
  serializeShopSafeDriver,
} from "./orderVisibilityHelpers.js";
import {
  istDateEndExclusiveToUtc,
  istDateStartToUtc,
  parseIstDateParts,
} from "../utils/reportingDate.js";

const computeCheckoutFingerprint = ({
  shopId,
  expectedTotalPaise,
  priceChecksum,
  notes = "",
}) => {
  const canonical = {
    shopId: shopId.toString(),
    expectedTotalPaise,
    priceChecksum,
    notes: notes.trim(),
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex");
};

const isDuplicateIdempotencyError = (error) => {
  if (error?.code !== 11000) return false;
  const msg = error?.message || "";
  const keyPattern = error?.keyPattern || {};
  return Boolean(keyPattern.idempotencyKey || msg.includes("idempotencyKey"));
};

const serializeOrderItem = (item) => ({
  id: item._id?.toString?.() || null,
  inventoryItemId:
    item.inventoryItem?._id?.toString?.() ||
    item.inventoryItem?.toString?.() ||
    item.inventoryItem,
  sku: item.sku ?? null,
  itemName: item.itemName,
  eggType: item.eggType,
  grade: item.grade ?? "",
  categorySnapshot: item.categorySnapshot || null,
  packagingSnapshot: item.packagingSnapshot,
  requestedUnit: item.requestedUnit,
  requestedQuantity: item.requestedQuantity,
  baseEggs: item.baseEggs,
  pricePerEggPaise: item.pricePerEggPaise,
  priceSource: item.priceSource,
  unitPricePaise: item.unitPricePaise,
  lineTotalPaise: item.lineTotalPaise,
});

const sanitizeShopkeeperCancellationReason = (plain) => {
  if (plain.orderStatus !== ORDER_STATUSES.CANCELLED) {
    return "";
  }
  const isShopkeeperCancelled = (plain.statusHistory || []).some(
    (entry) =>
      entry.status === ORDER_STATUSES.CANCELLED &&
      entry.source === ORDER_MUTATION_SOURCES.SHOPKEEPER_CANCEL
  );
  if (isShopkeeperCancelled) {
    return plain.cancellationReason ?? "";
  }
  return "Order was cancelled prior to dispatch";
};

const sanitizeShopkeeperStatusHistoryReason = (entry) => {
  if (entry.source === ORDER_MUTATION_SOURCES.DELIVERY_CREATED) {
    return "Delivery created for order";
  }
  if (
    entry.source === ORDER_MUTATION_SOURCES.DELIVERY_CANCELLED ||
    (entry.status === ORDER_STATUSES.CANCELLED &&
      entry.source !== ORDER_MUTATION_SOURCES.SHOPKEEPER_CANCEL)
  ) {
    return "Order was cancelled prior to dispatch";
  }
  return entry.reason ?? "";
};

const resolveLinkedDeliveryForOrder = (plain, options = {}) => {
  const {
    deliveryContext = null,
    linkedDelivery = undefined,
    driverDoc = undefined,
    approvedRec = undefined,
    verifiedPaidPaise = undefined,
    paymentAgg = undefined,
    enforceShopMatch = false,
  } = options;

  const linkedDeliveryId =
    plain.linkedDelivery?._id?.toString?.() ||
    plain.linkedDelivery?.toString?.() ||
    null;

  const candidateDelivery =
    linkedDelivery !== undefined
      ? linkedDelivery
      : deliveryContext?.deliveryById?.get?.(linkedDeliveryId) ??
        (plain.linkedDelivery &&
        typeof plain.linkedDelivery === "object" &&
        plain.linkedDelivery.deliveryReference
          ? plain.linkedDelivery
          : null);

  let safeDelivery = candidateDelivery || null;
  if (safeDelivery && enforceShopMatch) {
    const orderShopIdStr =
      plain.shop?._id?.toString?.() ||
      plain.shop?.toString?.() ||
      (plain.shop ? String(plain.shop) : null);
    const deliveryShopIdStr =
      safeDelivery.shop?._id?.toString?.() ||
      safeDelivery.shop?.toString?.() ||
      (safeDelivery.shop ? String(safeDelivery.shop) : null);
    if (orderShopIdStr && deliveryShopIdStr && orderShopIdStr !== deliveryShopIdStr) {
      safeDelivery = null;
    }
  }

  const safeDeliveryIdStr =
    safeDelivery?._id?.toString?.() || linkedDeliveryId;

  const resolvedDriverDoc =
    driverDoc !== undefined
      ? driverDoc
      : safeDelivery?.assignedDeliveryPersonnel &&
        typeof safeDelivery.assignedDeliveryPersonnel === "object" &&
        safeDelivery.assignedDeliveryPersonnel.fullName
      ? safeDelivery.assignedDeliveryPersonnel
      : deliveryContext?.driverById?.get?.(
          safeDelivery?.assignedDeliveryPersonnel?.toString?.()
        ) ?? null;

  const resolvedApprovedRec =
    approvedRec !== undefined
      ? approvedRec
      : safeDeliveryIdStr
      ? deliveryContext?.approvedRecByDeliveryId?.get?.(safeDeliveryIdStr) ??
        null
      : null;

  const resolvedVerifiedPaid =
    verifiedPaidPaise !== undefined
      ? verifiedPaidPaise
      : safeDeliveryIdStr
      ? deliveryContext?.verifiedPaidByDeliveryId?.get?.(safeDeliveryIdStr) ??
        0
      : 0;

  const resolvedPaymentAgg =
    paymentAgg !== undefined
      ? paymentAgg
      : safeDeliveryIdStr
      ? deliveryContext?.paymentAggByDeliveryId?.get?.(safeDeliveryIdStr) ??
        null
      : null;

  return {
    linkedDeliveryId,
    safeDelivery,
    resolvedDriverDoc,
    resolvedApprovedRec,
    resolvedVerifiedPaid,
    resolvedPaymentAgg,
  };
};

export const serializeShopkeeperOrder = (doc, options = {}) => {
  const { now = new Date() } = options;
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const reviewDeadlineMs = plain.reviewDeadline
    ? new Date(plain.reviewDeadline).getTime()
    : 0;
  const isOverduePending =
    plain.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    Boolean(plain.reviewDeadline) &&
    reviewDeadlineMs <= now.getTime();
  const isActionablePending =
    plain.orderStatus === ORDER_STATUSES.PENDING_REVIEW && !isOverduePending;
  const effectiveStatus = isOverduePending
    ? OVERDUE_PENDING_EXPIRY_STATUS
    : plain.orderStatus;

  const {
    linkedDeliveryId,
    safeDelivery,
    resolvedDriverDoc,
    resolvedApprovedRec,
    resolvedVerifiedPaid,
  } = resolveLinkedDeliveryForOrder(plain, {
    ...options,
    enforceShopMatch: true,
  });

  return {
    id: plain._id.toString(),
    orderReference: plain.orderReference,
    shopId:
      plain.shop?._id?.toString?.() ||
      plain.shop?.toString?.() ||
      plain.shop,
    shopSnapshot: plain.shopSnapshot,
    shopkeeperId:
      plain.shopkeeper?._id?.toString?.() ||
      plain.shopkeeper?.toString?.() ||
      plain.shopkeeper,
    items: (plain.items || []).map(serializeOrderItem),
    totalBaseEggs: plain.totalBaseEggs,
    currency: plain.currency || "INR",
    subtotalPaise: plain.subtotalPaise,
    totalPaise: plain.totalPaise,
    orderStatus: plain.orderStatus,
    effectiveStatus,
    reservationStatus: plain.reservationStatus,
    isOverduePending,
    isActionablePending,
    canCancel: isActionablePending,
    notes: plain.notes ?? "",
    submittedAt: plain.submittedAt,
    reviewDeadline: plain.reviewDeadline,
    approvedAt: plain.approvedAt ?? null,
    linkedDelivery: linkedDeliveryId,
    linkedDeliveryReference:
      plain.linkedDeliveryReference ?? safeDelivery?.deliveryReference ?? null,
    deliveryCreatedAt: plain.deliveryCreatedAt ?? null,
    dispatchedAt: plain.dispatchedAt ?? null,
    completedAt: plain.completedAt ?? null,
    fulfillmentSummary: plain.fulfillmentSummary
      ? {
          outcome: plain.fulfillmentSummary.outcome,
          dispatchedEggs: plain.fulfillmentSummary.dispatchedEggs,
          deliveredEggs: plain.fulfillmentSummary.deliveredEggs,
          undeliveredEggs: plain.fulfillmentSummary.undeliveredEggs,
          damagedEggs: plain.fulfillmentSummary.damagedEggs,
          billablePaise: plain.fulfillmentSummary.billablePaise,
        }
      : null,
    linkedDeliverySummary: safeDelivery
      ? {
          deliveryReference: safeDelivery.deliveryReference,
          deliveryStatus: safeDelivery.deliveryStatus,
          assignmentStatus: safeDelivery.assignmentStatus,
          assignedAt: safeDelivery.assignedAt ?? null,
          acceptedAt: safeDelivery.acceptedAt ?? null,
          dispatchedAt: safeDelivery.dispatchedAt ?? null,
          startedAt: safeDelivery.startedAt ?? null,
          reachedShopAt: safeDelivery.reachedShopAt ?? null,
          completedAt: safeDelivery.completedAt ?? null,
          cancelledAt: safeDelivery.cancelledAt ?? null,
          driver: serializeShopSafeDriver(safeDelivery, resolvedDriverDoc),
          billingSummary: buildShopkeeperBillingSummary({
            delivery: safeDelivery,
            approvedRec: resolvedApprovedRec,
            verifiedPaidPaise: resolvedVerifiedPaid,
          }),
        }
      : null,
    rejectedAt: plain.rejectedAt ?? null,
    cancelledAt: plain.cancelledAt ?? null,
    expiredAt: plain.expiredAt ?? null,
    rejectionReason: plain.rejectionReason ?? "",
    cancellationReason: sanitizeShopkeeperCancellationReason(plain),
    statusHistory: (plain.statusHistory || []).map((entry) => ({
      status: entry.status,
      previousStatus: entry.previousStatus ?? null,
      changedByRole: entry.changedByRole,
      reason: sanitizeShopkeeperStatusHistoryReason(entry),
      changedAt: entry.changedAt,
    })),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

export const serializeAdminOrder = (doc, options = {}) => {
  const { now = new Date() } = options;
  const plain = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const reviewDeadlineMs = plain.reviewDeadline
    ? new Date(plain.reviewDeadline).getTime()
    : 0;
  const isOverduePending =
    plain.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    Boolean(plain.reviewDeadline) &&
    reviewDeadlineMs <= now.getTime();
  const isActionablePending =
    plain.orderStatus === ORDER_STATUSES.PENDING_REVIEW && !isOverduePending;
  const effectiveStatus = isOverduePending
    ? OVERDUE_PENDING_EXPIRY_STATUS
    : plain.orderStatus;

  const {
    linkedDeliveryId,
    safeDelivery,
    resolvedDriverDoc,
    resolvedApprovedRec,
    resolvedPaymentAgg,
  } = resolveLinkedDeliveryForOrder(plain, {
    ...options,
    enforceShopMatch: false,
  });

  return {
    id: plain._id.toString(),
    orderReference: plain.orderReference,
    shop:
      plain.shop && plain.shop._id
        ? {
            id: plain.shop._id.toString(),
            shopName: plain.shop.shopName,
            ownerName: plain.shop.ownerName,
            phone: plain.shop.phone,
            city: plain.shop.city,
            status: plain.shop.status,
          }
        : plain.shop?.toString?.() || plain.shop,
    shopSnapshot: plain.shopSnapshot,
    shopkeeper:
      plain.shopkeeper && plain.shopkeeper._id
        ? {
            id: plain.shopkeeper._id.toString(),
            fullName: plain.shopkeeper.fullName,
            email: plain.shopkeeper.email,
            phone: plain.shopkeeper.phone,
          }
        : plain.shopkeeper?.toString?.() || plain.shopkeeper,
    items: (plain.items || []).map(serializeOrderItem),
    totalBaseEggs: plain.totalBaseEggs,
    currency: plain.currency || "INR",
    subtotalPaise: plain.subtotalPaise,
    totalPaise: plain.totalPaise,
    priceChecksum: plain.priceChecksum,
    orderStatus: plain.orderStatus,
    effectiveStatus,
    reservationStatus: plain.reservationStatus,
    isOverduePending,
    isActionablePending,
    expiryMetadata: plain.expiryMetadata || {
      attemptCount: 0,
      lastAttemptAt: null,
      lastFailureAt: null,
      nextRetryAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    },
    notes: plain.notes ?? "",
    adminNotes: plain.adminNotes ?? "",
    rejectionReason: plain.rejectionReason ?? "",
    cancellationReason: plain.cancellationReason ?? "",
    reviewedBy:
      plain.reviewedBy && plain.reviewedBy._id
        ? {
            id: plain.reviewedBy._id.toString(),
            fullName: plain.reviewedBy.fullName,
            email: plain.reviewedBy.email,
          }
        : plain.reviewedBy?.toString?.() || null,
    submittedAt: plain.submittedAt,
    reviewDeadline: plain.reviewDeadline,
    approvedAt: plain.approvedAt ?? null,
    linkedDelivery: linkedDeliveryId,
    linkedDeliveryReference: plain.linkedDeliveryReference ?? null,
    deliveryCreatedAt: plain.deliveryCreatedAt ?? null,
    dispatchedAt: plain.dispatchedAt ?? null,
    completedAt: plain.completedAt ?? null,
    fulfillmentSummary: plain.fulfillmentSummary || null,
    linkedDeliverySummary: safeDelivery
      ? buildAdminLinkedDeliverySummary({
          delivery: safeDelivery,
          driverDoc: resolvedDriverDoc,
          approvedRec: resolvedApprovedRec,
          paymentAgg: resolvedPaymentAgg,
          now,
        })
      : null,
    rejectedAt: plain.rejectedAt ?? null,
    cancelledAt: plain.cancelledAt ?? null,
    expiredAt: plain.expiredAt ?? null,
    idempotencyKey: plain.idempotencyKey ?? null,
    reservationMetadata: plain.reservationMetadata || null,
    statusHistory: (plain.statusHistory || []).map((entry) => ({
      status: entry.status,
      previousStatus: entry.previousStatus ?? null,
      changedBy:
        entry.changedBy?._id?.toString?.() ||
        entry.changedBy?.toString?.() ||
        null,
      changedByRole: entry.changedByRole,
      source: entry.source,
      reason: entry.reason ?? "",
      changedAt: entry.changedAt,
    })),
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

export const loadPopulatedAdminOrder = async (orderId, session = null) => {
  const query = Order.findById(orderId)
    .populate("shop", "shopName ownerName phone city status")
    .populate("shopkeeper", "fullName email phone")
    .populate("reviewedBy", "fullName email");
  if (session) {
    query.session(session);
  }
  return query.lean();
};

export const checkoutCart = async ({
  linkedShop,
  actingUser,
  payload,
  idempotencyKey = null,
  ipAddress = null,
  now = null,
  beforeCommitHook = null,
}) => {
  if (linkedShop.status !== SHOP_STATUSES.ACTIVE) {
    throw AppError.forbidden(
      "Orders cannot be placed while your shop account is inactive",
      "SHOP_INACTIVE"
    );
  }

  const effectiveIdempotencyKey = idempotencyKey?.trim() || null;
  const requestFingerprint = computeCheckoutFingerprint({
    shopId: linkedShop._id,
    expectedTotalPaise: payload.expectedTotalPaise,
    priceChecksum: payload.priceChecksum,
    notes: payload.notes || "",
  });

  if (effectiveIdempotencyKey) {
    const existingPre = await Order.findOne({
      shop: linkedShop._id,
      idempotencyKey: effectiveIdempotencyKey,
    }).lean();

    if (existingPre) {
      if (existingPre.requestFingerprint !== requestFingerprint) {
        throw AppError.conflict(
          "Idempotency key has already been used with a different checkout payload",
          "IDEMPOTENCY_KEY_REUSED"
        );
      }
      const deliveryContext = existingPre.linkedDelivery
        ? await loadShopkeeperOrderDeliveryContext(
            [existingPre],
            linkedShop._id
          )
        : null;
      return {
        order: serializeShopkeeperOrder(existingPre, { deliveryContext }),
        idempotentReplay: true,
      };
    }
  }

  const effectiveNow = now ? new Date(now) : new Date();
  await ensureOrderCounterInitialized(effectiveNow);

  try {
    return await runTransaction(async (session) => {
      const shop = await Shop.findById(linkedShop._id).session(session);
      if (!shop) {
        throw AppError.notFound("Linked shop was not found", "SHOP_NOT_FOUND");
      }
      if (shop.status !== SHOP_STATUSES.ACTIVE) {
        throw AppError.forbidden(
          "Orders cannot be placed while your shop account is inactive",
          "SHOP_INACTIVE"
        );
      }

      if (effectiveIdempotencyKey) {
        const existingInTx = await Order.findOne({
          shop: shop._id,
          idempotencyKey: effectiveIdempotencyKey,
        })
          .session(session)
          .lean();

        if (existingInTx) {
          if (existingInTx.requestFingerprint !== requestFingerprint) {
            throw AppError.conflict(
              "Idempotency key has already been used with a different checkout payload",
              "IDEMPOTENCY_KEY_REUSED"
            );
          }
          const deliveryContext = existingInTx.linkedDelivery
            ? await loadShopkeeperOrderDeliveryContext(
                [existingInTx],
                shop._id,
                session
              )
            : null;
          return {
            order: serializeShopkeeperOrder(existingInTx, { deliveryContext }),
            idempotentReplay: true,
          };
        }
      }

      const cart = await Cart.findOne({ shop: shop._id }).session(session);
      if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
        throw AppError.badRequest(
          "Your cart is empty. Add eligible products before checking out.",
          "EMPTY_CART"
        );
      }

      const itemIds = cart.items.map((line) => line.inventoryItem);
      const catalogMap = await resolveShopCatalogItemsMap({
        shopId: shop._id,
        shopIsActive: true,
        inventoryItemIds: itemIds,
        session,
      });

      const verifiedLines = [];
      for (const line of cart.items) {
        const idStr = line.inventoryItem.toString();
        const resolved = catalogMap.get(idStr);
        const validated = validateCatalogLineForShop({
          inventoryItemId: idStr,
          rawItem: resolved?.rawItem || null,
          override: resolved?.override || null,
          catalogView: resolved?.catalogView || null,
          requestedUnit: line.requestedUnit,
          requestedQuantity: line.requestedQuantity,
        });
        verifiedLines.push(validated);
      }

      const computedSubtotalPaise = sumPaise(
        verifiedLines.map((line) => line.lineTotalPaise)
      );
      const computedTotalPaise = computedSubtotalPaise;
      const computedChecksum = computeOrderPriceChecksum(verifiedLines);

      if (
        payload.expectedTotalPaise !== computedTotalPaise ||
        payload.priceChecksum !== computedChecksum
      ) {
        throw AppError.conflict(
          "Product prices or cart totals have changed since your last review. Please refresh your cart before submitting.",
          "PRICE_CHANGED",
          {
            expectedTotalPaise: payload.expectedTotalPaise,
            currentTotalPaise: computedTotalPaise,
            expectedPriceChecksum: payload.priceChecksum,
            currentPriceChecksum: computedChecksum,
            items: verifiedLines.map((line) => ({
              inventoryItemId: line.inventoryItemId,
              itemName: line.catalogView.itemName,
              requestedUnit: line.requestedUnit,
              requestedQuantity: line.requestedQuantity,
              pricePerEggPaise: line.pricePerEggPaise,
              unitPricePaise: line.unitPricePaise,
              lineTotalPaise: line.lineTotalPaise,
              priceSource: line.priceSource,
            })),
          }
        );
      }

      const txNow = now ? new Date(now) : new Date();
      const orderId = new mongoose.Types.ObjectId();
      const orderReference = await generateOrderReference(txNow, session);

      const snapshotItems = verifiedLines.map((line) => {
        const raw = line.rawItem;
        const categoryDoc =
          raw.category && typeof raw.category === "object" && raw.category._id
            ? {
                categoryId: raw.category._id,
                eggTypeKey: raw.category.eggTypeKey || null,
                name: raw.category.name || null,
              }
            : null;

        return {
          inventoryItem: raw._id,
          sku: raw.sku ?? null,
          itemName: raw.itemName,
          eggType: raw.eggType,
          grade: raw.grade ?? "",
          categorySnapshot: categoryDoc,
          packagingSnapshot: {
            eggsPerTray: raw.packagingConfig.eggsPerTray,
            traysPerBox: raw.packagingConfig.traysPerBox,
            traysPerRack: raw.packagingConfig.traysPerRack,
          },
          requestedUnit: line.requestedUnit,
          requestedQuantity: line.requestedQuantity,
          baseEggs: line.baseEggs,
          pricePerEggPaise: line.pricePerEggPaise,
          priceSource: line.priceSource,
          unitPricePaise: line.unitPricePaise,
          lineTotalPaise: line.lineTotalPaise,
        };
      });

      const reservationLines = snapshotItems.map((item) => ({
        inventoryItemId: item.inventoryItem,
        itemName: item.itemName,
        eggType: item.eggType,
        grade: item.grade,
        requestedUnit: item.requestedUnit,
        requestedQuantity: item.requestedQuantity,
        baseEggs: item.baseEggs,
      }));

      await reserveStockForOrder({
        orderItems: reservationLines,
        orderId,
        orderReference,
        actingUserId: actingUser._id,
        session,
      });

      const totalBaseEggs = snapshotItems.reduce(
        (sum, line) => sum + line.baseEggs,
        0
      );
      const reviewDeadline = new Date(txNow.getTime() + ORDER_PENDING_EXPIRY_MS);

      const [createdOrder] = await Order.create(
        [
          {
            _id: orderId,
            orderReference,
            shop: shop._id,
            shopSnapshot: {
              shopName: shop.shopName,
              ownerName: shop.ownerName,
              phone: shop.phone,
              address: shop.address,
              area: shop.area ?? "",
              city: shop.city,
              state: shop.state ?? "",
              pincode: shop.pincode ?? "",
            },
            shopkeeper: actingUser._id,
            items: snapshotItems,
            totalBaseEggs,
            currency: "INR",
            subtotalPaise: computedSubtotalPaise,
            totalPaise: computedTotalPaise,
            priceChecksum: computedChecksum,
            orderStatus: ORDER_STATUSES.PENDING_REVIEW,
            reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
            statusHistory: [
              {
                status: ORDER_STATUSES.PENDING_REVIEW,
                previousStatus: null,
                changedBy: actingUser._id,
                changedByRole: ROLES.SHOPKEEPER,
                source: ORDER_MUTATION_SOURCES.CHECKOUT,
                reason: "Order submitted by shopkeeper for admin review",
                changedAt: txNow,
              },
            ],
            reservationMetadata: {
              reservedAt: txNow,
              releasedAt: null,
              releaseReason: "",
              operationKeyPrefix: `order:${orderId.toString()}`,
            },
            idempotencyKey: effectiveIdempotencyKey,
            requestFingerprint,
            notes: (payload.notes || "").trim(),
            submittedAt: txNow,
            reviewDeadline,
            createdBy: actingUser._id,
            lastUpdatedBy: actingUser._id,
          },
        ],
        { session }
      );

      cart.items = [];
      cart.subtotalPaise = 0;
      cart.totalPaise = 0;
      cart.priceChecksum = computeOrderPriceChecksum([]);
      cart.lastSyncedAt = txNow;
      cart.shopkeeper = actingUser._id;
      await cart.save({ session });

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({ session, order: createdOrder });
      }

      await notifyActiveAdmins({
        title: `New Shop Order: ${orderReference}`,
        message: `${shop.shopName} submitted order ${orderReference} (${totalBaseEggs} eggs, ₹${(
          computedTotalPaise / 100
        ).toFixed(2)}) awaiting admin approval.`,
        type: NOTIFICATION_TYPES.ORDER_SUBMITTED,
        relatedEntityType: "Order",
        relatedEntityId: createdOrder._id,
        session,
        throwOnError: true,
      });

      await recordAuditLog({
        userId: actingUser._id,
        action: "ORDER_SUBMITTED",
        module: "ORDERS",
        entityType: "Order",
        entityId: createdOrder._id,
        description: `Shopkeeper submitted order ${orderReference} for shop ${shop.shopName} (${totalBaseEggs} eggs reserved)`,
        metadata: {
          orderReference,
          shopId: shop._id.toString(),
          shopName: shop.shopName,
          totalBaseEggs,
          totalPaise: computedTotalPaise,
          priceChecksum: computedChecksum,
          idempotencyKey: effectiveIdempotencyKey,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      return {
        order: serializeShopkeeperOrder(createdOrder, { now: txNow }),
        idempotentReplay: false,
      };
    });
  } catch (error) {
    if (effectiveIdempotencyKey && isDuplicateIdempotencyError(error)) {
      const existing = await Order.findOne({
        shop: linkedShop._id,
        idempotencyKey: effectiveIdempotencyKey,
      }).lean();

      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint) {
          throw AppError.conflict(
            "Idempotency key has already been used with a different checkout payload",
            "IDEMPOTENCY_KEY_REUSED"
          );
        }
        return {
          order: serializeShopkeeperOrder(existing),
          idempotentReplay: true,
        };
      }
    }
    throw error;
  }
};

const applyOrderListStatusFilter = (filter, status, now = new Date()) => {
  if (!status) {
    return;
  }
  if (status === ORDER_STATUSES.PENDING_REVIEW) {
    filter.orderStatus = ORDER_STATUSES.PENDING_REVIEW;
    filter.reviewDeadline = { $gt: now };
    return;
  }
  if (status === OVERDUE_PENDING_EXPIRY_STATUS) {
    filter.orderStatus = ORDER_STATUSES.PENDING_REVIEW;
    filter.reviewDeadline = { $lte: now };
    return;
  }
  filter.orderStatus = status;
};

export const listShopkeeperOrders = async ({ linkedShop, query = {} }) => {
  const { status, search, page = 1, limit = 20 } = query;

  await expireOverduePendingOrders({
    shopId: linkedShop._id,
    limit: 15,
    source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
  });

  const queryNow = new Date();
  const filter = { shop: linkedShop._id };
  applyOrderListStatusFilter(filter, status, queryNow);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const trimmedSearch = search?.trim();
  if (trimmedSearch) {
    const regex = new RegExp(escapeRegex(trimmedSearch), "i");
    filter.$or = [
      { orderReference: regex },
      { "items.itemName": regex },
      { "items.sku": regex },
    ];
  }

  const skip = (safePage - 1) * safeLimit;
  const [docs, totalItems] = await Promise.all([
    Order.find(filter)
      .sort({ submittedAt: -1, _id: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  const deliveryContext = await loadShopkeeperOrderDeliveryContext(
    docs,
    linkedShop._id
  );

  return {
    orders: docs.map((doc) =>
      serializeShopkeeperOrder(doc, { now: queryNow, deliveryContext })
    ),
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / safeLimit)),
    },
  };
};

export const getShopkeeperOrderById = async ({ linkedShop, orderId }) => {
  let order = await Order.findById(orderId).lean();
  if (!order) {
    throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
  }

  if (order.shop.toString() !== linkedShop._id.toString()) {
    throw AppError.forbidden(
      "You do not have permission to access this order",
      "ORDER_ACCESS_DENIED"
    );
  }

  const now = new Date();
  if (
    order.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    order.reviewDeadline &&
    new Date(order.reviewDeadline).getTime() <= now.getTime()
  ) {
    try {
      await expireOrderById({
        orderId: order._id,
        source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
        now,
      });
    } catch (error) {
      if (!isRecoverableExpiryError(error)) {
        throw error;
      }
      await recordExpiryFailureMetadata({
        orderId: order._id,
        error,
        now,
      });
    }

    order = await Order.findById(order._id).lean();
    if (!order) {
      throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
    }
  }

  const deliveryContext = await loadShopkeeperOrderDeliveryContext(
    [order],
    linkedShop._id
  );

  return serializeShopkeeperOrder(order, {
    now: new Date(),
    deliveryContext,
  });
};

export const cancelShopkeeperOrder = async ({
  linkedShop,
  actingUser,
  orderId,
  reason = "",
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  if (linkedShop.status !== SHOP_STATUSES.ACTIVE) {
    throw AppError.forbidden(
      "Orders cannot be cancelled while your shop account is inactive",
      "SHOP_INACTIVE"
    );
  }

  const precheck = await Order.findById(orderId)
    .select("shop orderStatus reviewDeadline")
    .lean();

  if (!precheck) {
    throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
  }

  if (precheck.shop.toString() !== linkedShop._id.toString()) {
    throw AppError.forbidden(
      "You do not have permission to cancel this order",
      "ORDER_ACCESS_DENIED"
    );
  }

  const nowPre = new Date();
  if (
    precheck.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    precheck.reviewDeadline &&
    new Date(precheck.reviewDeadline).getTime() <= nowPre.getTime()
  ) {
    await expireOrderById({
      orderId: precheck._id,
      actingUserId: null,
      source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
      ipAddress,
      now: nowPre,
    });
    throw AppError.conflict(
      "Pending order has expired after 24 hours and reserved stock has been released",
      "ORDER_EXPIRED"
    );
  }

  const cleanedReason = (reason || "").trim() || "Cancelled by shopkeeper";

  let overdueDetectedInTx = false;

  const result = await runTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
    }

    if (order.shop.toString() !== linkedShop._id.toString()) {
      throw AppError.forbidden(
        "You do not have permission to cancel this order",
        "ORDER_ACCESS_DENIED"
      );
    }

    if (order.orderStatus === ORDER_STATUSES.CANCELLED) {
      return {
        order: serializeShopkeeperOrder(order),
        alreadyCancelled: true,
      };
    }

    const now = new Date();
    if (
      order.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
      order.reviewDeadline &&
      order.reviewDeadline.getTime() <= now.getTime()
    ) {
      overdueDetectedInTx = true;
      return null;
    }

    if (
      order.orderStatus !== ORDER_STATUSES.PENDING_REVIEW ||
      !canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.CANCELLED)
    ) {
      throw AppError.conflict(
        `Order cannot be cancelled while in ${order.orderStatus} status`,
        "CANCELLATION_NOT_ALLOWED"
      );
    }

    const updated = await Order.findOneAndUpdate(
      {
        _id: order._id,
        shop: linkedShop._id,
        orderStatus: ORDER_STATUSES.PENDING_REVIEW,
        reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
        reviewDeadline: { $gt: now },
        __v: order.__v,
      },
      {
        $set: {
          orderStatus: ORDER_STATUSES.CANCELLED,
          reservationStatus: ORDER_RESERVATION_STATUSES.RELEASED,
          cancelledAt: now,
          cancellationReason: cleanedReason,
          lastUpdatedBy: actingUser._id,
          "reservationMetadata.releasedAt": now,
          "reservationMetadata.releaseReason": cleanedReason,
        },
        $push: {
          statusHistory: {
            status: ORDER_STATUSES.CANCELLED,
            previousStatus: ORDER_STATUSES.PENDING_REVIEW,
            changedBy: actingUser._id,
            changedByRole: ROLES.SHOPKEEPER,
            source: ORDER_MUTATION_SOURCES.SHOPKEEPER_CANCEL,
            reason: cleanedReason,
            changedAt: now,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Order status changed concurrently during cancellation. Please refresh and retry.",
        "CONCURRENT_ORDER_MODIFICATION"
      );
    }

    await releaseStockForOrder({
      orderItems: order.items,
      orderId: order._id,
      orderReference: order.orderReference,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE,
      reason: `Shopkeeper cancelled order ${order.orderReference}: ${cleanedReason}`,
      actingUserId: actingUser._id,
      session,
    });

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, order: updated });
    }

    await notifyActiveAdmins({
      title: `Order Cancelled: ${order.orderReference}`,
      message: `${order.shopSnapshot.shopName} cancelled pending order ${order.orderReference}. Reserved stock (${order.totalBaseEggs} eggs) has been released.`,
      type: NOTIFICATION_TYPES.ORDER_CANCELLED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "ORDER_CANCELLED",
      module: "ORDERS",
      entityType: "Order",
      entityId: order._id,
      description: `Shopkeeper cancelled order ${order.orderReference}; released ${order.totalBaseEggs} reserved eggs`,
      metadata: {
        orderReference: order.orderReference,
        shopId: order.shop.toString(),
        reason: cleanedReason,
        releasedBaseEggs: order.totalBaseEggs,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    return {
      order: serializeShopkeeperOrder(updated, { now }),
      alreadyCancelled: false,
    };
  });

  if (overdueDetectedInTx) {
    await expireOrderById({
      orderId,
      actingUserId: null,
      source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
      ipAddress,
    });
    throw AppError.conflict(
      "Pending order has expired after 24 hours and reserved stock has been released",
      "ORDER_EXPIRED"
    );
  }

  return result;
};

const ALLOWED_ADMIN_ORDER_DATE_FIELDS = Object.freeze({
  submittedAt: "submittedAt",
  dispatchedAt: "dispatchedAt",
  completedAt: "completedAt",
});

export const listAdminOrders = async ({ query = {} }) => {
  const {
    status,
    shopId,
    search,
    fulfillmentOutcome,
    hasDelivery,
    dateFrom,
    dateTo,
    dateField = "submittedAt",
    page = 1,
    limit = 20,
  } = query;

  await expireOverduePendingOrders({
    shopId: shopId || null,
    limit: 25,
    source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
  });

  const queryNow = new Date();
  const filter = {};
  applyOrderListStatusFilter(filter, status, queryNow);
  if (shopId) {
    filter.shop = shopId;
  }
  if (fulfillmentOutcome) {
    filter["fulfillmentSummary.outcome"] = fulfillmentOutcome;
  }
  if (hasDelivery === true || hasDelivery === "true") {
    filter.linkedDelivery = { $type: "objectId" };
  } else if (hasDelivery === false || hasDelivery === "false") {
    filter.linkedDelivery = null;
  }

  if (dateFrom !== undefined || dateTo !== undefined) {
    if (!dateFrom || !dateTo) {
      throw AppError.badRequest(
        "Both dateFrom and dateTo (YYYY-MM-DD) must be supplied together",
        "INVALID_DATE_RANGE"
      );
    }
    if (!parseIstDateParts(dateFrom) || !parseIstDateParts(dateTo)) {
      throw AppError.badRequest(
        "dateFrom and dateTo must be valid YYYY-MM-DD calendar dates",
        "INVALID_DATE_RANGE"
      );
    }
    const resolvedDateField = ALLOWED_ADMIN_ORDER_DATE_FIELDS[dateField];
    if (!resolvedDateField) {
      throw AppError.badRequest(
        "Unsupported dateField filter",
        "INVALID_DATE_FIELD"
      );
    }
    const startUtc = istDateStartToUtc(dateFrom);
    const endStartUtc = istDateStartToUtc(dateTo);
    if (startUtc.getTime() > endStartUtc.getTime()) {
      throw AppError.badRequest(
        "dateFrom cannot be after dateTo",
        "INVALID_DATE_RANGE"
      );
    }
    const endExclusiveUtc = istDateEndExclusiveToUtc(dateTo);
    filter[resolvedDateField] = { $gte: startUtc, $lt: endExclusiveUtc };
  }

  const trimmedSearch = search?.trim();
  if (trimmedSearch) {
    const regex = new RegExp(escapeRegex(trimmedSearch), "i");
    filter.$or = [
      { orderReference: regex },
      { linkedDeliveryReference: regex },
      { "shopSnapshot.shopName": regex },
      { "shopSnapshot.city": regex },
      { "items.itemName": regex },
    ];
  }

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;
  const [docs, totalItems] = await Promise.all([
    Order.find(filter)
      .populate("shop", "shopName ownerName phone city status")
      .populate("shopkeeper", "fullName email phone")
      .populate("reviewedBy", "fullName email")
      .sort({ submittedAt: -1, _id: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  const deliveryContext = await loadAdminOrderDeliveryContext(docs);

  return {
    orders: docs.map((doc) =>
      serializeAdminOrder(doc, { now: queryNow, deliveryContext })
    ),
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / safeLimit)),
    },
  };
};

export const getAdminOrderById = async ({ orderId }) => {
  let doc = await loadPopulatedAdminOrder(orderId);
  if (!doc) {
    throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
  }

  const now = new Date();
  if (
    doc.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    doc.reviewDeadline &&
    new Date(doc.reviewDeadline).getTime() <= now.getTime()
  ) {
    try {
      await expireOrderById({
        orderId: doc._id,
        source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
        now,
      });
    } catch (error) {
      if (!isRecoverableExpiryError(error)) {
        throw error;
      }
      await recordExpiryFailureMetadata({
        orderId: doc._id,
        error,
        now,
      });
    }

    doc = await loadPopulatedAdminOrder(orderId);
    if (!doc) {
      throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
    }
  }

  const deliveryContext = await loadAdminOrderDeliveryContext([doc]);

  return serializeAdminOrder(doc, {
    now: new Date(),
    deliveryContext,
  });
};

export const approveAdminOrder = async ({
  orderId,
  actingUser,
  adminNotes = "",
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const precheck = await Order.findById(orderId)
    .select("orderStatus reviewDeadline")
    .lean();

  if (!precheck) {
    throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
  }

  const nowPre = new Date();
  if (
    precheck.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    precheck.reviewDeadline &&
    new Date(precheck.reviewDeadline).getTime() <= nowPre.getTime()
  ) {
    await expireOrderById({
      orderId: precheck._id,
      actingUserId: actingUser._id,
      source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
      ipAddress,
      now: nowPre,
    });
    throw AppError.conflict(
      "Pending order has expired after 24 hours and reserved stock has been released",
      "ORDER_EXPIRED"
    );
  }

  const cleanedNotes = (adminNotes || "").trim();
  let overdueDetectedInTx = false;

  const approvedOrder = await runTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
    }

    const now = new Date();
    if (
      order.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
      order.reviewDeadline &&
      order.reviewDeadline.getTime() <= now.getTime()
    ) {
      overdueDetectedInTx = true;
      return null;
    }

    if (!canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.APPROVED)) {
      throw AppError.conflict(
        `Order cannot be approved while in ${order.orderStatus} status`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    if (order.reservationStatus !== ORDER_RESERVATION_STATUSES.RESERVED) {
      throw AppError.conflict(
        "Order does not hold an active inventory reservation and cannot be approved",
        "MISSING_STOCK_RESERVATION"
      );
    }

    const updated = await Order.findOneAndUpdate(
      {
        _id: order._id,
        orderStatus: ORDER_STATUSES.PENDING_REVIEW,
        reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
        reviewDeadline: { $gt: now },
        __v: order.__v,
      },
      {
        $set: {
          orderStatus: ORDER_STATUSES.APPROVED,
          approvedAt: now,
          reviewedBy: actingUser._id,
          adminNotes: cleanedNotes,
          lastUpdatedBy: actingUser._id,
        },
        $push: {
          statusHistory: {
            status: ORDER_STATUSES.APPROVED,
            previousStatus: ORDER_STATUSES.PENDING_REVIEW,
            changedBy: actingUser._id,
            changedByRole: actingUser.role,
            source: ORDER_MUTATION_SOURCES.ADMIN_APPROVE,
            reason: "Order approved by admin",
            changedAt: now,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Order state changed concurrently during approval. Please refresh and retry.",
        "CONCURRENT_ORDER_MODIFICATION"
      );
    }

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, order: updated });
    }

    await createNotification({
      recipient: order.shopkeeper,
      title: `Order Approved: ${order.orderReference}`,
      message: `Your order ${order.orderReference} has been approved by admin.`,
      type: NOTIFICATION_TYPES.ORDER_APPROVED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "ORDER_APPROVED",
      module: "ORDERS",
      entityType: "Order",
      entityId: order._id,
      description: `Admin approved order ${order.orderReference} (${order.totalBaseEggs} eggs remain reserved)`,
      metadata: {
        orderReference: order.orderReference,
        shopId: order.shop.toString(),
        adminNotes: cleanedNotes,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedAdminOrder(order._id, session);
    return serializeAdminOrder(populated, { now });
  });

  if (overdueDetectedInTx) {
    await expireOrderById({
      orderId,
      actingUserId: actingUser._id,
      source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
      ipAddress,
    });
    throw AppError.conflict(
      "Pending order has expired after 24 hours and reserved stock has been released",
      "ORDER_EXPIRED"
    );
  }

  return approvedOrder;
};

export const rejectAdminOrder = async ({
  orderId,
  actingUser,
  rejectionReason,
  adminNotes = "",
  ipAddress = null,
  beforeCommitHook = null,
}) => {
  const precheck = await Order.findById(orderId)
    .select("orderStatus reviewDeadline")
    .lean();

  if (!precheck) {
    throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
  }

  const nowPre = new Date();
  if (
    precheck.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
    precheck.reviewDeadline &&
    new Date(precheck.reviewDeadline).getTime() <= nowPre.getTime()
  ) {
    await expireOrderById({
      orderId: precheck._id,
      actingUserId: actingUser._id,
      source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
      ipAddress,
      now: nowPre,
    });
    throw AppError.conflict(
      "Pending order has expired after 24 hours and reserved stock has been released",
      "ORDER_EXPIRED"
    );
  }

  const cleanedReason = rejectionReason.trim();
  const cleanedNotes = (adminNotes || "").trim();
  let overdueDetectedInTx = false;

  const rejectedOrder = await runTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
    }

    const now = new Date();
    if (
      order.orderStatus === ORDER_STATUSES.PENDING_REVIEW &&
      order.reviewDeadline &&
      order.reviewDeadline.getTime() <= now.getTime()
    ) {
      overdueDetectedInTx = true;
      return null;
    }

    if (!canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.REJECTED)) {
      throw AppError.conflict(
        `Order cannot be rejected while in ${order.orderStatus} status`,
        "INVALID_STATUS_TRANSITION"
      );
    }

    const updated = await Order.findOneAndUpdate(
      {
        _id: order._id,
        orderStatus: ORDER_STATUSES.PENDING_REVIEW,
        reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
        reviewDeadline: { $gt: now },
        __v: order.__v,
      },
      {
        $set: {
          orderStatus: ORDER_STATUSES.REJECTED,
          reservationStatus: ORDER_RESERVATION_STATUSES.RELEASED,
          rejectedAt: now,
          reviewedBy: actingUser._id,
          rejectionReason: cleanedReason,
          adminNotes: cleanedNotes,
          lastUpdatedBy: actingUser._id,
          "reservationMetadata.releasedAt": now,
          "reservationMetadata.releaseReason": cleanedReason,
        },
        $push: {
          statusHistory: {
            status: ORDER_STATUSES.REJECTED,
            previousStatus: ORDER_STATUSES.PENDING_REVIEW,
            changedBy: actingUser._id,
            changedByRole: actingUser.role,
            source: ORDER_MUTATION_SOURCES.ADMIN_REJECT,
            reason: cleanedReason,
            changedAt: now,
          },
        },
        $inc: { __v: 1 },
      },
      { session, returnDocument: "after" }
    );

    if (!updated) {
      throw AppError.conflict(
        "Order state changed concurrently during rejection. Please refresh and retry.",
        "CONCURRENT_ORDER_MODIFICATION"
      );
    }

    await releaseStockForOrder({
      orderItems: order.items,
      orderId: order._id,
      orderReference: order.orderReference,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_REJECTION_RELEASE,
      reason: `Admin rejected order ${order.orderReference}: ${cleanedReason}`,
      actingUserId: actingUser._id,
      session,
    });

    if (typeof beforeCommitHook === "function") {
      await beforeCommitHook({ session, order: updated });
    }

    await createNotification({
      recipient: order.shopkeeper,
      title: `Order Rejected: ${order.orderReference}`,
      message: `Your order ${order.orderReference} was rejected: ${cleanedReason}`,
      type: NOTIFICATION_TYPES.ORDER_REJECTED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });

    await recordAuditLog({
      userId: actingUser._id,
      action: "ORDER_REJECTED",
      module: "ORDERS",
      entityType: "Order",
      entityId: order._id,
      description: `Admin rejected order ${order.orderReference}; released ${order.totalBaseEggs} reserved eggs`,
      metadata: {
        orderReference: order.orderReference,
        shopId: order.shop.toString(),
        rejectionReason: cleanedReason,
        adminNotes: cleanedNotes,
        releasedBaseEggs: order.totalBaseEggs,
      },
      ipAddress,
      session,
      throwOnError: true,
    });

    const populated = await loadPopulatedAdminOrder(order._id, session);
    return serializeAdminOrder(populated, { now });
  });

  if (overdueDetectedInTx) {
    await expireOrderById({
      orderId,
      actingUserId: actingUser._id,
      source: ORDER_MUTATION_SOURCES.LAZY_READ_EXPIRY,
      ipAddress,
    });
    throw AppError.conflict(
      "Pending order has expired after 24 hours and reserved stock has been released",
      "ORDER_EXPIRED"
    );
  }

  return rejectedOrder;
};
