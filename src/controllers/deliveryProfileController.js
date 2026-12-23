import { serializeUser } from "../services/authService.js";
import { sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const getDeliveryProfile = asyncHandler(async (req, res) =>
  sendSuccess(res, {
    message: "Delivery profile retrieved",
    data: { user: serializeUser(req.user) },
  })
);
