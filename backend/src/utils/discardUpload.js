import fs from "node:fs";

// When a request is rejected AFTER multer already saved the file, delete it again
// (otherwise every rejected attempt leaves an orphaned file - possibly an ID document - on disk).
export const discardUpload = async (file) => {
  if (file?.path) await fs.promises.unlink(file.path).catch(() => {});
};
