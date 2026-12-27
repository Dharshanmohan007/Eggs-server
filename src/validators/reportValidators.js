import { z } from "zod";
import {
  DELIVERY_PAYMENT_STATUS_LIST,
  DELIVERY_STATUS_LIST,
  PAYMENT_METHOD_LIST,
  PAYMENT_VERIFICATION_STATUS_LIST,
  RECONCILIATION_STATUS_LIST,
  RETURN_STATUS_LIST,
} from "../constants/delivery.js";
import { INVENTORY_MOVEMENT_TYPES } from "../constants/inventory.js";
import {
  ORDER_FULFILLMENT_OUTCOME_LIST,
  ORDER_STATUS_LIST,
} from "../constants/order.js";
import {
  DATE_PRESETS,
  DATE_PRESET_LIST,
  DISCREPANCY_FILTER_LIST,
  DISCREPANCY_FILTER_TYPES,
  EXPORT_FORMAT_LIST,
  EXPORT_FORMATS,
  MOVEMENT_REPORT_CATEGORY_LIST,
  MOVEMENT_REPORT_CATEGORIES,
  REPORT_EXPORT_TYPE_LIST,
  SALES_GRANULARITIES,
  SALES_GRANULARITY_LIST,
} from "../constants/reports.js";
import { istDateStartToUtc, parseIstDateParts } from "../utils/reportingDate.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

const optionalDateStrSchema = (label) =>
  z
    .string()
    .trim()
    .refine((val) => !val || Boolean(parseIstDateParts(val)), {
      message: `${label} must be a valid YYYY-MM-DD date`,
    })
    .optional();

const strictIstDateStrSchema = (label) =>
  z
    .string()
    .trim()
    .refine((val) => Boolean(parseIstDateParts(val)), {
      message: `${label} must be a valid YYYY-MM-DD calendar date`,
    })
    .optional();

const dateFieldsShape = {
  datePreset: z.enum(DATE_PRESET_LIST).optional().default(DATE_PRESETS.LAST_30_DAYS),
  startDate: optionalDateStrSchema("startDate"),
  endDate: optionalDateStrSchema("endDate"),
};

const validateDateRules = (data, ctx) => {
  if (Boolean(data.startDate) !== Boolean(data.endDate)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["startDate"],
      message: "Both startDate and endDate must be supplied together",
    });
  }
  if (Boolean(data.dateFrom) !== Boolean(data.dateTo)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateFrom"],
      message: "Both dateFrom and dateTo must be supplied together",
    });
  }
  if ((data.startDate || data.endDate) && (data.dateFrom || data.dateTo)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateFrom"],
      message: "Provide either startDate/endDate or dateFrom/dateTo, not both",
    });
  }
  if (
    data.datePreset === DATE_PRESETS.CUSTOM &&
    !((data.startDate && data.endDate) || (data.dateFrom && data.dateTo))
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["datePreset"],
      message: "CUSTOM date preset requires both startDate and endDate",
    });
  }
  if (
    data.dateFrom &&
    data.dateTo &&
    parseIstDateParts(data.dateFrom) &&
    parseIstDateParts(data.dateTo) &&
    istDateStartToUtc(data.dateFrom).getTime() >
      istDateStartToUtc(data.dateTo).getTime()
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["dateFrom"],
      message: "dateFrom cannot be after dateTo",
    });
  }
  if (
    data.startDate &&
    data.endDate &&
    parseIstDateParts(data.startDate) &&
    parseIstDateParts(data.endDate) &&
    istDateStartToUtc(data.startDate).getTime() >
      istDateStartToUtc(data.endDate).getTime()
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["startDate"],
      message: "startDate cannot be after endDate",
    });
  }
};

const paginationAndSort = (sortFields, defaultSort) => ({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sortBy: z.enum(sortFields).optional().default(defaultSort),
  sortOrder: z.enum(["asc", "desc"]).optional().default("desc"),
});

export const dashboardReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    inventoryItemId: objectIdSchema("inventory product ID").optional(),
    eggType: z.string().trim().max(60).optional(),
    deliveryStatus: z.enum(DELIVERY_STATUS_LIST).optional(),
    paymentStatus: z.enum(DELIVERY_PAYMENT_STATUS_LIST).optional(),
  })
  .strict()
  .superRefine(validateDateRules);

export const deliveriesReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    deliveryStatus: z.enum(DELIVERY_STATUS_LIST).optional(),
    reconciliationStatus: z.enum(RECONCILIATION_STATUS_LIST).optional(),
    returnStatus: z.enum(RETURN_STATUS_LIST).optional(),
    paymentStatus: z.enum(DELIVERY_PAYMENT_STATUS_LIST).optional(),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      [
        "createdAt",
        "dispatchedAt",
        "completedAt",
        "deliveryReference",
        "totalAmountDuePaise",
        "outstandingPaise",
      ],
      "createdAt"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

export const salesReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    inventoryItemId: objectIdSchema("inventory product ID").optional(),
    eggType: z.string().trim().max(60).optional(),
    granularity: z
      .enum(SALES_GRANULARITY_LIST)
      .optional()
      .default(SALES_GRANULARITIES.DAILY),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict()
  .superRefine(validateDateRules);

export const paymentsReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    paymentMethod: z.enum(PAYMENT_METHOD_LIST).optional(),
    verificationStatus: z.enum(PAYMENT_VERIFICATION_STATUS_LIST).optional(),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      ["verifiedAt", "submittedAt", "amountPaise"],
      "verifiedAt"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

export const receivablesReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    paymentStatus: z.enum(DELIVERY_PAYMENT_STATUS_LIST).optional(),
    creditClosure: z.enum(["ALL", "AUTHORIZED_ONLY", "NON_CREDIT"]).optional().default("ALL"),
    outstandingOnly: z.enum(["true", "false"]).optional().default("false"),
    minOutstandingPaise: z.coerce.number().int().min(0).optional(),
    maxOutstandingPaise: z.coerce.number().int().min(0).optional(),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      ["outstandingPaise", "totalAmountDuePaise", "reconciledAt", "closedAt"],
      "outstandingPaise"
    ),
  })
  .strict()
  .superRefine((data, ctx) => {
    validateDateRules(data, ctx);
    if (
      data.minOutstandingPaise !== undefined &&
      data.maxOutstandingPaise !== undefined &&
      data.minOutstandingPaise > data.maxOutstandingPaise
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["minOutstandingPaise"],
        message: "minOutstandingPaise cannot exceed maxOutstandingPaise",
      });
    }
  });

export const paymentReconciliationQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    mismatchesOnly: z.enum(["true", "false"]).optional().default("false"),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(["reconciledAt", "deliveryReference"], "reconciledAt"),
  })
  .strict()
  .superRefine(validateDateRules);

export const inventoryReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    eggType: z.string().trim().max(60).optional(),
    isActive: z.enum(["true", "false", "all"]).optional().default("all"),
    lowStockOnly: z.enum(["true", "false"]).optional().default("false"),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      ["itemName", "totalBaseEggs", "availableBaseEggs", "reservedBaseEggs"],
      "itemName"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

const MOVEMENT_TYPE_VALUES = Object.values(INVENTORY_MOVEMENT_TYPES);

export const inventoryMovementsReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    inventoryItemId: objectIdSchema("inventory product ID").optional(),
    movementType: z.enum(MOVEMENT_TYPE_VALUES).optional(),
    movementCategory: z
      .enum(MOVEMENT_REPORT_CATEGORY_LIST)
      .optional()
      .default(MOVEMENT_REPORT_CATEGORIES.ALL),
    actorId: objectIdSchema("actor user ID").optional(),
    orderReference: z.string().trim().max(40).optional(),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(["createdAt", "movementType", "baseQuantityDelta"], "createdAt"),
  })
  .strict()
  .superRefine(validateDateRules);

export const returnsDiscrepancyReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    inventoryItemId: objectIdSchema("inventory product ID").optional(),
    eggType: z.string().trim().max(60).optional(),
    returnStatus: z.enum(RETURN_STATUS_LIST).optional(),
    discrepancyType: z
      .enum(DISCREPANCY_FILTER_LIST)
      .optional()
      .default(DISCREPANCY_FILTER_TYPES.ALL),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      [
        "reconciledAt",
        "returnConfirmedAt",
        "deliveryReference",
        "totalDamagedEggs",
        "finalMissingEggs",
      ],
      "reconciledAt"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

export const shopPerformanceQuerySchema = z
  .object({
    ...dateFieldsShape,
    search: z.string().trim().max(100).optional(),
    status: z.enum(["ACTIVE", "INACTIVE", "ALL"]).optional().default("ALL"),
    outstandingOnly: z.enum(["true", "false"]).optional().default("false"),
    ...paginationAndSort(
      [
        "totalBillablePaise",
        "totalVerifiedPaidPaise",
        "outstandingPaise",
        "totalDeliveries",
        "totalDeliveredEggs",
        "shopName",
      ],
      "totalBillablePaise"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

export const personnelPerformanceQuerySchema = z
  .object({
    ...dateFieldsShape,
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    accountStatus: z
      .enum(["ACTIVE", "PENDING_APPROVAL", "SUSPENDED", "REJECTED", "ALL"])
      .optional()
      .default("ALL"),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      [
        "totalAssigned",
        "completedDeliveries",
        "totalDispatchedEggs",
        "totalDeliveredEggs",
        "fullName",
      ],
      "totalAssigned"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

export const ordersReportQuerySchema = z
  .object({
    ...dateFieldsShape,
    dateFrom: strictIstDateStrSchema("dateFrom"),
    dateTo: strictIstDateStrSchema("dateTo"),
    dateField: z
      .enum(["submittedAt", "dispatchedAt", "completedAt"])
      .optional()
      .default("submittedAt"),
    shopId: objectIdSchema("shop ID").optional(),
    orderStatus: z.enum(ORDER_STATUS_LIST).optional(),
    fulfillmentOutcome: z.enum(ORDER_FULFILLMENT_OUTCOME_LIST).optional(),
    hasDelivery: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .transform((val) => val === true || val === "true")
      .optional(),
    search: z.string().trim().max(100).optional(),
    ...paginationAndSort(
      [
        "submittedAt",
        "approvedAt",
        "deliveryCreatedAt",
        "dispatchedAt",
        "completedAt",
        "orderReference",
        "totalBaseEggs",
        "totalPaise",
      ],
      "submittedAt"
    ),
  })
  .strict()
  .superRefine(validateDateRules);

export const exportParamsSchema = z
  .object({
    reportType: z.enum(REPORT_EXPORT_TYPE_LIST),
  })
  .strict();

export const exportQuerySchema = z
  .object({
    format: z.enum(EXPORT_FORMAT_LIST).optional().default(EXPORT_FORMATS.CSV),
    ...dateFieldsShape,
    dateFrom: strictIstDateStrSchema("dateFrom"),
    dateTo: strictIstDateStrSchema("dateTo"),
    dateField: z
      .enum(["submittedAt", "dispatchedAt", "completedAt"])
      .optional(),
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    inventoryItemId: objectIdSchema("inventory product ID").optional(),
    actorId: objectIdSchema("actor user ID").optional(),
    eggType: z.string().trim().max(60).optional(),
    orderStatus: z.enum(ORDER_STATUS_LIST).optional(),
    fulfillmentOutcome: z.enum(ORDER_FULFILLMENT_OUTCOME_LIST).optional(),
    hasDelivery: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .transform((val) => val === true || val === "true")
      .optional(),
    deliveryStatus: z.enum(DELIVERY_STATUS_LIST).optional(),
    reconciliationStatus: z.enum(RECONCILIATION_STATUS_LIST).optional(),
    returnStatus: z.enum(RETURN_STATUS_LIST).optional(),
    paymentStatus: z.enum(DELIVERY_PAYMENT_STATUS_LIST).optional(),
    paymentMethod: z.enum(PAYMENT_METHOD_LIST).optional(),
    verificationStatus: z.enum(PAYMENT_VERIFICATION_STATUS_LIST).optional(),
    creditClosure: z.enum(["ALL", "AUTHORIZED_ONLY", "NON_CREDIT"]).optional(),
    outstandingOnly: z.enum(["true", "false"]).optional(),
    minOutstandingPaise: z.coerce.number().int().min(0).optional(),
    maxOutstandingPaise: z.coerce.number().int().min(0).optional(),
    mismatchesOnly: z.enum(["true", "false"]).optional(),
    isActive: z.enum(["true", "false", "all"]).optional(),
    lowStockOnly: z.enum(["true", "false"]).optional(),
    movementType: z.enum(MOVEMENT_TYPE_VALUES).optional(),
    movementCategory: z.enum(MOVEMENT_REPORT_CATEGORY_LIST).optional(),
    discrepancyType: z.enum(DISCREPANCY_FILTER_LIST).optional(),
    granularity: z.enum(SALES_GRANULARITY_LIST).optional(),
    status: z.string().trim().max(40).optional(),
    accountStatus: z.string().trim().max(40).optional(),
    search: z.string().trim().max(100).optional(),
    sortBy: z.string().trim().max(50).optional(),
    sortOrder: z.enum(["asc", "desc"]).optional(),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    validateDateRules(data, ctx);
    if (
      data.minOutstandingPaise !== undefined &&
      data.maxOutstandingPaise !== undefined &&
      data.minOutstandingPaise > data.maxOutstandingPaise
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["minOutstandingPaise"],
        message: "minOutstandingPaise cannot exceed maxOutstandingPaise",
      });
    }
  });
