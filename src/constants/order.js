export const ORDER_STATUSES = Object.freeze({
  PENDING_REVIEW: "PENDING_REVIEW",
  APPROVED: "APPROVED",
  REJECTED: "REJECTED",
  CANCELLED: "CANCELLED",
  EXPIRED: "EXPIRED",
});

export const ORDER_STATUS_LIST = Object.freeze(Object.values(ORDER_STATUSES));

export const ORDER_RESERVATION_STATUSES = Object.freeze({
  RESERVED: "RESERVED",
  RELEASED: "RELEASED",
});

export const ORDER_RESERVATION_STATUS_LIST = Object.freeze(
  Object.values(ORDER_RESERVATION_STATUSES)
);

export const ORDER_TRANSITIONS = Object.freeze({
  [ORDER_STATUSES.PENDING_REVIEW]: Object.freeze([
    ORDER_STATUSES.APPROVED,
    ORDER_STATUSES.REJECTED,
    ORDER_STATUSES.CANCELLED,
    ORDER_STATUSES.EXPIRED,
  ]),
  [ORDER_STATUSES.APPROVED]: Object.freeze([]),
  [ORDER_STATUSES.REJECTED]: Object.freeze([]),
  [ORDER_STATUSES.CANCELLED]: Object.freeze([]),
  [ORDER_STATUSES.EXPIRED]: Object.freeze([]),
});

export const canTransitionOrderStatus = (fromStatus, toStatus) => {
  const allowedTargets = ORDER_TRANSITIONS[fromStatus];
  if (!Array.isArray(allowedTargets)) {
    return false;
  }
  return allowedTargets.includes(toStatus);
};

export const ORDER_PENDING_EXPIRY_HOURS = 24;
export const ORDER_PENDING_EXPIRY_MS =
  ORDER_PENDING_EXPIRY_HOURS * 60 * 60 * 1000;

export const ORDER_MUTATION_SOURCES = Object.freeze({
  CHECKOUT: "CHECKOUT",
  SHOPKEEPER_CANCEL: "SHOPKEEPER_CANCEL",
  ADMIN_APPROVE: "ADMIN_APPROVE",
  ADMIN_REJECT: "ADMIN_REJECT",
  EXPIRY_SWEEP: "EXPIRY_SWEEP",
  LAZY_READ_EXPIRY: "LAZY_READ_EXPIRY",
});
