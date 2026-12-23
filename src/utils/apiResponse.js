/**
 * Sends a standardized JSON success response.
 */
export const sendSuccess = (
  res,
  { statusCode = 200, message = "Success", data = null, meta = undefined } = {}
) => {
  const payload = {
    success: true,
    message,
  };

  if (data !== null) {
    payload.data = data;
  }

  if (meta !== undefined) {
    payload.meta = meta;
  }

  return res.status(statusCode).json(payload);
};

export const sendCreated = (res, options = {}) =>
  sendSuccess(res, { statusCode: 201, message: "Created", ...options });

export const sendPaginated = (
  res,
  { message = "Success", data = [], pagination } = {}
) =>
  sendSuccess(res, {
    statusCode: 200,
    message,
    data,
    meta: { pagination },
  });
