import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import { EVENTS } from "./realtime/events.js";
import { createCallService } from "./realtime/callService.js";
import { getAllowedOrigins } from "./config/cors.js";

// userId -> Set<socketId>. A user can have several sockets (several tabs); they are "online" while
// at least one is connected. Exported because GET /user/online-users reads the keys.
export const onlineUsers = new Map();

// Errors that mean "this client is not part of that call any more" are also pushed as an event, so
// a client that fire-and-forgets a signaling message still finds out.
const CLIENT_MUST_LEAVE = new Set(["SESSION_NOT_FOUND", "NOT_A_MEMBER", "STALE_SOCKET"]);

const authError = (code) => {
  const error = new Error("Authentication error");
  error.data = { code }; // lets the client tell "token expired" (refresh it) from "token invalid"
  return error;
};

// A number from the environment. Unset, blank ("NAME=" copied from an example file) or invalid values
// fall back to the default - a blank must NOT become 0 (Number("") is 0, which would mean "no grace period").
export const numberFromEnv = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const initSocket = (server) => {
  const io = new Server(server, {
    cors: { origin: getAllowedOrigins() ?? "*", methods: ["GET", "POST"] },
    // Notice dead connections quickly so a partner who lost network is detected in ~18 s, not ~45 s.
    pingInterval: numberFromEnv("SOCKET_PING_INTERVAL_MS", 10_000),
    pingTimeout: numberFromEnv("SOCKET_PING_TIMEOUT_MS", 8_000),
    maxHttpBufferSize: 100_000, // signaling messages are a few KB; refuse anything bigger
  });

  const service = createCallService({
    presence: onlineUsers,
    send: (socketId, event, payload) => io.to(socketId).emit(event, payload),
    broadcast: (event, payload) => io.emit(event, payload),
    options: {
      reconnectGraceMs: numberFromEnv("CALL_RECONNECT_GRACE_MS", 15_000),
      joinTimeoutMs: numberFromEnv("CALL_JOIN_TIMEOUT_MS", 60_000),
      recentMatchTtlMs: numberFromEnv("RECENT_MATCH_TTL_MS", 0),
    },
    log: process.env.NODE_ENV === "test" ? undefined : (what, detail) => console.log(`[realtime] ${what}: ${detail}`),
  });

  // Authenticate the handshake. The token is read from `auth` on EVERY (re)connect attempt.
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || token.length === 0) return next(authError("NO_TOKEN"));
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
      const userId = decoded.userId === undefined ? "" : String(decoded.userId);
      if (!userId) return next(authError("INVALID_TOKEN"));
      socket.data.userId = userId;
      socket.data.role = decoded.role;
      return next();
    } catch (error) {
      return next(authError(error.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "INVALID_TOKEN"));
    }
  });

  io.on("connection", (socket) => {
    service.onConnect(socket.data.userId, socket.id);

    // Register an event handler that (a) accepts both `emit(event, payload, ack)` and `emit(event, ack)`,
    // (b) can never crash the process, and (c) reports rejections to the client.
    const on = (event, handler) => {
      socket.on(event, (...args) => {
        const ack = typeof args[args.length - 1] === "function" ? args.pop() : null;
        const payload = args[0];
        let result;
        try {
          result = handler(payload);
        } catch (error) {
          console.error(`socket event "${event}" failed:`, error);
          result = { ok: false, error: "SERVER_ERROR" };
        }
        if (ack) ack(result);
        if (!result.ok && CLIENT_MUST_LEAVE.has(result.error)) {
          socket.emit(EVENTS.CALL_ERROR, { sessionId: payload?.sessionId, code: result.error });
        }
      });
    };

    on(EVENTS.FIND_MATCH, () => service.findMatch(socket.id));
    on(EVENTS.CANCEL_MATCH, () => service.cancelMatch(socket.id));
    on(EVENTS.CALL_JOIN, (payload) => service.joinCall(socket.id, payload));
    on(EVENTS.CALL_OFFER, (payload) => service.relaySignal(socket.id, EVENTS.CALL_OFFER, payload));
    on(EVENTS.CALL_ANSWER, (payload) => service.relaySignal(socket.id, EVENTS.CALL_ANSWER, payload));
    on(EVENTS.ICE_CANDIDATE, (payload) => service.relaySignal(socket.id, EVENTS.ICE_CANDIDATE, payload));
    on(EVENTS.CALL_CONNECTED, (payload) => service.markConnected(socket.id, payload));
    on(EVENTS.CALL_END, (payload) => service.endCall(socket.id, payload));

    socket.on("disconnect", () => service.onDisconnect(socket.id));
  });

  return {
    io,
    onlineUsers,
    service,
    close: () => {
      service.shutdown();
      return new Promise((resolve) => io.close(resolve));
    },
  };
};

export default initSocket;
