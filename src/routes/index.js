import { Router } from "express";
import adminRoutes from "./adminRoutes.js";
import authRoutes from "./authRoutes.js";
import catalogRoutes from "./catalogRoutes.js";
import deliveriesRoutes from "./deliveriesRoutes.js";
import deliveryRoutes from "./deliveryRoutes.js";
import healthRoutes from "./healthRoutes.js";
import inventoryRoutes from "./inventoryRoutes.js";
import notificationRoutes from "./notificationRoutes.js";
import reportRoutes from "./reportRoutes.js";
import shopRoutes from "./shopRoutes.js";
import shopkeeperRoutes from "./shopkeeperRoutes.js";

const router = Router();

router.use("/health", healthRoutes);
router.use("/auth", authRoutes);
router.use("/admin", adminRoutes);
router.use("/delivery", deliveryRoutes);
router.use("/deliveries", deliveriesRoutes);
router.use("/shops", shopRoutes);
router.use("/shopkeeper", shopkeeperRoutes);
router.use("/inventory", inventoryRoutes);
router.use("/catalog", catalogRoutes);
router.use("/notifications", notificationRoutes);
router.use("/reports", reportRoutes);

export default router;
