import crypto from "crypto";
import mongoose from "mongoose";
import {
  ACCOUNT_STATUSES,
  ADMIN_ROLES,
  NOTIFICATION_TYPES,
} from "../constants/auth.js";
import {
  ASSIGNMENT_HISTORY_OUTCOMES,
  ASSIGNMENT_STATUSES,
  DELIVERY_STATUSES,
  PRICE_SOURCE_LIST,
  RECONCILIATION_STATUSES,
  RESERVATION_STATUSES,
} from "../constants/delivery.js";
import {
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNIT_LIST,
} from "../constants/inventory.js";
import {
  canTransitionOrderReservationStatus,
  canTransitionOrderStatus,
  ORDER_MUTATION_SOURCES,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} from "../constants/order.js";
import { generateDeliveryReference } from "../models/Counter.js";
import Delivery from "../models/Delivery.js";
import InventoryItem from "../models/InventoryItem.js";
import InventoryMovement from "../models/InventoryMovement.js";
import Order from "../models/Order.js";
import Shop, { SHOP_STATUSES } from "../models/Shop.js";
import User from "../models/User.js";
import AppError from "../utils/AppError.js";
import { calculateLineBillablePaise, sumPaise } from "../utils/currency.js";
import { getConversionFactor } from "../utils/inventoryConversions.js";
import { recordAuditLog } from "./auditService.js";
import {
  computeAssignmentExpiryDate,
  getAssignmentExpiryMinutes,
  loadPopulatedDelivery,
  serializeDelivery,
  verifyAndClaimEligibleDriver,
} from "./deliveryService.js";
import { runTransaction } from "./inventoryService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";
import { loadPopulatedAdminOrder, serializeAdminOrder } from "./orderService.js";
import { loadAdminOrderDeliveryContext } from "./orderVisibilityHelpers.js";

const ORDER_RELEASE_MOVEMENT_TYPES = Object.freeze([
  INVENTORY_MOVEMENT_TYPES.ORDER_CANCELLATION_RELEASE,
  INVENTORY_MOVEMENT_TYPES.ORDER_REJECTION_RELEASE,
  INVENTORY_MOVEMENT_TYPES.ORDER_EXPIRY_RELEASE,
]);

const normalizeOptionalIdempotencyKey = (idempotencyKey, payloadKey) => {
  const candidate =
    idempotencyKey !== undefined && idempotencyKey !== null
      ? idempotencyKey
      : payloadKey;

  if (candidate === undefined || candidate === null) {
    return null;
  }
  if (typeof candidate !== "string") {
    throw AppError.badRequest(
      "Idempotency key must be a string",
      "INVALID_IDEMPOTENCY_KEY"
    );
  }
  const trimmed = candidate.trim();
  if (!trimmed) {
    throw AppError.badRequest(
      "Idempotency key cannot be blank",
      "INVALID_IDEMPOTENCY_KEY"
    );
  }
  if (trimmed.length > 120) {
    throw AppError.badRequest(
      "Idempotency key cannot exceed 120 characters",
      "INVALID_IDEMPOTENCY_KEY"
    );
  }
  return trimmed;
};

const computeScopedOrderDeliveryIdempotencyKey = ({
  adminUserId,
  orderId,
  idempotencyKey,
}) => {
  if (!idempotencyKey) {
    return null;
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${adminUserId.toString()}:${orderId.toString()}:${idempotencyKey}`)
    .digest("hex");
  return `o2d:${digest}`;
};

const computeOrderDeliveryFingerprint = ({
  adminUserId,
  orderId,
  deliveryPersonnelId = null,
  deliveryInstructions = "",
  adminNotes = "",
}) =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        adminUserId: adminUserId.toString(),
        orderId: orderId.toString(),
        deliveryPersonnelId: deliveryPersonnelId
          ? deliveryPersonnelId.toString()
          : null,
        deliveryInstructions,
        adminNotes,
      })
    )
    .digest("hex");

const isDuplicateOrConflictRetryableError = (error) => {
  const code = error?.code ?? error?.cause?.code;
  if (code === 11000 || code === 112) {
    return true;
  }
  if (
    error instanceof AppError &&
    error.code === "CONCURRENT_ORDER_MODIFICATION"
  ) {
    return true;
  }
  return Boolean(error?.hasErrorLabel?.("TransientTransactionError"));
};

const buildValidatedShopSnapshot = (orderSnapshot, shopDoc) => {
  const shopName = orderSnapshot?.shopName?.trim?.() || "";
  const ownerName = orderSnapshot?.ownerName?.trim?.() || "";
  const phone = orderSnapshot?.phone?.trim?.() || "";
  const address = orderSnapshot?.address?.trim?.() || "";
  const area = orderSnapshot?.area?.trim?.() ?? "";
  const city = orderSnapshot?.city?.trim?.() ?? "";
  const state = orderSnapshot?.state?.trim?.() ?? "";
  const pincode = orderSnapshot?.pincode?.trim?.() ?? "";

  if (!shopName || !ownerName || !phone || !address) {
    throw AppError.conflict(
      "Order shop snapshot is incomplete and cannot generate a delivery",
      "INVALID_ORDER_SNAPSHOT"
    );
  }

  return {
    shopName,
    ownerName,
    phone,
    address,
    area,
    city,
    state,
    pincode,
    latitude: shopDoc.latitude ?? null,
    longitude: shopDoc.longitude ?? null,
  };
};

const validateAndMapOrderItemsToDeliveryItems = async ({
  order,
  session,
}) => {
  if (!Array.isArray(order.items) || order.items.length === 0) {
    throw AppError.conflict(
      "Order has no item snapshots and cannot generate a delivery",
      "INVALID_ORDER_SNAPSHOT"
    );
  }

  const meta = order.reservationMetadata;
  const expectedPrefix = `order:${order._id.toString()}`;
  if (
    !meta ||
    !meta.reservedAt ||
    meta.releasedAt ||
    meta.transferredAt ||
    meta.transferredToDelivery ||
    typeof meta.operationKeyPrefix !== "string" ||
    meta.operationKeyPrefix.trim() !== expectedPrefix
  ) {
    throw AppError.conflict(
      "Order reservation metadata is incomplete, released, or already transferred",
      "INVALID_ORDER_RESERVATION"
    );
  }

  const existingReleaseMovement = await InventoryMovement.findOne({
    referenceType: "ORDER",
    referenceId: order._id,
    movementType: { $in: ORDER_RELEASE_MOVEMENT_TYPES },
  })
    .session(session)
    .select("_id movementType")
    .lean();

  if (existingReleaseMovement) {
    throw AppError.conflict(
      "Order inventory reservation has already been released",
      "INVALID_ORDER_RESERVATION"
    );
  }

  const seenItemIds = new Set();
  const deliveryItems = [];
  const lineTotals = [];
  let computedTotalBaseEggs = 0;

  for (const item of order.items) {
    const inventoryItemId = item?.inventoryItem?.toString?.() || "";
    if (!mongoose.Types.ObjectId.isValid(inventoryItemId)) {
      throw AppError.conflict(
        "Order item snapshot contains an invalid inventory reference",
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    if (seenItemIds.has(inventoryItemId)) {
      throw AppError.conflict(
        "Order contains duplicate inventory item snapshots",
        "INVALID_ORDER_SNAPSHOT"
      );
    }
    seenItemIds.add(inventoryItemId);

    const itemNameSnapshot = item?.itemName?.trim?.() || "";
    const eggTypeSnapshot = item?.eggType?.trim?.() || "";
    const gradeSnapshot = item?.grade?.trim?.() ?? "";

    if (!itemNameSnapshot || !eggTypeSnapshot) {
      throw AppError.conflict(
        "Order item snapshot is missing required product metadata",
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    if (!INVENTORY_UNIT_LIST.includes(item.requestedUnit)) {
      throw AppError.conflict(
        `Order item snapshot has unsupported unit "${item.requestedUnit}"`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    if (
      !Number.isSafeInteger(item.requestedQuantity) ||
      item.requestedQuantity < 1 ||
      !Number.isSafeInteger(item.baseEggs) ||
      item.baseEggs < 1
    ) {
      throw AppError.conflict(
        `Order item snapshot for "${itemNameSnapshot}" has invalid quantity values`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    let conversionFactorUsed;
    try {
      conversionFactorUsed = getConversionFactor(
        item.packagingSnapshot,
        item.requestedUnit
      );
    } catch {
      throw AppError.conflict(
        `Order item snapshot for "${itemNameSnapshot}" has invalid packaging metadata`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    if (conversionFactorUsed * item.requestedQuantity !== item.baseEggs) {
      throw AppError.conflict(
        `Order item snapshot conversion check failed for "${itemNameSnapshot}"`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    if (
      !PRICE_SOURCE_LIST.includes(item.priceSource) ||
      !Number.isSafeInteger(item.pricePerEggPaise) ||
      item.pricePerEggPaise < 1 ||
      !Number.isSafeInteger(item.unitPricePaise) ||
      item.unitPricePaise < 1 ||
      !Number.isSafeInteger(item.lineTotalPaise) ||
      item.lineTotalPaise < 1
    ) {
      throw AppError.conflict(
        `Order item snapshot for "${itemNameSnapshot}" has invalid pricing metadata`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    let expectedUnitPricePaise;
    let expectedLineTotalPaise;
    try {
      expectedUnitPricePaise = calculateLineBillablePaise(
        conversionFactorUsed,
        item.pricePerEggPaise
      );
      expectedLineTotalPaise = calculateLineBillablePaise(
        item.baseEggs,
        item.pricePerEggPaise
      );
    } catch {
      throw AppError.conflict(
        `Order item snapshot pricing overflows integer bounds for "${itemNameSnapshot}"`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    if (
      expectedUnitPricePaise !== item.unitPricePaise ||
      expectedLineTotalPaise !== item.lineTotalPaise
    ) {
      throw AppError.conflict(
        `Order item snapshot totals do not reconcile for "${itemNameSnapshot}"`,
        "INVALID_ORDER_SNAPSHOT"
      );
    }

    const inventoryDoc = await InventoryItem.findById(item.inventoryItem)
      .session(session)
      .select("itemName availableBaseEggs reservedBaseEggs totalBaseEggs")
      .lean();

    if (!inventoryDoc) {
      throw AppError.conflict(
        `Referenced inventory item for "${itemNameSnapshot}" no longer exists`,
        "INVALID_ORDER_RESERVATION"
      );
    }

    if (
      inventoryDoc.availableBaseEggs + inventoryDoc.reservedBaseEggs !==
      inventoryDoc.totalBaseEggs
    ) {
      throw AppError.conflict(
        `Inventory conservation invariant violated for "${inventoryDoc.itemName}"`,
        "INVENTORY_INVARIANT_VIOLATION"
      );
    }

    if (inventoryDoc.reservedBaseEggs < item.baseEggs) {
      throw AppError.conflict(
        `Reserved inventory is insufficient to fulfill "${inventoryDoc.itemName}" for this order`,
        "INVALID_ORDER_RESERVATION"
      );
    }

    const expectedOperationKey = `${expectedPrefix}:${INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION}:${inventoryItemId}`;
    const reservationMovement = await InventoryMovement.findOne({
      referenceType: "ORDER",
      referenceId: order._id,
      inventoryItem: item.inventoryItem,
      movementType: INVENTORY_MOVEMENT_TYPES.ORDER_RESERVATION,
      operationKey: expectedOperationKey,
    })
      .session(session)
      .select("baseQuantityDelta")
      .lean();

    if (
      !reservationMovement ||
      reservationMovement.baseQuantityDelta !== -item.baseEggs
    ) {
      throw AppError.conflict(
        `Order reservation ledger record for "${itemNameSnapshot}" is missing or inconsistent`,
        "INVALID_ORDER_RESERVATION"
      );
    }

    computedTotalBaseEggs += item.baseEggs;
    lineTotals.push(item.lineTotalPaise);

    deliveryItems.push({
      inventoryItem: item.inventoryItem,
      itemNameSnapshot,
      eggTypeSnapshot,
      gradeSnapshot,
      requestedQuantity: item.requestedQuantity,
      requestedUnit: item.requestedUnit,
      conversionFactorUsed,
      packagingSnapshot: {
        eggsPerTray: item.packagingSnapshot.eggsPerTray,
        traysPerBox: item.packagingSnapshot.traysPerBox,
        traysPerRack: item.packagingSnapshot.traysPerRack,
      },
      neededEggs: item.baseEggs,
      dispatchedEggs: 0,
      pricePerEggPaise: item.pricePerEggPaise,
      priceSource: item.priceSource,
      priceOverrideReason: null,
      priceOverriddenBy: null,
      priceOverriddenAt: null,
    });
  }

  let summedPaise;
  try {
    summedPaise = sumPaise(lineTotals);
  } catch {
    throw AppError.conflict(
      "Order item totals overflow safe integer currency range",
      "INVALID_ORDER_SNAPSHOT"
    );
  }

  if (
    computedTotalBaseEggs !== order.totalBaseEggs ||
    summedPaise !== order.subtotalPaise ||
    order.subtotalPaise !== order.totalPaise
  ) {
    throw AppError.conflict(
      "Order summary totals do not reconcile with item snapshots",
      "INVALID_ORDER_SNAPSHOT"
    );
  }

  return deliveryItems;
};

const loadReplayDocuments = async ({
  deliveryId,
  orderId,
  session = null,
  now = new Date(),
}) => {
  const populatedDelivery = await loadPopulatedDelivery(deliveryId, session);
  const populatedOrder = await loadPopulatedAdminOrder(orderId, session);
  if (!populatedDelivery || !populatedOrder) {
    return null;
  }
  const deliveryContext =
    populatedDelivery.reconciliationStatus === RECONCILIATION_STATUSES.APPROVED
      ? await loadAdminOrderDeliveryContext([populatedOrder], session)
      : null;

  return {
    order: serializeAdminOrder(populatedOrder, {
      now,
      ...(deliveryContext
        ? { deliveryContext }
        : { linkedDelivery: populatedDelivery }),
    }),
    delivery: serializeDelivery(populatedDelivery, { now }),
    idempotentReplay: true,
  };
};

export const createDeliveryFromOrder = async ({
  orderId,
  actingUser,
  payload = {},
  idempotencyKey = null,
  ipAddress = null,
  now = null,
  beforeCommitHook = null,
  hooks = null,
}) => {
  if (!actingUser?._id || !ADMIN_ROLES.includes(actingUser.role)) {
    throw AppError.forbidden(
      "Only authorized admins can create deliveries from approved orders"
    );
  }

  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId.toString())) {
    throw AppError.badRequest("Invalid order ID", "INVALID_ORDER_ID");
  }

  const normalizedOrderId = new mongoose.Types.ObjectId(orderId.toString());

  const requestedDriverId =
    payload?.deliveryPersonnelId !== undefined &&
    payload?.deliveryPersonnelId !== null &&
    String(payload.deliveryPersonnelId).trim() !== ""
      ? String(payload.deliveryPersonnelId).trim()
      : null;

  if (requestedDriverId && !mongoose.Types.ObjectId.isValid(requestedDriverId)) {
    throw AppError.badRequest(
      "Invalid delivery personnel ID",
      "INVALID_DELIVERY_PERSONNEL_ID"
    );
  }

  const deliveryInstructions =
    typeof payload?.deliveryInstructions === "string"
      ? payload.deliveryInstructions.trim()
      : "";
  const adminNotes =
    typeof payload?.adminNotes === "string" ? payload.adminNotes.trim() : "";

  const effectiveIdempotencyKey = normalizeOptionalIdempotencyKey(
    idempotencyKey,
    payload?.idempotencyKey
  );

  const scopedIdempotencyKey = computeScopedOrderDeliveryIdempotencyKey({
    adminUserId: actingUser._id,
    orderId: normalizedOrderId,
    idempotencyKey: effectiveIdempotencyKey,
  });

  const requestFingerprint = computeOrderDeliveryFingerprint({
    adminUserId: actingUser._id,
    orderId: normalizedOrderId,
    deliveryPersonnelId: requestedDriverId,
    deliveryInstructions,
    adminNotes,
  });

  const effectiveNow = now ? new Date(now) : new Date();

  if (scopedIdempotencyKey) {
    const existingReplay = await Delivery.findOne({
      idempotencyKey: scopedIdempotencyKey,
    })
      .select("_id sourceOrder requestFingerprint")
      .lean();

    if (existingReplay) {
      if (existingReplay.requestFingerprint !== requestFingerprint) {
        throw AppError.conflict(
          "Idempotency key has already been used with a different delivery creation payload",
          "IDEMPOTENCY_KEY_REUSED"
        );
      }
      if (
        existingReplay.sourceOrder?.toString?.() !==
        normalizedOrderId.toString()
      ) {
        throw AppError.conflict(
          "Idempotency key does not match the target order",
          "IDEMPOTENCY_KEY_REUSED"
        );
      }
      const replayResult = await loadReplayDocuments({
        deliveryId: existingReplay._id,
        orderId: normalizedOrderId,
        now: effectiveNow,
      });
      if (replayResult) {
        return replayResult;
      }
    }
  }

  const deliveryId = new mongoose.Types.ObjectId();
  const deliveryReference = await generateDeliveryReference(effectiveNow);

  try {
    return await runTransaction(async (session) => {
      const txNow = now ? new Date(now) : new Date();

      const adminDoc = await User.findById(actingUser._id)
        .session(session)
        .select("fullName role accountStatus")
        .lean();

      if (
        !adminDoc ||
        !ADMIN_ROLES.includes(adminDoc.role) ||
        adminDoc.accountStatus !== ACCOUNT_STATUSES.ACTIVE
      ) {
        throw AppError.forbidden(
          "Authenticated admin account is inactive or lacks permission"
        );
      }

      if (scopedIdempotencyKey) {
        const existingByKey = await Delivery.findOne({
          idempotencyKey: scopedIdempotencyKey,
        })
          .session(session)
          .select("_id sourceOrder requestFingerprint")
          .lean();

        if (existingByKey) {
          if (existingByKey.requestFingerprint !== requestFingerprint) {
            throw AppError.conflict(
              "Idempotency key has already been used with a different delivery creation payload",
              "IDEMPOTENCY_KEY_REUSED"
            );
          }
          if (
            existingByKey.sourceOrder?.toString?.() !==
            normalizedOrderId.toString()
          ) {
            throw AppError.conflict(
              "Idempotency key does not match the target order",
              "IDEMPOTENCY_KEY_REUSED"
            );
          }
          const replayResult = await loadReplayDocuments({
            deliveryId: existingByKey._id,
            orderId: normalizedOrderId,
            session,
            now: txNow,
          });
          if (replayResult) {
            return replayResult;
          }
        }
      }

      const order = await Order.findById(normalizedOrderId).session(session);
      if (!order) {
        throw AppError.notFound("Order not found", "ORDER_NOT_FOUND");
      }

      const existingDeliveryForOrder = await Delivery.findOne({
        sourceOrder: order._id,
      })
        .session(session)
        .select("_id deliveryStatus idempotencyKey requestFingerprint")
        .lean();

      if (existingDeliveryForOrder) {
        if (
          scopedIdempotencyKey &&
          existingDeliveryForOrder.idempotencyKey === scopedIdempotencyKey
        ) {
          if (existingDeliveryForOrder.requestFingerprint !== requestFingerprint) {
            throw AppError.conflict(
              "Idempotency key has already been used with a different delivery creation payload",
              "IDEMPOTENCY_KEY_REUSED"
            );
          }
          const replayResult = await loadReplayDocuments({
            deliveryId: existingDeliveryForOrder._id,
            orderId: order._id,
            session,
            now: txNow,
          });
          if (replayResult) {
            return replayResult;
          }
        }

        if (
          existingDeliveryForOrder.deliveryStatus === DELIVERY_STATUSES.CANCELLED
        ) {
          throw AppError.conflict(
            "A cancelled delivery already exists for this order and cannot be recreated",
            "ORDER_DELIVERY_RECREATION_FORBIDDEN"
          );
        }

        throw AppError.conflict(
          "A delivery has already been created for this order",
          "DELIVERY_ALREADY_CREATED_FOR_ORDER"
        );
      }

      if (order.linkedDelivery !== null && order.linkedDelivery !== undefined) {
        throw AppError.conflict(
          "A delivery is already linked to this order",
          "DELIVERY_ALREADY_CREATED_FOR_ORDER"
        );
      }

      if (
        order.orderStatus !== ORDER_STATUSES.APPROVED ||
        !canTransitionOrderStatus(
          order.orderStatus,
          ORDER_STATUSES.DELIVERY_CREATED
        )
      ) {
        throw AppError.conflict(
          `Order cannot create a delivery while in ${order.orderStatus} status`,
          "ORDER_NOT_ELIGIBLE"
        );
      }

      if (order.expiredAt || order.rejectedAt || order.cancelledAt) {
        throw AppError.conflict(
          "Order is no longer active for delivery creation",
          "ORDER_NOT_ELIGIBLE"
        );
      }

      if (
        order.reservationStatus !== ORDER_RESERVATION_STATUSES.RESERVED ||
        !canTransitionOrderReservationStatus(
          order.reservationStatus,
          ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY
        )
      ) {
        throw AppError.conflict(
          `Order does not hold an active reservation (status: ${order.reservationStatus})`,
          "INVALID_ORDER_RESERVATION"
        );
      }

      if (
        !order.orderReference ||
        typeof order.orderReference !== "string" ||
        !order.orderReference.trim()
      ) {
        throw AppError.conflict(
          "Order is missing a valid order reference",
          "INVALID_ORDER_SNAPSHOT"
        );
      }

      const shop = await Shop.findById(order.shop).session(session);
      if (!shop || shop.status !== SHOP_STATUSES.ACTIVE) {
        throw AppError.conflict(
          "Deliveries cannot be created for orders belonging to an inactive or missing shop",
          "INACTIVE_SHOP"
        );
      }

      const shopSnapshot = buildValidatedShopSnapshot(order.shopSnapshot, shop);
      const deliveryItems = await validateAndMapOrderItemsToDeliveryItems({
        order,
        session,
      });

      let claimedDriver = null;
      if (requestedDriverId) {
        claimedDriver = await verifyAndClaimEligibleDriver({
          driverId: requestedDriverId,
          session,
        });
        if (typeof hooks?.afterDriverClaim === "function") {
          await hooks.afterDriverClaim({ session, claimedDriver, order });
        }
      }

      const assignmentExpiresAt = claimedDriver
        ? computeAssignmentExpiryDate(txNow)
        : null;

      const [createdDelivery] = await Delivery.create(
        [
          {
            _id: deliveryId,
            deliveryReference,
            shop: shop._id,
            shopSnapshot,
            assignedDeliveryPersonnel: claimedDriver ? claimedDriver._id : null,
            createdBy: actingUser._id,
            lastUpdatedBy: actingUser._id,
            items: deliveryItems,
            totalRequestedBaseEggs: order.totalBaseEggs,
            deliveryStatus: claimedDriver
              ? DELIVERY_STATUSES.ASSIGNED
              : DELIVERY_STATUSES.RESERVED,
            assignmentStatus: claimedDriver
              ? ASSIGNMENT_STATUSES.PENDING_ACCEPTANCE
              : ASSIGNMENT_STATUSES.UNASSIGNED,
            reservationStatus: RESERVATION_STATUSES.RESERVED,
            assignmentCycle: 1,
            assignedAt: claimedDriver ? txNow : null,
            assignmentExpiresAt,
            deliveryInstructions,
            adminNotes,
            idempotencyKey: scopedIdempotencyKey,
            sourceOrder: order._id,
            sourceOrderReference: order.orderReference,
            requestFingerprint,
            assignmentHistory: claimedDriver
              ? [
                  {
                    cycle: 1,
                    deliveryPersonnel: claimedDriver._id,
                    assignedBy: actingUser._id,
                    assignedAt: txNow,
                    expiresAt: assignmentExpiresAt,
                    outcome: ASSIGNMENT_HISTORY_OUTCOMES.PENDING,
                    respondedAt: null,
                    reason: null,
                  },
                ]
              : [],
          },
        ],
        { session }
      );

      if (typeof hooks?.afterDeliveryCreate === "function") {
        await hooks.afterDeliveryCreate({ session, createdDelivery, order });
      }

      const statusReason = claimedDriver
        ? `Delivery ${deliveryReference} created and manually assigned to ${claimedDriver.fullName}`
        : `Delivery ${deliveryReference} created awaiting manual driver assignment`;

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          orderStatus: ORDER_STATUSES.APPROVED,
          reservationStatus: ORDER_RESERVATION_STATUSES.RESERVED,
          linkedDelivery: null,
          __v: order.__v,
        },
        {
          $set: {
            orderStatus: ORDER_STATUSES.DELIVERY_CREATED,
            reservationStatus:
              ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
            linkedDelivery: deliveryId,
            linkedDeliveryReference: deliveryReference,
            deliveryCreatedAt: txNow,
            lastUpdatedBy: actingUser._id,
            "reservationMetadata.transferredAt": txNow,
            "reservationMetadata.transferredToDelivery": deliveryId,
          },
          $push: {
            statusHistory: {
              status: ORDER_STATUSES.DELIVERY_CREATED,
              previousStatus: ORDER_STATUSES.APPROVED,
              changedBy: actingUser._id,
              changedByRole: adminDoc.role,
              source: ORDER_MUTATION_SOURCES.DELIVERY_CREATED,
              reason: statusReason,
              changedAt: txNow,
            },
          },
          $inc: { __v: 1 },
        },
        { session, returnDocument: "after" }
      );

      if (!updatedOrder) {
        throw AppError.conflict(
          "Order state changed concurrently during delivery creation. Please refresh and retry.",
          "CONCURRENT_ORDER_MODIFICATION"
        );
      }

      if (typeof hooks?.afterOrderUpdate === "function") {
        await hooks.afterOrderUpdate({ session, updatedOrder, createdDelivery });
      }

      await recordAuditLog({
        userId: actingUser._id,
        action: "ORDER_DELIVERY_CREATED",
        module: "ORDERS",
        entityType: "Order",
        entityId: order._id,
        description: `Created delivery ${deliveryReference} from approved order ${order.orderReference} (${order.totalBaseEggs} reserved eggs transferred)`,
        metadata: {
          orderId: order._id.toString(),
          orderReference: order.orderReference,
          deliveryId: deliveryId.toString(),
          deliveryReference,
          deliveryPersonnelId: claimedDriver?._id?.toString?.() || null,
          idempotencyKey: scopedIdempotencyKey || null,
          createdAt: txNow,
        },
        ipAddress,
        session,
        throwOnError: true,
      });

      if (typeof hooks?.afterAuditLog === "function") {
        await hooks.afterAuditLog({ session, updatedOrder, createdDelivery });
      }

      await notifyActiveAdmins({
        title: `Delivery Created for Order ${order.orderReference}`,
        message: claimedDriver
          ? `Order ${order.orderReference} was converted to delivery ${deliveryReference} and assigned to ${claimedDriver.fullName}.`
          : `Order ${order.orderReference} was converted to delivery ${deliveryReference} awaiting manual driver assignment.`,
        type: NOTIFICATION_TYPES.ORDER_DELIVERY_CREATED,
        relatedEntityType: "Order",
        relatedEntityId: order._id,
        session,
        throwOnError: true,
      });

      if (claimedDriver) {
        await createNotification({
          recipient: claimedDriver._id,
          title: `New Delivery Assignment: ${deliveryReference}`,
          message: `Assigned delivery for ${shop.shopName} (${order.totalBaseEggs} eggs). Please accept or reject within ${getAssignmentExpiryMinutes()} minutes.`,
          type: NOTIFICATION_TYPES.DELIVERY_ASSIGNED,
          relatedEntityType: "Delivery",
          relatedEntityId: deliveryId,
          session,
          throwOnError: true,
        });
      }

      if (typeof hooks?.afterNotifications === "function") {
        await hooks.afterNotifications({ session, updatedOrder, createdDelivery });
      }

      if (typeof beforeCommitHook === "function") {
        await beforeCommitHook({
          session,
          order: updatedOrder,
          delivery: createdDelivery,
        });
      }

      const populatedDelivery = await loadPopulatedDelivery(deliveryId, session);
      const populatedOrder = await loadPopulatedAdminOrder(order._id, session);

      return {
        order: serializeAdminOrder(populatedOrder, {
          now: txNow,
          linkedDelivery: populatedDelivery,
        }),
        delivery: serializeDelivery(populatedDelivery, { now: txNow }),
        idempotentReplay: false,
      };
    });
  } catch (error) {
    if (isDuplicateOrConflictRetryableError(error)) {
      const existingByKey = scopedIdempotencyKey
        ? await Delivery.findOne({ idempotencyKey: scopedIdempotencyKey })
            .select("_id sourceOrder requestFingerprint")
            .lean()
        : null;

      if (existingByKey) {
        if (existingByKey.requestFingerprint !== requestFingerprint) {
          throw AppError.conflict(
            "Idempotency key has already been used with a different delivery creation payload",
            "IDEMPOTENCY_KEY_REUSED"
          );
        }
        const replayResult = await loadReplayDocuments({
          deliveryId: existingByKey._id,
          orderId: normalizedOrderId,
          now: effectiveNow,
        });
        if (replayResult) {
          return replayResult;
        }
      }

      const existingByOrder = await Delivery.findOne({
        sourceOrder: normalizedOrderId,
      })
        .select("_id deliveryStatus idempotencyKey requestFingerprint")
        .lean();

      if (existingByOrder) {
        if (
          scopedIdempotencyKey &&
          existingByOrder.idempotencyKey === scopedIdempotencyKey
        ) {
          if (existingByOrder.requestFingerprint !== requestFingerprint) {
            throw AppError.conflict(
              "Idempotency key has already been used with a different delivery creation payload",
              "IDEMPOTENCY_KEY_REUSED"
            );
          }
          const replayResult = await loadReplayDocuments({
            deliveryId: existingByOrder._id,
            orderId: normalizedOrderId,
            now: effectiveNow,
          });
          if (replayResult) {
            return replayResult;
          }
        }

        if (existingByOrder.deliveryStatus === DELIVERY_STATUSES.CANCELLED) {
          throw AppError.conflict(
            "A cancelled delivery already exists for this order and cannot be recreated",
            "ORDER_DELIVERY_RECREATION_FORBIDDEN"
          );
        }

        throw AppError.conflict(
          "A delivery has already been created for this order",
          "DELIVERY_ALREADY_CREATED_FOR_ORDER"
        );
      }

      if (
        error instanceof AppError &&
        error.code === "CONCURRENT_ORDER_MODIFICATION"
      ) {
        throw error;
      }
    }

    throw error;
  }
};
