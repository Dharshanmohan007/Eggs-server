import { Router } from "express";
import {
  getNotifications,
  readAllNotifications,
  readNotification,
} from "../controllers/notificationController.js";
import {
  authenticate,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import { validateParams, validateQuery } from "../middleware/validate.js";
import {
  listNotificationsQuerySchema,
  notificationIdParamSchema,
} from "../validators/notificationValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated);

router.get("/", validateQuery(listNotificationsQuerySchema), getNotifications);
router.patch("/read-all", readAllNotifications);
router.patch(
  "/:id/read",
  validateParams(notificationIdParamSchema),
  readNotification
);

export default router;
