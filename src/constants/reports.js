import {
  PHYSICAL_STOCK_MOVEMENT_TYPES,
  RESERVATION_MOVEMENT_TYPES,
  WRITE_OFF_MOVEMENT_TYPES,
} from "./inventory.js";

export const REPORT_TIMEZONE = "Asia/Kolkata";
export const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

export const MAX_REPORT_RANGE_DAYS = 366;
export const MAX_EXPORT_ROWS = 25000;

export const DATE_PRESETS = Object.freeze({
  TODAY: "TODAY",
  YESTERDAY: "YESTERDAY",
  LAST_7_DAYS: "LAST_7_DAYS",
  LAST_30_DAYS: "LAST_30_DAYS",
  THIS_MONTH: "THIS_MONTH",
  PREVIOUS_MONTH: "PREVIOUS_MONTH",
  CUSTOM: "CUSTOM",
});

export const DATE_PRESET_LIST = Object.freeze(Object.values(DATE_PRESETS));

export const SALES_GRANULARITIES = Object.freeze({
  DAILY: "daily",
  WEEKLY: "weekly",
  MONTHLY: "monthly",
});

export const SALES_GRANULARITY_LIST = Object.freeze(
  Object.values(SALES_GRANULARITIES)
);

export const EXPORT_FORMATS = Object.freeze({
  CSV: "csv",
  XLSX: "xlsx",
});

export const EXPORT_FORMAT_LIST = Object.freeze(Object.values(EXPORT_FORMATS));

export const REPORT_EXPORT_TYPES = Object.freeze({
  ORDERS: "orders",
  DELIVERIES: "deliveries",
  SALES: "sales",
  PAYMENTS: "payments",
  RECEIVABLES: "receivables",
  PAYMENT_RECONCILIATION: "payment-reconciliation",
  INVENTORY: "inventory",
  INVENTORY_MOVEMENTS: "inventory-movements",
  RETURNS: "returns",
  DISCREPANCIES: "discrepancies",
  SHOPS: "shops",
  DELIVERY_PERSONNEL: "delivery-personnel",
});

export const REPORT_EXPORT_TYPE_LIST = Object.freeze(
  Object.values(REPORT_EXPORT_TYPES)
);

export const MOVEMENT_REPORT_CATEGORIES = Object.freeze({
  ALL: "ALL",
  STOCK_MUTATING: "STOCK_MUTATING",
  RESERVATION: "RESERVATION",
  WRITE_OFF: "WRITE_OFF",
  UNKNOWN: "UNKNOWN",
});

export const MOVEMENT_REPORT_FILTER_CATEGORY_LIST = Object.freeze([
  MOVEMENT_REPORT_CATEGORIES.ALL,
  MOVEMENT_REPORT_CATEGORIES.STOCK_MUTATING,
  MOVEMENT_REPORT_CATEGORIES.RESERVATION,
  MOVEMENT_REPORT_CATEGORIES.WRITE_OFF,
]);

export const MOVEMENT_REPORT_CATEGORY_LIST = MOVEMENT_REPORT_FILTER_CATEGORY_LIST;

export const classifyMovementReportCategory = (movementType) => {
  if (WRITE_OFF_MOVEMENT_TYPES.includes(movementType)) {
    return MOVEMENT_REPORT_CATEGORIES.WRITE_OFF;
  }
  if (RESERVATION_MOVEMENT_TYPES.includes(movementType)) {
    return MOVEMENT_REPORT_CATEGORIES.RESERVATION;
  }
  if (PHYSICAL_STOCK_MOVEMENT_TYPES.includes(movementType)) {
    return MOVEMENT_REPORT_CATEGORIES.STOCK_MUTATING;
  }
  return MOVEMENT_REPORT_CATEGORIES.UNKNOWN;
};

export const DISCREPANCY_FILTER_TYPES = Object.freeze({
  ALL: "ALL",
  DAMAGED: "DAMAGED",
  SHORTAGE: "SHORTAGE",
  SURPLUS: "SURPLUS",
  ANY_DISCREPANCY: "ANY_DISCREPANCY",
});

export const DISCREPANCY_FILTER_LIST = Object.freeze(
  Object.values(DISCREPANCY_FILTER_TYPES)
);
