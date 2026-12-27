import { Router } from "express";
import { z } from "zod";
import { getHealthStatus } from "../controllers/healthController.js";
import { validateQuery } from "../middleware/validate.js";

const healthQuerySchema = z
  .object({
    strict: z.enum(["true", "false"]).optional(),
  })
  .strict();

const router = Router();

router.get("/", validateQuery(healthQuerySchema), getHealthStatus);

export default router;
