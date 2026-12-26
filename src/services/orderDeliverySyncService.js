import { NOTIFICATION_TYPES, ROLES } from "../constants/auth.js";
import {
  canTransitionOrderReservationStatus,
  canTransitionOrderStatus,
  ORDER_FULFILLMENT_OUTCOMES,
  ORDER_MUTATION_SOURCES,
  ORDER_RESERVATION_STATUSES,
  ORDER_STATUSES,
} from "../constants/order.js";
import Order from "../models/Order.js";
import AppError from "../utils/AppError.js";
import { recordAuditLog } from "./auditService.js";
import { createNotification, notifyActiveAdmins } from "./notificationService.js";

export const verifyLinkedOrderForDeliveryTx = async ({
  delivery,
  expectedOrderStatus = null,
  expectedOrderReservationStatus = null,
  session,
}) => {
  if (!delivery?.sourceOrder) {
    return null;
  }

  const order = await Order.findById(delivery.sourceOrder).session(session);
  if (!order) {
    throw AppError.conflict(
      "Linked order referenced by this delivery was not found",
      "LINKED_ORDER_NOT_FOUND"
    );
  }

  if (
    !order.linkedDelivery ||
    order.linkedDelivery.toString() !== delivery._id.toString()
  ) {
    throw AppError.conflict(
      "Linked order does not reference this delivery",
      "ORDER_DELIVERY_LINK_MISMATCH"
    );
  }

  if (expectedOrderStatus && order.orderStatus !== expectedOrderStatus) {
    throw AppError.conflict(
      `Linked order is in ${order.orderStatus} status (expected ${expectedOrderStatus})`,
      "INVALID_ORDER_LIFECYCLE_STATE"
    );
  }

  if (
    expectedOrderReservationStatus &&
    order.reservationStatus !== expectedOrderReservationStatus
  ) {
    throw AppError.conflict(
      `Linked order reservation is ${order.reservationStatus} (expected ${expectedOrderReservationStatus})`,
      "INVALID_ORDER_RESERVATION"
    );
  }

  return order;
};

export const computeOrderFulfillmentSummary = ({
  order,
  delivery,
  reconciliation,
  billing,
}) => {
  if (!order || order.linkedDelivery?.toString?.() !== delivery?._id?.toString?.()) {
    throw AppError.conflict(
      "Linked order and delivery references do not match",
      "ORDER_DELIVERY_LINK_MISMATCH"
    );
  }

  const totals = reconciliation?.totals;
  const dispatchedEggs = totals?.dispatchedEggs;
  const deliveredEggs = totals?.deliveredEggs;
  const undeliveredEggs = totals?.undeliveredEggs;
  const damagedEggs = totals?.damagedEggs;

  for (const [label, value] of [
    ["dispatchedEggs", dispatchedEggs],
    ["deliveredEggs", deliveredEggs],
    ["undeliveredEggs", undeliveredEggs],
    ["damagedEggs", damagedEggs],
  ]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw AppError.conflict(
        `Invalid reconciliation fulfillment quantity for ${label}`,
        "INVALID_FULFILLMENT_COUNTS"
      );
    }
  }

  if (dispatchedEggs < 1) {
    throw AppError.conflict(
      "Reconciliation dispatched quantity must be positive",
      "INVALID_FULFILLMENT_COUNTS"
    );
  }

  if (deliveredEggs + undeliveredEggs + damagedEggs !== dispatchedEggs) {
    throw AppError.conflict(
      "Reconciled delivered, undelivered, and damaged eggs do not balance with dispatched eggs",
      "INVALID_FULFILLMENT_COUNTS"
    );
  }

  const deliveryDispatchedSum = (delivery.items || []).reduce(
    (sum, item) => sum + (item.dispatchedEggs ?? 0),
    0
  );
  if (deliveryDispatchedSum !== dispatchedEggs) {
    throw AppError.conflict(
      "Reconciled dispatched quantity does not match delivery dispatched items",
      "INVALID_FULFILLMENT_COUNTS"
    );
  }

  if (
    !billing?.pricingConfigured ||
    !Number.isSafeInteger(billing?.totalAmountDuePaise) ||
    billing.totalAmountDuePaise < 0
  ) {
    throw AppError.conflict(
      "Authoritative integer paise billing is required before completing an order delivery",
      "INVALID_ORDER_BILLING"
    );
  }

  let outcome;
  if (deliveredEggs === 0) {
    outcome = ORDER_FULFILLMENT_OUTCOMES.FAILED_DELIVERY;
  } else if (
    deliveredEggs === dispatchedEggs &&
    undeliveredEggs === 0 &&
    damagedEggs === 0
  ) {
    outcome = ORDER_FULFILLMENT_OUTCOMES.FULL;
  } else {
    outcome = ORDER_FULFILLMENT_OUTCOMES.PARTIAL;
  }

  return {
    outcome,
    dispatchedEggs,
    deliveredEggs,
    undeliveredEggs,
    damagedEggs,
    billablePaise: billing.totalAmountDuePaise,
  };
};

export const syncOrderOnDeliveryCancelledTx = async ({
  delivery,
  actingUser,
  reason,
  now,
  assignedDriverId = null,
  session,
}) => {
  const order = await verifyLinkedOrderForDeliveryTx({
    delivery,
    expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
    expectedOrderReservationStatus:
      ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
    session,
  });

  if (
    !canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.CANCELLED) ||
    !canTransitionOrderReservationStatus(
      order.reservationStatus,
      ORDER_RESERVATION_STATUSES.RELEASED
    )
  ) {
    throw AppError.conflict(
      `Order cannot transition to CANCELLED from (${order.orderStatus} / ${order.reservationStatus})`,
      "INVALID_ORDER_LIFECYCLE_STATE"
    );
  }

  const actorRole = actingUser?.role || ROLES.ADMIN;
  const updatedOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      linkedDelivery: delivery._id,
      orderStatus: ORDER_STATUSES.DELIVERY_CREATED,
      reservationStatus: ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
      __v: order.__v,
    },
    {
      $set: {
        orderStatus: ORDER_STATUSES.CANCELLED,
        reservationStatus: ORDER_RESERVATION_STATUSES.RELEASED,
        cancelledAt: now,
        cancellationReason: reason,
        lastUpdatedBy: actingUser._id,
        "reservationMetadata.releasedAt": now,
        "reservationMetadata.releaseReason": reason,
      },
      $push: {
        statusHistory: {
          status: ORDER_STATUSES.CANCELLED,
          previousStatus: ORDER_STATUSES.DELIVERY_CREATED,
          changedBy: actingUser._id,
          changedByRole: actorRole,
          source: ORDER_MUTATION_SOURCES.DELIVERY_CANCELLED,
          reason,
          changedAt: now,
        },
      },
      $inc: { __v: 1 },
    },
    { session, returnDocument: "after" }
  );

  if (!updatedOrder) {
    throw AppError.conflict(
      "Order state changed concurrently during delivery cancellation. Please retry.",
      "CONCURRENT_ORDER_MODIFICATION"
    );
  }

  await recordAuditLog({
    userId: actingUser._id,
    action: "ORDER_CANCELLED",
    module: "ORDERS",
    entityType: "Order",
    entityId: order._id,
    description: `Order ${order.orderReference} cancelled atomically with pre-dispatch delivery ${delivery.deliveryReference}; released ${order.totalBaseEggs} reserved eggs`,
    metadata: {
      orderId: order._id.toString(),
      orderReference: order.orderReference,
      deliveryId: delivery._id.toString(),
      deliveryReference: delivery.deliveryReference,
      assignmentCycle: delivery.assignmentCycle,
      previousDeliveryPersonnelId: assignedDriverId?.toString?.() || null,
      releasedBaseEggs: order.totalBaseEggs,
      reason,
      source: ORDER_MUTATION_SOURCES.DELIVERY_CANCELLED,
    },
    ipAddress: null,
    session,
    throwOnError: true,
  });

  await notifyActiveAdmins({
    title: `Order Cancelled: ${order.orderReference}`,
    message: `Order ${order.orderReference} and pre-dispatch delivery ${delivery.deliveryReference} were cancelled. Reserved inventory (${order.totalBaseEggs} eggs) has been released.`,
    type: NOTIFICATION_TYPES.ORDER_CANCELLED,
    relatedEntityType: "Order",
    relatedEntityId: order._id,
    session,
    throwOnError: true,
  });

  if (order.shopkeeper) {
    await createNotification({
      recipient: order.shopkeeper,
      title: `Order Cancelled: ${order.orderReference}`,
      message: `Your order ${order.orderReference} (${delivery.deliveryReference}) was cancelled prior to dispatch.`,
      type: NOTIFICATION_TYPES.ORDER_CANCELLED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });
  }

  return updatedOrder;
};

export const syncOrderOnDeliveryDispatchedTx = async ({
  delivery,
  actingUser,
  now,
  session,
}) => {
  const order = await verifyLinkedOrderForDeliveryTx({
    delivery,
    expectedOrderStatus: ORDER_STATUSES.DELIVERY_CREATED,
    expectedOrderReservationStatus:
      ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
    session,
  });

  if (
    !canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.DISPATCHED) ||
    !canTransitionOrderReservationStatus(
      order.reservationStatus,
      ORDER_RESERVATION_STATUSES.DISPATCHED
    )
  ) {
    throw AppError.conflict(
      `Order cannot transition to DISPATCHED from (${order.orderStatus} / ${order.reservationStatus})`,
      "INVALID_ORDER_LIFECYCLE_STATE"
    );
  }

  const actorRole = actingUser?.role || ROLES.ADMIN;
  const updatedOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      linkedDelivery: delivery._id,
      orderStatus: ORDER_STATUSES.DELIVERY_CREATED,
      reservationStatus: ORDER_RESERVATION_STATUSES.TRANSFERRED_TO_DELIVERY,
      __v: order.__v,
    },
    {
      $set: {
        orderStatus: ORDER_STATUSES.DISPATCHED,
        reservationStatus: ORDER_RESERVATION_STATUSES.DISPATCHED,
        dispatchedAt: now,
        lastUpdatedBy: actingUser._id,
      },
      $push: {
        statusHistory: {
          status: ORDER_STATUSES.DISPATCHED,
          previousStatus: ORDER_STATUSES.DELIVERY_CREATED,
          changedBy: actingUser._id,
          changedByRole: actorRole,
          source: ORDER_MUTATION_SOURCES.DELIVERY_DISPATCHED,
          reason: `Delivery ${delivery.deliveryReference} dispatched from warehouse`,
          changedAt: now,
        },
      },
      $inc: { __v: 1 },
    },
    { session, returnDocument: "after" }
  );

  if (!updatedOrder) {
    throw AppError.conflict(
      "Order state changed concurrently during warehouse dispatch. Please retry.",
      "CONCURRENT_ORDER_MODIFICATION"
    );
  }

  await recordAuditLog({
    userId: actingUser._id,
    action: "ORDER_DISPATCHED",
    module: "ORDERS",
    entityType: "Order",
    entityId: order._id,
    description: `Order ${order.orderReference} dispatched via delivery ${delivery.deliveryReference} (${delivery.totalRequestedBaseEggs} eggs deducted from stock)`,
    metadata: {
      orderId: order._id.toString(),
      orderReference: order.orderReference,
      deliveryId: delivery._id.toString(),
      deliveryReference: delivery.deliveryReference,
      assignmentCycle: delivery.assignmentCycle,
      dispatchedAt: now,
      totalDispatchedBaseEggs: delivery.totalRequestedBaseEggs,
      source: ORDER_MUTATION_SOURCES.DELIVERY_DISPATCHED,
    },
    ipAddress: null,
    session,
    throwOnError: true,
  });

  await notifyActiveAdmins({
    title: `Order Dispatched: ${order.orderReference}`,
    message: `Order ${order.orderReference} (${delivery.deliveryReference}) has been dispatched from the warehouse.`,
    type: NOTIFICATION_TYPES.ORDER_DISPATCHED,
    relatedEntityType: "Order",
    relatedEntityId: order._id,
    session,
    throwOnError: true,
  });

  if (order.shopkeeper) {
    await createNotification({
      recipient: order.shopkeeper,
      title: `Order Dispatched: ${order.orderReference}`,
      message: `Your order ${order.orderReference} has been dispatched for delivery (${delivery.deliveryReference}).`,
      type: NOTIFICATION_TYPES.ORDER_DISPATCHED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });
  }

  return updatedOrder;
};

export const syncOrderOnDeliveryCompletedTx = async ({
  delivery,
  reconciliation,
  billing,
  actingUser,
  now,
  session,
}) => {
  const order = await verifyLinkedOrderForDeliveryTx({
    delivery,
    expectedOrderStatus: ORDER_STATUSES.DISPATCHED,
    expectedOrderReservationStatus: ORDER_RESERVATION_STATUSES.DISPATCHED,
    session,
  });

  if (!canTransitionOrderStatus(order.orderStatus, ORDER_STATUSES.COMPLETED)) {
    throw AppError.conflict(
      `Order cannot transition to COMPLETED from ${order.orderStatus}`,
      "INVALID_ORDER_LIFECYCLE_STATE"
    );
  }

  const fulfillmentSummary = computeOrderFulfillmentSummary({
    order,
    delivery,
    reconciliation,
    billing,
  });

  const actorRole = actingUser?.role || ROLES.ADMIN;
  const updatedOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      linkedDelivery: delivery._id,
      orderStatus: ORDER_STATUSES.DISPATCHED,
      reservationStatus: ORDER_RESERVATION_STATUSES.DISPATCHED,
      __v: order.__v,
    },
    {
      $set: {
        orderStatus: ORDER_STATUSES.COMPLETED,
        reservationStatus: ORDER_RESERVATION_STATUSES.DISPATCHED,
        completedAt: now,
        fulfillmentSummary,
        lastUpdatedBy: actingUser._id,
      },
      $push: {
        statusHistory: {
          status: ORDER_STATUSES.COMPLETED,
          previousStatus: ORDER_STATUSES.DISPATCHED,
          changedBy: actingUser._id,
          changedByRole: actorRole,
          source: ORDER_MUTATION_SOURCES.DELIVERY_COMPLETED,
          reason: `Delivery ${delivery.deliveryReference} completed (${fulfillmentSummary.outcome}: ${fulfillmentSummary.deliveredEggs}/${fulfillmentSummary.dispatchedEggs} eggs delivered)`,
          changedAt: now,
        },
      },
      $inc: { __v: 1 },
    },
    { session, returnDocument: "after" }
  );

  if (!updatedOrder) {
    throw AppError.conflict(
      "Order state changed concurrently during completion closure. Please retry.",
      "CONCURRENT_ORDER_MODIFICATION"
    );
  }

  await recordAuditLog({
    userId: actingUser._id,
    action: "ORDER_COMPLETED",
    module: "ORDERS",
    entityType: "Order",
    entityId: order._id,
    description: `Order ${order.orderReference} completed (${fulfillmentSummary.outcome}: ${fulfillmentSummary.deliveredEggs}/${fulfillmentSummary.dispatchedEggs} eggs delivered, billable ₹${(fulfillmentSummary.billablePaise / 100).toFixed(2)})`,
    metadata: {
      orderId: order._id.toString(),
      orderReference: order.orderReference,
      deliveryId: delivery._id.toString(),
      deliveryReference: delivery.deliveryReference,
      fulfillmentSummary,
      completedAt: now,
      source: ORDER_MUTATION_SOURCES.DELIVERY_COMPLETED,
    },
    ipAddress: null,
    session,
    throwOnError: true,
  });

  await notifyActiveAdmins({
    title: `Order Completed: ${order.orderReference}`,
    message: `Order ${order.orderReference} (${delivery.deliveryReference}) completed with outcome ${fulfillmentSummary.outcome} (${fulfillmentSummary.deliveredEggs}/${fulfillmentSummary.dispatchedEggs} eggs delivered).`,
    type: NOTIFICATION_TYPES.ORDER_COMPLETED,
    relatedEntityType: "Order",
    relatedEntityId: order._id,
    session,
    throwOnError: true,
  });

  if (order.shopkeeper) {
    await createNotification({
      recipient: order.shopkeeper,
      title: `Order Completed: ${order.orderReference}`,
      message: `Your order ${order.orderReference} (${delivery.deliveryReference}) has been completed (${fulfillmentSummary.deliveredEggs} of ${fulfillmentSummary.dispatchedEggs} eggs delivered).`,
      type: NOTIFICATION_TYPES.ORDER_COMPLETED,
      relatedEntityType: "Order",
      relatedEntityId: order._id,
      session,
      throwOnError: true,
    });
  }

  return updatedOrder;
};
