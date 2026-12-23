import { Router } from "express";
import adminRoutes from "./adminRoutes.js";
import authRoutes from "./authRoutes.js";
import deliveriesRoutes from "./deliveriesRoutes.js";
import deliveryRoutes from "./deliveryRoutes.js";
import healthRoutes from "./healthRoutes.js";
import inventoryRoutes from "./inventoryRoutes.js";
import notificationRoutes from "./notificationRoutes.js";
import shopRoutes from "./shopRoutes.js";

const router = Router();

router.use("/health", healthRoutes);
router.use("/auth", authRoutes);
router.use("/admin", adminRoutes);
router.use("/delivery", deliveryRoutes);
router.use("/deliveries", deliveriesRoutes);
router.use("/shops", shopRoutes);
router.use("/inventory", inventoryRoutes);
router.use("/notifications", notificationRoutes);

export default router;
