import { z } from "zod";
import { DELIVERY_STATUS_LIST } from "../constants/delivery.js";

export const shopkeeperDashboardQuerySchema = z
  .object({
    deliveryStatus: z.enum(DELIVERY_STATUS_LIST).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(15),
  })
  .strict();
