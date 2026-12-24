import { v2 as cloudinary } from "cloudinary";
import env from "../config/env.js";
import AppError from "../utils/AppError.js";
import logger from "../utils/logger.js";

export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_MAP = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

const ACCEPTED_MIMETYPES_BY_FORMAT = {
  jpg: new Set(["image/jpeg", "image/jpg"]),
  png: new Set(["image/png"]),
  webp: new Set(["image/webp"]),
};

const ACCEPTED_EXTENSIONS_BY_FORMAT = {
  jpg: new Set([".jpg", ".jpeg"]),
  png: new Set([".png"]),
  webp: new Set([".webp"]),
};

export const detectImageFormatFromMagicBytes = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { format: "jpg", mimeType: MIME_MAP.jpg };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { format: "png", mimeType: MIME_MAP.png };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { format: "webp", mimeType: MIME_MAP.webp };
  }

  return null;
};

export const validateEvidenceFileBuffer = (file) => {
  if (!file) return null;

  if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw AppError.badRequest(
      "Uploaded payment evidence file is empty",
      "INVALID_EVIDENCE_FILE"
    );
  }

  if (file.buffer.length > MAX_EVIDENCE_BYTES) {
    throw AppError.badRequest(
      "Uploaded payment evidence file exceeds the maximum allowed size of 5 MB",
      "FILE_TOO_LARGE"
    );
  }

  const detected = detectImageFormatFromMagicBytes(file.buffer);
  if (!detected) {
    throw AppError.badRequest(
      "Payment evidence must be a valid JPG, PNG, or WebP image (file signature rejected)",
      "INVALID_EVIDENCE_FORMAT"
    );
  }

  const declaredMime = String(file.mimetype || "")
    .trim()
    .toLowerCase();
  if (
    !declaredMime ||
    !ACCEPTED_MIMETYPES_BY_FORMAT[detected.format].has(declaredMime)
  ) {
    throw AppError.badRequest(
      "Payment evidence MIME type does not match actual image contents",
      "EVIDENCE_MIME_MISMATCH"
    );
  }

  const originalName = String(file.originalname || "").trim();
  const dotIdx = originalName.lastIndexOf(".");
  if (dotIdx > 0) {
    const ext = originalName.slice(dotIdx).toLowerCase();
    if (!ACCEPTED_EXTENSIONS_BY_FORMAT[detected.format].has(ext)) {
      throw AppError.badRequest(
        "Payment evidence file extension does not match actual image format",
        "EVIDENCE_EXTENSION_MISMATCH"
      );
    }
  }

  return {
    format: detected.format,
    mimeType: detected.mimeType,
    bytes: file.buffer.length,
    originalFilename: originalName.slice(0, 200),
  };
};

const ensureCloudinaryConfigured = () => {
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } =
    env;

  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    throw AppError.serviceUnavailable(
      "Cloudinary payment evidence storage credentials are not configured on the server",
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true,
  });
};

export const getCloudinaryEvidenceFolder = (deliveryId) => {
  const root = String(env.CLOUDINARY_FOLDER || "green-valley-eggs").replace(
    /^\/+|\/+$/g,
    ""
  );
  const envSegment =
    env.NODE_ENV === "production" ? "prod" : env.NODE_ENV === "test" ? "test" : "dev";
  return `${root}/${envSegment}/payment-evidence/${deliveryId.toString()}`;
};

const defaultCloudinaryAdapter = {
  async uploadEvidence({ buffer, deliveryId, validatedMeta }) {
    ensureCloudinaryConfigured();
    const folder = getCloudinaryEvidenceFolder(deliveryId);

    const uploadResult = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: "image",
          type: "authenticated",
          allowed_formats: ["jpg", "jpeg", "png", "webp"],
          use_filename: false,
          unique_filename: true,
          overwrite: false,
        },
        (error, result) => {
          if (error) return reject(error);
          return resolve(result);
        }
      );
      stream.end(buffer);
    });

    return {
      storageProvider: "CLOUDINARY",
      publicId: uploadResult.public_id,
      assetId: uploadResult.asset_id || null,
      originalFilename: validatedMeta.originalFilename,
      format:
        uploadResult.format === "jpeg"
          ? "jpg"
          : uploadResult.format || validatedMeta.format,
      mimeType: validatedMeta.mimeType,
      bytes: uploadResult.bytes || validatedMeta.bytes,
      width: uploadResult.width || null,
      height: uploadResult.height || null,
      resourceType: "image",
      deliveryType: uploadResult.type || "authenticated",
    };
  },

  async fetchEvidenceBuffer(evidence) {
    ensureCloudinaryConfigured();
    const expiresAtUnix = Math.floor(Date.now() / 1000) + 60;
    const signedUrl = cloudinary.utils.private_download_url(
      evidence.publicId,
      evidence.format || "jpg",
      {
        resource_type: evidence.resourceType || "image",
        type: evidence.deliveryType || "authenticated",
        expires_at: expiresAtUnix,
      }
    );

    const response = await fetch(signedUrl);
    if (!response.ok) {
      throw AppError.notFound(
        "Unable to retrieve payment evidence image from cloud storage",
        "EVIDENCE_RETRIEVAL_FAILED"
      );
    }

    const arrayBuf = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      mimeType: evidence.mimeType,
    };
  },

  async destroyEvidence(publicId) {
    if (!publicId) return { ok: true };
    ensureCloudinaryConfigured();
    const res = await cloudinary.uploader.destroy(publicId, {
      resource_type: "image",
      type: "authenticated",
      invalidate: true,
    });
    if (res && res.result !== "ok" && res.result !== "not found") {
      return { ok: false, result: res.result };
    }
    return { ok: true, result: res?.result || "ok" };
  },
};

let activeAdapter = defaultCloudinaryAdapter;
let orphanFailureObserver = null;

export const setEvidenceStorageAdapter = (customAdapter) => {
  activeAdapter = customAdapter;
};

export const resetEvidenceStorageAdapter = () => {
  activeAdapter = defaultCloudinaryAdapter;
  orphanFailureObserver = null;
};

export const setOrphanCleanupFailureObserver = (observerFn) => {
  orphanFailureObserver = typeof observerFn === "function" ? observerFn : null;
};

export const uploadValidatedPaymentEvidence = async ({
  file,
  deliveryId,
  actingUserId,
}) => {
  const validatedMeta = validateEvidenceFileBuffer(file);
  if (!validatedMeta) return null;

  const uploaded = await activeAdapter.uploadEvidence({
    buffer: file.buffer,
    deliveryId,
    validatedMeta,
  });

  return {
    ...uploaded,
    uploadedBy: actingUserId,
    uploadedAt: new Date(),
  };
};

export const fetchAuthorizedPaymentEvidence = async (evidence) => {
  if (!evidence?.publicId) {
    throw AppError.notFound(
      "No payment evidence image is attached to this payment record",
      "EVIDENCE_NOT_FOUND"
    );
  }
  return activeAdapter.fetchEvidenceBuffer(evidence);
};

export const destroyPaymentEvidenceSafe = async (publicId, context = {}) => {
  if (!publicId) return { destroyed: true, orphanCleanupRequired: false };

  try {
    const result = await activeAdapter.destroyEvidence(publicId);
    if (result && result.ok === false) {
      const payload = {
        storageProvider: "CLOUDINARY",
        publicId,
        deliveryId: context.deliveryId ? String(context.deliveryId) : null,
        reason: context.reason || "TRANSACTION_ROLLBACK",
        orphanCleanupRequired: true,
        errorCode: "CLOUDINARY_DESTROY_NON_OK",
        errorMessage: `Unexpected deletion result: ${String(result.result || "unknown")}`,
      };
      logger.warn(
        payload,
        "Payment evidence cleanup returned non-ok status; orphaned asset marked for cleanup"
      );
      orphanFailureObserver?.(payload);
      return { destroyed: false, ...payload };
    }
    return { destroyed: true, orphanCleanupRequired: false };
  } catch (error) {
    const payload = {
      storageProvider: "CLOUDINARY",
      publicId,
      deliveryId: context.deliveryId ? String(context.deliveryId) : null,
      reason: context.reason || "TRANSACTION_ROLLBACK",
      orphanCleanupRequired: true,
      errorCode: error?.http_code || error?.code || "CLOUDINARY_DESTROY_ERROR",
      errorMessage: error?.message || "Cloudinary destroy operation failed",
    };
    logger.warn(
      payload,
      "Failed to delete orphaned Cloudinary payment evidence; asset marked for cleanup"
    );
    orphanFailureObserver?.(payload);
    return { destroyed: false, ...payload };
  }
};
