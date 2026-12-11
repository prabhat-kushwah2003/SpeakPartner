import "dotenv/config"; // first import: .env is loaded before any other module reads process.env
import http from "node:http";
import mongoose from "mongoose";
import app from "./src/app.js";
import connectDB from "./src/config/db.js";
import { assertRequiredEnv } from "./src/config/env.js";
import initSocket from "./src/socket.js";

assertRequiredEnv();
connectDB();

const server = http.createServer(app);
const realtime = initSocket(server);

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`server running on port ${PORT}`);
});

// Render sends SIGTERM when it stops or redeploys the service: close sockets and the database cleanly.
let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  setTimeout(() => process.exit(0), 5000).unref(); // never hang on a stuck connection
  try {
    await realtime.close(); // stops the sockets and the HTTP server
    await mongoose.connection.close();
  } catch (error) {
    console.error("error during shutdown:", error.message);
  }
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// a forgotten await must not silently kill (or silently hide) a problem
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});
