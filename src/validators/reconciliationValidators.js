import { z } from "zod";
import { RECONCILIATION_STATUS_LIST } from "../constants/delivery.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

const nonNegativeIntInputSchema = (label) =>
  z
    .number({ invalid_type_error: `${label} must be a whole number` })
    .int(`${label} must be a whole number`)
    .min(0, `${label} cannot be negative`)
    .max(10_000_000, `${label} is too large`);

const reconciliationItemInputSchema = z
  .object({
    inventoryItemId: objectIdSchema("inventory product ID"),
    deliveredEggs: nonNegativeIntInputSchema("Delivered quantity"),
    undeliveredEggs: nonNegativeIntInputSchema("Undelivered quantity"),
    damagedEggs: nonNegativeIntInputSchema("Damaged quantity"),
    undeliveredReason: z
      .string()
      .trim()
      .max(500, "Undelivered reason cannot exceed 500 characters")
      .optional()
      .default(""),
    damagedReason: z
      .string()
      .trim()
      .max(500, "Damaged reason cannot exceed 500 characters")
      .optional()
      .default(""),
  })
  .strict();

export const submitReconciliationSchema = z
  .object({
    items: z
      .array(reconciliationItemInputSchema)
      .min(1, "At least one delivery line item is required")
      .max(50, "Cannot exceed 50 line items"),
    driverNotes: z
      .string()
      .trim()
      .max(1000, "Driver notes cannot exceed 1000 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const approveReconciliationSchema = z
  .object({
    notes: z
      .string()
      .trim()
      .max(500, "Review notes cannot exceed 500 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const reconciliationReasonSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Reason must be at least 3 characters")
      .max(500, "Reason cannot exceed 500 characters"),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const listReconciliationsQuerySchema = z
  .object({
    status: z.enum(RECONCILIATION_STATUS_LIST).optional(),
    pendingReview: z.enum(["true", "false"]).optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    shopId: objectIdSchema("shop ID").optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
