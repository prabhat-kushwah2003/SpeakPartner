import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import { UPLOAD_DIR } from "../config/uploads.js";

const DESTINATION = path.join(UPLOAD_DIR, "avatars");

// extension from the validated mime type, not from the client-chosen file name
const EXTENSIONS = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(DESTINATION, { recursive: true });
    cb(null, DESTINATION);
  },

  filename: (req, file, cb) => {
    cb(null, req.user.userId + "-" + Date.now() + EXTENSIONS[file.mimetype]);
  },
});

const fileFilter = (req, file, cb) => {
  if (EXTENSIONS[file.mimetype]) {
    cb(null, true);
  } else {
    cb(new Error("Only images allowed"), false);
  }
};

const uploadAvatar = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }, // 10 MB
});

export default uploadAvatar;
