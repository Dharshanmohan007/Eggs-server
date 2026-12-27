import mongoose from "mongoose";

const rateLimitEntrySchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    hits: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    resetTime: {
      type: Date,
      required: true,
    },
  },
  {
    _id: false,
    versionKey: false,
    collection: "ratelimitentries",
  }
);

rateLimitEntrySchema.index({ resetTime: 1 }, { expireAfterSeconds: 0 });

const RateLimitEntry =
  mongoose.models.RateLimitEntry ||
  mongoose.model("RateLimitEntry", rateLimitEntrySchema);

export default RateLimitEntry;
