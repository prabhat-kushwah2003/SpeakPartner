import path from "node:path";
import Verification from "../models/verification.js";
import { discardUpload } from "../utils/discardUpload.js";

export const uploadVerification = async (req, res) => {
  try {
    const { documentType } = req.body ?? {};

    if (!req.file || typeof documentType !== "string" || !documentType) {
      await discardUpload(req.file);
      return res.status(400).json({
        message: "Document and type required",
      });
    }

    const existing = await Verification.findOne({
      userId: req.user.userId,
    });

    if (existing) {
      await discardUpload(req.file);
      return res
        .status(409)
        .json({ message: "Verification already submitted" });
    }

    const verification = await Verification.create({
      userId: req.user.userId,
      documentType,
      // stored relative to the backend folder, e.g. "uploads/ids/<file>" (same shape as before; no server paths in the DB)
      documentPath: path.posix.join("uploads", "ids", req.file.filename),
    });

    return res.status(201).json({
      message: "verification submitted",
      status: verification.status,
    });
  } catch (error) {
    await discardUpload(req.file);
    if (error?.name === "ValidationError") {
      return res.status(400).json({ message: Object.values(error.errors)[0]?.message ?? "Invalid input" });
    }
    if (error?.code === 11000) {
      return res.status(409).json({ message: "Verification already submitted" });
    }
    console.error("uploadVerification failed:", error);
    return res.status(500).json({
      message: "Server error",
    });
  }
};

// get my verification status
export const getMyVerificationStatus = async (req, res) => {
  try {
    const verification = await Verification.findOne({
      userId: req.user.userId,
    });

    if (!verification) {
      return res.status(404).json({
        message: "No verification found",
      });
    }

    return res.status(200).json({
      status: verification.status,
    });
  } catch (error) {
    return res.status(500).json({ message: "Server error" });
  }
};
