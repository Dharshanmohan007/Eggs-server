import { Router } from "express";
import { ADMIN_ROLES } from "../constants/auth.js";
import {
  approveUser,
  createUser,
  getUserById,
  getUsers,
  reactivateUser,
  rejectUser,
  suspendUser,
} from "../controllers/adminUserController.js";
import { getAuditLogs } from "../controllers/auditLogController.js";
import { getDashboard } from "../controllers/dashboardController.js";
import {
  authenticate,
  authorizeRoles,
  requirePasswordUpdated,
} from "../middleware/authMiddleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../middleware/validate.js";
import {
  createUserByAdminSchema,
  listUsersQuerySchema,
  reactivateBodySchema,
  reasonBodySchema,
  userIdParamSchema,
} from "../validators/adminUserValidators.js";
import { listAuditLogsQuerySchema } from "../validators/auditLogValidators.js";

const router = Router();

router.use(authenticate, requirePasswordUpdated, authorizeRoles(...ADMIN_ROLES));

router.get("/dashboard", getDashboard);
router.get("/audit-logs", validateQuery(listAuditLogsQuerySchema), getAuditLogs);
router.get("/users", validateQuery(listUsersQuerySchema), getUsers);
router.post("/users", validateBody(createUserByAdminSchema), createUser);
router.get("/users/:id", validateParams(userIdParamSchema), getUserById);
router.patch(
  "/users/:id/approve",
  validateParams(userIdParamSchema),
  approveUser
);
router.patch(
  "/users/:id/reject",
  validateParams(userIdParamSchema),
  validateBody(reasonBodySchema),
  rejectUser
);
router.patch(
  "/users/:id/suspend",
  validateParams(userIdParamSchema),
  validateBody(reasonBodySchema),
  suspendUser
);
router.patch(
  "/users/:id/reactivate",
  validateParams(userIdParamSchema),
  validateBody(reactivateBodySchema),
  reactivateUser
);

export default router;
