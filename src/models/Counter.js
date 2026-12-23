import mongoose from "mongoose";

const counterSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
      trim: true,
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: false,
    versionKey: false,
  }
);

const Counter =
  mongoose.models.Counter || mongoose.model("Counter", counterSchema);

export const generateDeliveryReference = async (now = new Date()) => {
  const year = now.getUTCFullYear();
  const counterKey = `delivery_ref_${year}`;

  const doc = await Counter.findOneAndUpdate(
    { _id: counterKey },
    { $inc: { seq: 1 } },
    {
      upsert: true,
      returnDocument: "after",
    }
  );

  return `DEL-${year}-${String(doc.seq).padStart(5, "0")}`;
};

export default Counter;
