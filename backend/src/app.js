import path from "node:path";
import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import authRoutes from "./routes/auth.routes.js";
import profileRoutes from "./routes/profile.routes.js";
import verificationRoutes from "./routes/verification.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import onlineRoutes from "./routes/online.routes.js";
import userRoutes from "./routes/userRoutes.routes.js";
import webrtcRoutes from "./routes/webrtc.routes.js";
import authMiddleware from "./middlewares/auth.middleware.js";
import adminMiddleware from "./middlewares/admin.middleware.js";
import errorHandler, { notFound } from "./middlewares/error.middleware.js";
import { getAllowedOrigins } from "./config/cors.js";
import { UPLOAD_DIR } from "./config/uploads.js";

const app = express();

app.disable("x-powered-by");

// CORS_ORIGINS="https://a.com,https://b.com" restricts browsers to those origins; unset = open (as before)
const allowedOrigins = getAllowedOrigins();
app.use(cors(allowedOrigins ? { origin: allowedOrigins } : undefined));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// uploads
// - avatars are shown to other users, so they stay public
// - ID verification documents are private: only a logged-in admin may open them
app.use("/uploads/avatars", express.static(path.join(UPLOAD_DIR, "avatars")));
app.use("/uploads/ids", authMiddleware, adminMiddleware, express.static(path.join(UPLOAD_DIR, "ids")));

// auth routes
app.use("/auth", authRoutes);

app.use("/profile", profileRoutes);

app.use("/verification", verificationRoutes);

app.use("/admin", adminRoutes);

app.use("/online", onlineRoutes);

app.use("/user", userRoutes);

app.use("/webrtc", webrtcRoutes);

app.get("/", (req, res) => {
  res.send("SpeakPartner API running");
});

// cheap liveness check (use it as the Render "Health Check Path" or for an uptime pinger)
app.get("/health", (req, res) => {
  res.json({ status: "ok", db: mongoose.connection.readyState === 1 ? "connected" : "connecting" });
});

app.use(notFound);
app.use(errorHandler);

export default app;
