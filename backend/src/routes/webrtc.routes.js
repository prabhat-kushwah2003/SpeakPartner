import express from "express";
import authMiddleware from "../middlewares/auth.middleware.js";
import { getIceServers } from "../controllers/webrtc.controller.js";

const router = express.Router();

router.get("/ice-servers", authMiddleware, getIceServers);

export default router;
