import { z } from "zod";
import { INVENTORY_UNIT_LIST } from "../constants/inventory.js";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;
const objectIdSchema = (label) =>
  z.string().trim().regex(objectIdRegex, `Invalid ${label}`);

export const cartItemIdParamSchema = z
  .object({
    itemId: objectIdSchema("cart item ID"),
  })
  .strict();

export const addCartItemSchema = z
  .object({
    inventoryItemId: objectIdSchema("catalog product ID"),
    unit: z.enum(INVENTORY_UNIT_LIST),
    quantity: z
      .number({
        invalid_type_error: "Quantity must be a whole positive integer",
      })
      .int("Quantity must be a whole positive integer")
      .min(1, "Quantity must be at least 1")
      .max(100_000, "Quantity is too large"),
  })
  .strict();

export const updateCartItemSchema = z
  .object({
    unit: z.enum(INVENTORY_UNIT_LIST).optional(),
    quantity: z
      .number({
        invalid_type_error: "Quantity must be a whole positive integer",
      })
      .int("Quantity must be a whole positive integer")
      .min(1, "Quantity must be at least 1")
      .max(100_000, "Quantity is too large")
      .optional(),
  })
  .strict()
  .refine(
    (data) => data.unit !== undefined || data.quantity !== undefined,
    {
      message: "Provide unit or quantity to update the cart item",
    }
  );
