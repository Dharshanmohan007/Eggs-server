import multer from "multer";
import { MAX_EVIDENCE_BYTES } from "../services/evidenceStorageService.js";

const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_EVIDENCE_BYTES,
    files: 1,
    fields: 20,
  },
});

const singleEvidenceUpload = upload.single("evidence");

export const optionalPaymentEvidenceUpload = (req, res, next) => {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.includes("multipart/form-data")) {
    return next();
  }

  return singleEvidenceUpload(req, res, (err) => {
    if (err) {
      return next(err);
    }

    // Parse explicit integer string amountPaise submitted via multipart form data without floats
    if (req.body && typeof req.body.amountPaise === "string") {
      const trimmed = req.body.amountPaise.trim();
      if (/^\d+$/.test(trimmed)) {
        req.body.amountPaise = Number.parseInt(trimmed, 10);
      }
    }

    return next();
  });
};
