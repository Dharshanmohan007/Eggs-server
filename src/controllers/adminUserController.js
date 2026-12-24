import {
  approveUserAccount,
  createUserByAdmin,
  getUserDetails,
  listUsers,
  reactivateUserAccount,
  rejectUserAccount,
  suspendUserAccount,
} from "../services/adminUserService.js";
import { sendCreated, sendPaginated, sendSuccess } from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";

export const createUser = asyncHandler(async (req, res) => {
  const user = await createUserByAdmin({
    payload: req.body,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendCreated(res, {
    message: "User account created and activated successfully",
    data: { user },
  });
});

export const getUsers = asyncHandler(async (req, res) => {
  const result = await listUsers(req.validatedQuery || req.query);
  return sendPaginated(res, {
    message: "Users retrieved successfully",
    data: result.users,
    pagination: result.pagination,
  });
});

export const getUserById = asyncHandler(async (req, res) => {
  const details = await getUserDetails({ targetUserId: req.params.id });
  return sendSuccess(res, {
    message: "User details retrieved successfully",
    data: details,
  });
});

export const approveUser = asyncHandler(async (req, res) => {
  const user = await approveUserAccount({
    targetUserId: req.params.id,
    actingUser: req.user,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "User account approved successfully",
    data: { user },
  });
});

export const rejectUser = asyncHandler(async (req, res) => {
  const user = await rejectUserAccount({
    targetUserId: req.params.id,
    actingUser: req.user,
    reason: req.body.reason,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "User account rejected",
    data: { user },
  });
});

export const suspendUser = asyncHandler(async (req, res) => {
  const user = await suspendUserAccount({
    targetUserId: req.params.id,
    actingUser: req.user,
    reason: req.body.reason,
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "User account suspended",
    data: { user },
  });
});

export const reactivateUser = asyncHandler(async (req, res) => {
  const user = await reactivateUserAccount({
    targetUserId: req.params.id,
    actingUser: req.user,
    reason: req.body?.reason || "",
    ipAddress: req.ip || null,
  });

  return sendSuccess(res, {
    message: "User account reactivated successfully",
    data: { user },
  });
});
