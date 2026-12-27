import { z } from "zod";
import {
  ORDER_FULFILLMENT_OUTCOME_LIST,
  ORDER_LIST_FILTER_STATUS_LIST,
} from "../constants/order.js";
import { istDateStartToUtc, parseIstDateParts } from "../utils/reportingDate.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

const paginationInt = (def, max) =>
  z.coerce
    .number()
    .int("Must be a whole integer")
    .min(1, "Must be at least 1")
    .max(max, `Cannot exceed ${max}`)
    .optional()
    .default(def);

export const orderIdParamSchema = z
  .object({
    orderId: objectIdSchema("order ID"),
  })
  .strict();

export const checkoutCartSchema = z
  .object({
    expectedTotalPaise: z
      .number({
        invalid_type_error:
          "expectedTotalPaise must be a whole positive integer in paise",
      })
      .int("expectedTotalPaise must be a whole positive integer in paise")
      .min(1, "expectedTotalPaise must be at least 1 paisa")
      .max(1_000_000_000, "expectedTotalPaise exceeds safe limit"),
    priceChecksum: z
      .string({
        required_error: "priceChecksum is required",
      })
      .trim()
      .min(1, "priceChecksum is required")
      .max(128, "priceChecksum cannot exceed 128 characters"),
    notes: z
      .string()
      .trim()
      .max(500, "Order notes cannot exceed 500 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .min(1, "idempotencyKey cannot be empty")
      .max(120, "idempotencyKey cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const shopkeeperOrderListQuerySchema = z
  .object({
    status: z.enum(ORDER_LIST_FILTER_STATUS_LIST).optional(),
    search: z.string().trim().max(100).optional(),
    page: paginationInt(1, 10000),
    limit: paginationInt(20, 100),
  })
  .strict();

export const cancelOrderSchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  z
    .object({
      reason: z
        .string()
        .trim()
        .max(500, "Cancellation reason cannot exceed 500 characters")
        .optional()
        .default(""),
    })
    .strict()
);

const istDateStringSchema = (label) =>
  z
    .string()
    .trim()
    .refine((val) => Boolean(parseIstDateParts(val)), {
      message: `${label} must be a valid calendar date in YYYY-MM-DD format`,
    });

export const adminOrderListQuerySchema = z
  .object({
    status: z.enum(ORDER_LIST_FILTER_STATUS_LIST).optional(),
    shopId: objectIdSchema("shop ID").optional(),
    search: z.string().trim().max(100).optional(),
    fulfillmentOutcome: z.enum(ORDER_FULFILLMENT_OUTCOME_LIST).optional(),
    hasDelivery: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .transform((val) => val === true || val === "true")
      .optional(),
    dateFrom: istDateStringSchema("dateFrom").optional(),
    dateTo: istDateStringSchema("dateTo").optional(),
    dateField: z
      .enum(["submittedAt", "dispatchedAt", "completedAt"])
      .optional()
      .default("submittedAt"),
    page: paginationInt(1, 10000),
    limit: paginationInt(20, 100),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (Boolean(data.dateFrom) !== Boolean(data.dateTo)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dateFrom"],
        message: "Both dateFrom and dateTo must be provided together",
      });
      return;
    }

    if (
      data.dateFrom &&
      data.dateTo &&
      istDateStartToUtc(data.dateFrom).getTime() >
        istDateStartToUtc(data.dateTo).getTime()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dateFrom"],
        message: "dateFrom cannot be after dateTo",
      });
    }
  });

export const approveOrderSchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  z
    .object({
      adminNotes: z
        .string()
        .trim()
        .max(1000, "Admin notes cannot exceed 1000 characters")
        .optional()
        .default(""),
    })
    .strict()
);

export const rejectOrderSchema = z
  .object({
    rejectionReason: z
      .string({
        required_error: "Rejection reason is required",
      })
      .trim()
      .min(3, "Rejection reason must be at least 3 characters")
      .max(500, "Rejection reason cannot exceed 500 characters"),
    adminNotes: z
      .string()
      .trim()
      .max(1000, "Admin notes cannot exceed 1000 characters")
      .optional()
      .default(""),
  })
  .strict();

export const expireOverdueOrdersBodySchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  z
    .object({
      limit: paginationInt(25, 100),
    })
    .strict()
);

export const createDeliveryFromOrderSchema = z.preprocess(
  (value) => (value === undefined ? {} : value),
  z
    .object({
      deliveryPersonnelId: objectIdSchema("delivery personnel ID")
        .nullable()
        .optional(),
      deliveryInstructions: z
        .string()
        .trim()
        .max(1000, "Delivery instructions cannot exceed 1000 characters")
        .optional()
        .default(""),
      adminNotes: z
        .string()
        .trim()
        .max(1000, "Admin notes cannot exceed 1000 characters")
        .optional()
        .default(""),
      idempotencyKey: z
        .string()
        .trim()
        .min(1, "idempotencyKey cannot be empty")
        .max(120, "idempotencyKey cannot exceed 120 characters")
        .optional(),
    })
    .strict()
);
