
import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import helmet from "helmet";
import connectDatabase from "./config/db.js";

dotenv.config();

const app = express();

app.use(helmet());

app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:5173",
  })
);

app.use(express.json());

app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Green Valley Eggs API is running",
  });
});

const startServer = async () => {
  await connectDatabase();

  const PORT = process.env.PORT || 5000;

  app.listen(PORT, () => {
    console.log(`Green Valley Eggs server running on port ${PORT}`);
  });
};

startServer();
