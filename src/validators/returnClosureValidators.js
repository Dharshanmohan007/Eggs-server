import { z } from "zod";
import {
  RETURN_STATUS_LIST,
  WAREHOUSE_SURPLUS_CLASSIFICATION_LIST,
} from "../constants/delivery.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

const nonNegIntSchema = (label) =>
  z
    .number({
      invalid_type_error: `${label} must be a non-negative whole integer`,
    })
    .int(`${label} must be a non-negative whole integer`)
    .min(0, `${label} cannot be negative`)
    .max(10_000_000, `${label} is too large`);

const driverReturnLineSchema = z
  .object({
    inventoryItemId: objectIdSchema("inventory product ID"),
    driverReturnedEggs: nonNegIntSchema("Driver returned quantity"),
    driverShortageEggs: nonNegIntSchema("Driver shortage quantity"),
    driverDiscrepancyReason: z
      .string()
      .trim()
      .max(500, "Discrepancy reason cannot exceed 500 characters")
      .optional()
      .default(""),
  })
  .strict()
  .superRefine((line, ctx) => {
    if (
      line.driverShortageEggs > 0 &&
      (!line.driverDiscrepancyReason ||
        line.driverDiscrepancyReason.trim().length < 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["driverDiscrepancyReason"],
        message:
          "A reason (minimum 3 characters) is required whenever driver shortage is greater than 0",
      });
    }
  });

export const submitReturnSchema = z
  .object({
    items: z
      .array(driverReturnLineSchema)
      .min(1, "At least one product line is required")
      .max(50, "Cannot exceed 50 items")
      .superRefine((items, ctx) => {
        const seen = new Set();
        items.forEach((item, index) => {
          if (seen.has(item.inventoryItemId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, "inventoryItemId"],
              message: "Duplicate product entries are not allowed",
            });
          }
          seen.add(item.inventoryItemId);
        });
      }),
    driverNotes: z
      .string()
      .trim()
      .max(1000, "Notes cannot exceed 1000 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

const inspectionLineSchema = z
  .object({
    inventoryItemId: objectIdSchema("inventory product ID"),
    warehouseReceivedEggs: nonNegIntSchema("Warehouse received quantity"),
    acceptedSoundEggs: nonNegIntSchema("Accepted sound quantity"),
    rejectedDamagedEggs: nonNegIntSchema("Rejected damaged quantity"),
    discrepancyReason: z
      .string()
      .trim()
      .max(500, "Discrepancy reason cannot exceed 500 characters")
      .optional()
      .default(""),
    damageInspectionReason: z
      .string()
      .trim()
      .max(500, "Damage inspection reason cannot exceed 500 characters")
      .optional()
      .default(""),
    authorizeSurplus: z.boolean().optional().default(false),
    surplusClassification: z
      .enum(WAREHOUSE_SURPLUS_CLASSIFICATION_LIST)
      .nullable()
      .optional()
      .default(null),
    surplusReason: z
      .string()
      .trim()
      .max(500, "Surplus justification cannot exceed 500 characters")
      .optional()
      .default(""),
  })
  .strict()
  .superRefine((line, ctx) => {
    if (line.acceptedSoundEggs + line.rejectedDamagedEggs !== line.warehouseReceivedEggs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["warehouseReceivedEggs"],
        message:
          "Accepted sound + rejected damaged must exactly equal warehouse received eggs",
      });
    }
    if (
      line.rejectedDamagedEggs > 0 &&
      (!line.damageInspectionReason ||
        line.damageInspectionReason.trim().length < 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["damageInspectionReason"],
        message:
          "A reason (minimum 3 characters) is required when rejecting damaged eggs",
      });
    }
    if (line.authorizeSurplus) {
      if (!line.surplusClassification) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["surplusClassification"],
          message:
            "A surplus classification is required when authorizing surplus returned stock",
        });
      }
      if (!line.surplusReason || line.surplusReason.trim().length < 5) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["surplusReason"],
          message:
            "A surplus justification reason of at least 5 characters is required",
        });
      }
    }
  });

export const inspectWarehouseReturnSchema = z
  .object({
    items: z
      .array(inspectionLineSchema)
      .min(1, "At least one inspected product line is required")
      .max(50, "Cannot exceed 50 items")
      .superRefine((items, ctx) => {
        const seen = new Set();
        items.forEach((item, index) => {
          if (seen.has(item.inventoryItemId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [index, "inventoryItemId"],
              message: "Duplicate product entries are not allowed",
            });
          }
          seen.add(item.inventoryItemId);
        });
      }),
    inspectionNotes: z
      .string()
      .trim()
      .max(1000, "Inspection notes cannot exceed 1000 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict();

export const returnForCorrectionSchema = z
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

export const closeDeliverySchema = z
  .object({
    authorizeCreditClosure: z.boolean().optional().default(false),
    creditClosureReason: z
      .string()
      .trim()
      .max(500, "Credit closure reason cannot exceed 500 characters")
      .optional()
      .default(""),
    authorizeLegacyUnpricedClosure: z.boolean().optional().default(false),
    legacyClosureReason: z
      .string()
      .trim()
      .max(500, "Legacy closure reason cannot exceed 500 characters")
      .optional()
      .default(""),
    closureNotes: z
      .string()
      .trim()
      .max(1000, "Closure notes cannot exceed 1000 characters")
      .optional()
      .default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(120, "Idempotency key cannot exceed 120 characters")
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.authorizeCreditClosure &&
      data.authorizeLegacyUnpricedClosure
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["authorizeCreditClosure"],
        message:
          "Cannot authorize both credit closure and legacy unpriced closure simultaneously",
      });
    }
    if (
      data.authorizeCreditClosure &&
      (!data.creditClosureReason || data.creditClosureReason.trim().length < 5)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["creditClosureReason"],
        message:
          "A credit closure reason of at least 5 characters is required",
      });
    }
    if (
      data.authorizeLegacyUnpricedClosure &&
      (!data.legacyClosureReason || data.legacyClosureReason.trim().length < 5)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["legacyClosureReason"],
        message:
          "A legacy unpriced closure reason of at least 5 characters is required",
      });
    }
  });

export const listWarehouseReturnsQuerySchema = z
  .object({
    status: z.enum(RETURN_STATUS_LIST).optional(),
    pendingInspection: z.enum(["true", "false"]).optional(),
    discrepancyOnly: z.enum(["true", "false"]).optional(),
    deliveryPersonnelId: objectIdSchema("delivery personnel ID").optional(),
    shopId: objectIdSchema("shop ID").optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
