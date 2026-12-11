import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import { UPLOAD_DIR } from "../config/uploads.js";

const DESTINATION = path.join(UPLOAD_DIR, "ids");

// The file extension comes from the validated mime type, never from the client-chosen file name
// (otherwise "evil.html" sent as image/png would be stored - and served - as an .html file).
const EXTENSIONS = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "application/pdf": ".pdf",
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(DESTINATION, { recursive: true });
    cb(null, DESTINATION);
  },
  filename: (req, file, cb) => {
    cb(null, `${req.user.userId}-${Date.now()}${EXTENSIONS[file.mimetype]}`);
  },
});

const fileFilter = (req, file, cb) => {
  if (EXTENSIONS[file.mimetype]) {
    cb(null, true);
  } else {
    cb(new Error("Invalid file type"), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 1 }, // 10 MB
});

export default upload;
