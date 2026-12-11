import { io } from "socket.io-client";
import { refreshAccessToken, isNetworkFailure, endSession } from "./api/axios.js";

// Same server as the REST API unless VITE_SOCKET_URL says otherwise.
const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || import.meta.env.VITE_API_URL;

// ONE socket for the whole app, created once (React navigation never creates or closes it).
//  - autoConnect:false  -> it connects after login (connectSocket) and not before.
//  - auth is a FUNCTION  -> Socket.IO calls it on EVERY connection attempt, including automatic
//    reconnects, so a reconnect after the 15-minute access token expired still sends the newest
//    token (a static `socket.auth = { token }` would keep sending the expired one).
const socket = io(SOCKET_URL, {
  autoConnect: false,
  transports: ["websocket", "polling"], // WebSocket first; plain HTTP polling only if WebSocket is blocked
  auth: (callback) => callback({ token: sessionStorage.getItem("accessToken") }),
  // Retry quickly: a call is waiting for this connection to come back (the server keeps the call for a
  // grace period, 15 s by default). The Socket.IO defaults (1 s -> 5 s backoff, 20 s per attempt) are
  // too relaxed for that: an attempt that hangs on a dead network would eat most of the grace period.
  reconnectionDelay: 500,
  reconnectionDelayMax: 3000,
  timeout: 8000,
});

let wantsConnection = false;
let authFailures = 0;

// When the server rejects the handshake it does NOT retry on its own (that is how Socket.IO works),
// so an expired token would leave the user offline until a page reload. Refresh the token and reconnect.
socket.on("connect_error", async (error) => {
  if (!wantsConnection || error?.message !== "Authentication error") return; // network errors: Socket.IO retries itself

  authFailures += 1;
  if (authFailures > 3) {
    console.error("Socket authentication keeps failing - giving up.");
    return;
  }

  try {
    await refreshAccessToken();
    if (wantsConnection && !socket.active) socket.connect();
  } catch (refreshError) {
    if (isNetworkFailure(refreshError)) {
      // offline: try again shortly instead of logging the user out
      setTimeout(() => {
        if (wantsConnection && !socket.active) socket.connect();
      }, 3000);
    } else {
      endSession(); // refresh token missing, expired or revoked: the session is over
    }
  }
});

socket.on("connect", () => {
  authFailures = 0;
});

// Safe to call any number of times: does nothing while connected / connecting / reconnecting.
export const connectSocket = () => {
  wantsConnection = true;
  if (!socket.active) socket.connect();
};

// Always disconnects (even while still connecting) and stops any automatic reconnect attempts.
export const disconnectSocket = () => {
  wantsConnection = false;
  socket.disconnect();
};

export default socket;
