
import mongoose from "mongoose";
import dns from "node:dns";
import AppError from "../utils/AppError.js";
import env from "./env.js";
import logger from "../utils/logger.js";

// Use Google DNS locally when needed for MongoDB Atlas SRV lookups; skip overriding serverless runtime DNS
if (!process.env.VERCEL) {
  dns.setServers(["8.8.8.8", "8.8.4.4"]);
}

const READY_STATE_LABELS = {
  0: "disconnected",
  1: "connected",
  2: "connecting",
  3: "disconnecting",
};

let pendingConnectionPromise = null;

export const getDatabaseStatus = () => ({
  readyState: mongoose.connection.readyState,
  state: READY_STATE_LABELS[mongoose.connection.readyState] || "unknown",
  name: mongoose.connection.name || null,
});

const connectDatabase = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (!env.MONGODB_URI) {
    throw AppError.serviceUnavailable(
      "MONGODB_URI is not configured on the server",
      "DATABASE_NOT_CONFIGURED"
    );
  }

  if (!pendingConnectionPromise) {
    pendingConnectionPromise = mongoose
      .connect(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 15000,
      })
      .then(() => {
        logger.info(
          {
            database: mongoose.connection.name,
            readyState: mongoose.connection.readyState,
          },
          "MongoDB connected successfully"
        );
        return mongoose.connection;
      })
      .catch((error) => {
        logger.error({ err: error }, "MongoDB connection failed");
        throw AppError.serviceUnavailable(
          "Unable to connect to the database",
          "DATABASE_UNAVAILABLE"
        );
      })
      .finally(() => {
        pendingConnectionPromise = null;
      });
  }

  return pendingConnectionPromise;
};

export const disconnectDatabase = async () => {
  pendingConnectionPromise = null;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info("MongoDB connection closed");
  }
};

export default connectDatabase;
