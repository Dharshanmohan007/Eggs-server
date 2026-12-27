import { z } from "zod";
import {
  ASSIGNMENT_STATUS_LIST,
  DELIVERY_ORIGIN_TYPE_LIST,
  DELIVERY_STATUS_LIST,
  RESERVATION_STATUS_LIST,
  RETURN_STATUS_LIST,
} from "../constants/delivery.js";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

const positiveIntSchema = (label) =>
  z.coerce
    .number()
    .int(`${label} must be a whole number`)
    .min(1, `${label} must be at least 1`)
    .max(1_000_000, `${label} is too large`);

const deliveryItemLineSchema = z
  .object({
    inventoryItemId: objectIdSchema("inventory product ID"),
    requestedQuantity: positiveIntSchema("Requested quantity"),
    requestedUnit: z.enum(INVENTORY_UNIT_LIST),
    overridePricePerEggPaise: z
      .number({
        invalid_type_error:
          "Override price per egg (paise) must be a positive whole integer",
      })
      .int("Override price per egg (paise) must be a positive whole integer")
      .min(1, "Override price per egg must be at least 1 paisa")
      .max(10_000_000, "Override price per egg is too large")
      .optional()
      .nullable(),
    priceOverrideReason: z
      .string()
      .trim()
      .max(500, "Price override reason cannot exceed 500 characters")
      .optional()
      .nullable(),
  })
  .strict()
  .superRefine((line, ctx) => {
    const hasOverride =
      line.overridePricePerEggPaise !== undefined &&
      line.overridePricePerEggPaise !== null;
    const reason = (line.priceOverrideReason || "").trim();
    if (hasOverride && reason.length < 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["priceOverrideReason"],
        message:
          "A price override reason (minimum 3 characters) is required when overriding catalog pricing",
      });
    }
    if (!hasOverride && reason.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["overridePricePerEggPaise"],
        message:
          "Override price per egg (paise) is required when providing a price override reason",
      });
    }
  });

export const deliveryIdParamSchema = z
  .object({
    id: objectIdSchema("delivery ID"),
  })
  .strict();

export const createDeliverySchema = z
  .object({
    shopId: objectIdSchema("shop ID"),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID"),
    items: z
      .array(deliveryItemLineSchema)
      .min(1, "At least one inventory product is required")
      .max(50, "Cannot exceed 50 line items in one delivery")
      .superRefine((items, ctx) => {
        const seen = new Set();
        items.forEach((line, index) => {
          if (seen.has(line.inventoryItemId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, "inventoryItemId"],
              message:
                "Duplicate inventory product lines are not allowed in a delivery",
            });
          }
          seen.add(line.inventoryItemId);
        });
      }),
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
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const rejectDeliverySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Rejection reason must be at least 3 characters")
      .max(500, "Rejection reason cannot exceed 500 characters"),
  })
  .strict();

export const reassignDeliverySchema = z
  .object({
    deliveryPersonnelId: objectIdSchema("delivery personnel ID"),
    deliveryInstructions: z
      .string()
      .trim()
      .max(1000, "Delivery instructions cannot exceed 1000 characters")
      .optional(),
    adminNotes: z
      .string()
      .trim()
      .max(1000, "Admin notes cannot exceed 1000 characters")
      .optional(),
  })
  .strict();

export const cancelDeliverySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Cancellation reason must be at least 3 characters")
      .max(500, "Cancellation reason cannot exceed 500 characters"),
  })
  .strict();

export const dispatchDeliverySchema = z
  .object({
    dispatchNotes: z
      .string()
      .trim()
      .max(1000, "Dispatch notes cannot exceed 1000 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const driverProgressActionSchema = z
  .object({
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const listDeliveriesQuerySchema = z
  .object({
    deliveryStatus: z.enum(DELIVERY_STATUS_LIST).optional(),
    assignmentStatus: z.enum(ASSIGNMENT_STATUS_LIST).optional(),
    reservationStatus: z.enum(RESERVATION_STATUS_LIST).optional(),
    returnStatus: z.enum(RETURN_STATUS_LIST).optional(),
    shopId: objectIdSchema("shop ID").optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    originType: z.enum(DELIVERY_ORIGIN_TYPE_LIST).optional(),
    expiredOnly: z.enum(["true", "false"]).optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const listMyDeliveriesQuerySchema = z
  .object({
    deliveryStatus: z.enum(DELIVERY_STATUS_LIST).optional(),
    assignmentStatus: z.enum(ASSIGNMENT_STATUS_LIST).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const listAvailablePersonnelQuerySchema = z
  .object({
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
