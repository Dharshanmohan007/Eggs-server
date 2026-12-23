
import mongoose from "mongoose";
import dns from "node:dns";
import env from "./env.js";
import logger from "../utils/logger.js";

// Use Google DNS for MongoDB Atlas SRV lookups
dns.setServers(["8.8.8.8", "8.8.4.4"]);

const READY_STATE_LABELS = {
  0: "disconnected",
  1: "connected",
  2: "connecting",
  3: "disconnecting",
};

export const getDatabaseStatus = () => ({
  readyState: mongoose.connection.readyState,
  state: READY_STATE_LABELS[mongoose.connection.readyState] || "unknown",
  name: mongoose.connection.name || null,
});

const connectDatabase = async () => {
  try {
    if (!env.MONGODB_URI) {
      throw new Error("MONGODB_URI is missing from .env");
    }

    await mongoose.connect(env.MONGODB_URI, {
      serverSelectionTimeoutMS: 15000,
    });

    logger.info(
      {
        database: mongoose.connection.name,
        readyState: mongoose.connection.readyState,
      },
      "MongoDB connected successfully"
    );
  } catch (error) {
    logger.error({ err: error }, "MongoDB connection failed");
    process.exit(1);
  }
};

export const disconnectDatabase = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info("MongoDB connection closed");
  }
};

export default connectDatabase;
