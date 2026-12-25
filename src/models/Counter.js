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

export const ensureOrderCounterInitialized = async (now = new Date()) => {
  const year = now.getUTCFullYear();
  const counterKey = `order_ref_${year}`;

  try {
    await Counter.updateOne(
      { _id: counterKey },
      { $setOnInsert: { seq: 0 } },
      { upsert: true }
    );
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }
  }

  return counterKey;
};

export const generateOrderReference = async (
  now = new Date(),
  session = null
) => {
  const year = now.getUTCFullYear();
  const counterKey = `order_ref_${year}`;

  if (!session) {
    await ensureOrderCounterInitialized(now);
  }

  const doc = await Counter.findOneAndUpdate(
    { _id: counterKey },
    { $inc: { seq: 1 } },
    {
      upsert: !session,
      returnDocument: "after",
      ...(session ? { session } : {}),
    }
  );

  if (!doc) {
    throw new Error(`Order counter ${counterKey} is not initialized`);
  }

  return `ORD-${year}-${String(doc.seq).padStart(5, "0")}`;
};

export default Counter;
