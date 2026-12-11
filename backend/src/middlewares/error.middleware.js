// Last-resort handlers, so API clients always get JSON (never an HTML stack-trace page).
export const notFound = (req, res) => {
  res.status(404).json({ message: "Not found" });
};

// Express treats a function with FOUR arguments as the error handler, so `next` must stay in the signature.
export default function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);

  if (err?.name === "MulterError") {
    const message = err.code === "LIMIT_FILE_SIZE" ? "File is too large (maximum 10 MB)" : err.message;
    return res.status(400).json({ message });
  }
  if (err?.message === "Invalid file type" || err?.message === "Only images allowed") {
    return res.status(400).json({ message: err.message });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON body" });
  }

  console.error("Unhandled error:", err);
  return res.status(500).json({ message: "Server error" });
}
