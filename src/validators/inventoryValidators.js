import { z } from "zod";
import { SKU_REGEX } from "../constants/catalog.js";
import {
  ADJUSTMENT_DIRECTIONS,
  INVENTORY_MOVEMENT_TYPES,
  INVENTORY_UNIT_LIST,
  REASON_CATEGORIES,
} from "../constants/inventory.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

const positiveIntSchema = (label) =>
  z.coerce
    .number()
    .int(`${label} must be a whole number`)
    .min(1, `${label} must be at least 1`)
    .max(1_000_000, `${label} is too large`);

const nonNegativeIntSchema = (label) =>
  z.coerce
    .number()
    .int(`${label} must be a whole number`)
    .min(0, `${label} cannot be negative`)
    .max(100_000_000, `${label} is too large`);

const optionalPricePerEggPaiseSchema = z
  .union([
    z.null(),
    z
      .number({
        invalid_type_error:
          "Price per egg (paise) must be a whole positive integer",
      })
      .int("Price per egg (paise) must be a whole positive integer")
      .min(1, "Price per egg (paise) must be at least 1 paisa")
      .max(10_000_000, "Price per egg (paise) is too large"),
  ])
  .optional();

const packagingConfigSchema = z
  .object({
    eggsPerTray: positiveIntSchema("Eggs per tray"),
    traysPerBox: positiveIntSchema("Trays per box"),
    traysPerRack: positiveIntSchema("Trays per rack"),
  })
  .strict();

const optionalText = (maxLen) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((val) => {
      if (val === undefined || val === null) return null;
      const trimmed = val.trim();
      return trimmed === "" ? null : trimmed;
    })
    .refine((val) => val === null || val.length <= maxLen, {
      message: `Cannot exceed ${maxLen} characters`,
    });

const idempotencyKeySchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((val) => {
    if (val === undefined || val === null) return null;
    const trimmed = val.trim();
    return trimmed === "" ? null : trimmed;
  })
  .refine((val) => val === null || (val.length >= 8 && val.length <= 120), {
    message: "Idempotency key must be between 8 and 120 characters",
  });

export const inventoryIdParamSchema = z.object({
  id: z.string().regex(objectIdRegex, "Invalid inventory item identifier"),
});

export const listInventoryQuerySchema = z.object({
  eggType: z.string().trim().max(60).optional(),
  isActive: z.enum(["true", "false"]).optional(),
  lowStockOnly: z.enum(["true", "false"]).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const createInventoryItemSchema = z
  .object({
    itemName: z
      .string()
      .trim()
      .min(2, "Product name must be at least 2 characters")
      .max(120, "Product name cannot exceed 120 characters"),
    eggType: z
      .string()
      .trim()
      .min(2, "Egg type must be at least 2 characters")
      .max(60, "Egg type cannot exceed 60 characters"),
    grade: optionalText(60),
    packagingConfig: packagingConfigSchema,
    minimumStockInputQuantity: nonNegativeIntSchema("Minimum stock threshold"),
    minimumStockInputUnit: z.enum(INVENTORY_UNIT_LIST),
    pricePerEggPaise: optionalPricePerEggPaiseSchema,
    notes: optionalText(500),
    openingStock: z
      .object({
        quantity: nonNegativeIntSchema("Opening stock quantity"),
        unit: z.enum(INVENTORY_UNIT_LIST),
        reason: z
          .string()
          .trim()
          .min(3, "Opening stock reason must be at least 3 characters")
          .max(500)
          .optional()
          .default("Initial opening stock"),
      })
      .strict()
      .optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

// Direct stock quantity updates are deliberately omitted; .strict() rejects them.
export const updateInventoryMetadataSchema = z
  .object({
    itemName: z
      .string()
      .trim()
      .min(2, "Product name must be at least 2 characters")
      .max(120, "Product name cannot exceed 120 characters")
      .optional(),
    eggType: z
      .string()
      .trim()
      .min(2, "Egg type must be at least 2 characters")
      .max(60, "Egg type cannot exceed 60 characters")
      .optional(),
    grade: optionalText(60),
    packagingConfig: packagingConfigSchema.optional(),
    minimumStockInputQuantity: nonNegativeIntSchema(
      "Minimum stock threshold"
    ).optional(),
    minimumStockInputUnit: z.enum(INVENTORY_UNIT_LIST).optional(),
    pricePerEggPaise: optionalPricePerEggPaiseSchema,
    priceChangeReason: optionalText(500),
    category: z.union([z.string().regex(objectIdRegex, "Invalid category ID"), z.null()]).optional(),
    sku: z
      .union([z.string(), z.null()])
      .optional()
      .transform((val) => {
        if (val === undefined) return undefined;
        if (val === null) return null;
        const trimmed = val.trim().toUpperCase();
        return trimmed === "" ? null : trimmed;
      })
      .refine((val) => val === undefined || val === null || SKU_REGEX.test(val), {
        message:
          "SKU must be 2–40 characters of uppercase letters, digits, hyphens, or underscores",
      }),
    catalogDescription: z.string().trim().max(500).optional(),
    catalogVisible: z.boolean().optional(),
    allowedOrderUnits: z
      .array(z.enum(INVENTORY_UNIT_LIST))
      .min(1)
      .max(INVENTORY_UNIT_LIST.length)
      .refine((arr) => new Set(arr).size === arr.length, {
        message: "Allowed order units must not contain duplicates",
      })
      .optional(),
    minOrderQuantity: positiveIntSchema("Minimum order quantity").optional(),
    minOrderUnit: z.enum(INVENTORY_UNIT_LIST).optional(),
    maxOrderBaseEggs: z
      .union([
        z.null(),
        z.number().int().min(1).max(10_000_000),
      ])
      .optional(),
    displayOrder: nonNegativeIntSchema("Display order").optional(),
    isActive: z.boolean().optional(),
    notes: optionalText(500),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasQty = data.minimumStockInputQuantity !== undefined;
    const hasUnit = data.minimumStockInputUnit !== undefined;
    if (hasQty !== hasUnit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasQty ? "minimumStockInputUnit" : "minimumStockInputQuantity"],
        message:
          "Minimum stock threshold quantity and unit must be provided together",
      });
    }
  });

export const stockInSchema = z
  .object({
    quantity: positiveIntSchema("Stock-in quantity"),
    unit: z.enum(INVENTORY_UNIT_LIST),
    reasonCategory: z
      .enum([
        REASON_CATEGORIES.SUPPLIER_RECEIPT,
        REASON_CATEGORIES.PRODUCTION_INFLOW,
        REASON_CATEGORIES.OTHER,
      ])
      .optional()
      .default(REASON_CATEGORIES.SUPPLIER_RECEIPT),
    reason: z
      .string()
      .trim()
      .min(3, "Reason must be at least 3 characters")
      .max(500, "Reason cannot exceed 500 characters"),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const adjustStockSchema = z
  .object({
    direction: z.enum(Object.values(ADJUSTMENT_DIRECTIONS)),
    quantity: positiveIntSchema("Adjustment quantity"),
    unit: z.enum(INVENTORY_UNIT_LIST),
    reasonCategory: z
      .enum(Object.values(REASON_CATEGORIES))
      .optional()
      .default(REASON_CATEGORIES.COUNT_CORRECTION),
    reason: z
      .string()
      .trim()
      .min(3, "Reason must be at least 3 characters")
      .max(500, "Reason cannot exceed 500 characters"),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const listMovementsQuerySchema = z.object({
  movementType: z.enum(Object.values(INVENTORY_MOVEMENT_TYPES)).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
