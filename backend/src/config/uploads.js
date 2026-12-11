import path from "node:path";
import { fileURLToPath } from "node:url";

// Where uploaded files are stored. Defaults to backend/uploads (the same place as before, but now
// independent of the directory the server is started from). On Render, point UPLOAD_DIR at a
// persistent disk (for example /var/data/uploads) so uploads survive restarts and deploys.
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(backendRoot, "uploads");
