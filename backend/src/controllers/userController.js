import User from "../models/User.js";
import mongoose from "mongoose";
import { onlineUsers } from "../socket.js";
import { discardUpload } from "../utils/discardUpload.js";

// -> { skip: true } nothing sent, { error } invalid, { value } a usable username
const readUsername = (raw) => {
  if (!raw) return { skip: true };
  if (typeof raw !== "string") return { error: "Username must be text" };
  const value = raw.trim();
  if (value.length < 3 || value.length > 20) {
    return { error: "Username must be between 3 and 20 characters" };
  }
  return { value };
};

const saveFailed = (res, err, fallbackMessage) => {
  if (err?.code === 11000) {
    return res.status(409).json({ message: "Username already taken" });
  }
  if (err?.name === "ValidationError") {
    return res.status(400).json({ message: Object.values(err.errors)[0]?.message ?? "Invalid input" });
  }
  console.error(fallbackMessage, err);
  return res.status(500).json({ message: fallbackMessage });
};

export const uploadAvatar = async (req, res) => {
  try {
    const username = readUsername(req.body?.username);
    if (username.error) {
      await discardUpload(req.file);
      return res.status(400).json({ message: username.error });
    }

    const user = await User.findById(req.user.userId);

    if (!user) {
      await discardUpload(req.file);
      return res.status(404).json({
        message: "User not found",
      });
    }

    if (req.file) {
      user.avatar = `/uploads/avatars/${req.file.filename}`;
    }

    if (username.value) {
      user.username = username.value;
    }

    await user.save();

    // passwordHash / refreshTokenHash are stripped by the User model's toJSON
    res.json(user);
  } catch (err) {
    await discardUpload(req.file);
    saveFailed(res, err, "Upload failed");
  }
};

// get my profile
export const getMyProfile = async (req, res) => {
  try {
    const profile = await User.findById(req.user.userId);
    if (!profile) {
      return res.status(404).json({ message: "profile not found" });
    }

    return res.status(200).json(profile);
  } catch (error) {
    return res.status(500).json({ message: "Server error" });
  }
};

// get all online users
export const getOnlineUsers = async (req, res) => {
  try {
    const ids = Array.from(onlineUsers.keys());

    // SAFE conversion
    const objectIds = ids
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (objectIds.length === 0) {
      return res.json([]);
    }

    const users = await User.find(
      { _id: { $in: objectIds } },
      "username avatar",
    );

    return res.json(users);
  } catch (err) {
    console.error("getOnlineUsers failed:", err);
    return res.status(500).json({ message: "Server error" });
  }
};

// update username
export const updateProfile = async (req, res) => {
  try {
    const username = readUsername(req.body?.username);
    if (username.error) {
      return res.status(400).json({ message: username.error });
    }

    const user = await User.findById(req.user.userId);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (username.value) {
      user.username = username.value;
    }

    await user.save();

    res.json(user);
  } catch (err) {
    saveFailed(res, err, "Update failed");
  }
};
