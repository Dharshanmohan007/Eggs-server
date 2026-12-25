import mongoose from "mongoose";

const productCategorySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Category name is required"],
      trim: true,
      minlength: [2, "Category name must be at least 2 characters"],
      maxlength: [80, "Category name cannot exceed 80 characters"],
    },
    normalizedName: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    eggTypeKey: {
      type: String,
      required: [true, "Egg type key is required"],
      trim: true,
      lowercase: true,
      minlength: [2, "Egg type key must be at least 2 characters"],
      maxlength: [60, "Egg type key cannot exceed 60 characters"],
    },
    description: {
      type: String,
      trim: true,
      maxlength: [500, "Description cannot exceed 500 characters"],
      default: "",
    },
    displayOrder: {
      type: Number,
      default: 0,
      validate: {
        validator: (value) => Number.isInteger(value) && value >= 0,
        message: "Display order must be a non-negative integer",
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

productCategorySchema.index({ eggTypeKey: 1 }, { unique: true });
productCategorySchema.index({ normalizedName: 1 }, { unique: true });
productCategorySchema.index({ isActive: 1, displayOrder: 1, name: 1 });

productCategorySchema.pre("validate", function normalizeCategoryKeys() {
  if (this.name) {
    this.normalizedName = this.name.trim().toLowerCase();
  }
  if (this.eggTypeKey) {
    this.eggTypeKey = this.eggTypeKey.trim().toLowerCase();
  }
});

const ProductCategory =
  mongoose.models.ProductCategory ||
  mongoose.model("ProductCategory", productCategorySchema);

export default ProductCategory;
