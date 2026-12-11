import crypto from "node:crypto";

const DEFAULT_STUN = ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"];

const list = (value) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

// GET /webrtc/ice-servers  (logged-in users only)
//
// STUN lets two browsers discover their public address; TURN relays the media when a direct
// connection is impossible (strict NATs, mobile carriers, corporate firewalls). STUN alone is
// enough for many home networks and for two tabs on one computer, but NOT for every real user.
// Credentials stay on the server (environment variables) and are never bundled into the frontend.
//
//   STUN_URLS             comma-separated, optional (defaults to two public Google STUN servers)
//   TURN_URLS             comma-separated, e.g. turn:turn.example.com:3478,turns:turn.example.com:5349
//   TURN_USERNAME / TURN_CREDENTIAL      static credentials from your TURN provider, OR
//   TURN_SHARED_SECRET                   coturn "use-auth-secret": short-lived credentials are generated per user
//   TURN_CREDENTIAL_TTL_SECONDS          lifetime of generated credentials (default 3600)
export const getIceServers = (req, res) => {
  const stunUrls = list(process.env.STUN_URLS);
  const iceServers = [{ urls: stunUrls.length > 0 ? stunUrls : DEFAULT_STUN }];

  const turnUrls = list(process.env.TURN_URLS);
  if (turnUrls.length > 0) {
    if (process.env.TURN_SHARED_SECRET) {
      const ttl = Number(process.env.TURN_CREDENTIAL_TTL_SECONDS) || 3600;
      const username = `${Math.floor(Date.now() / 1000) + ttl}:${req.user.userId}`;
      const credential = crypto.createHmac("sha1", process.env.TURN_SHARED_SECRET).update(username).digest("base64");
      iceServers.push({ urls: turnUrls, username, credential });
    } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      iceServers.push({ urls: turnUrls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    } else {
      console.warn("TURN_URLS is set but neither TURN_SHARED_SECRET nor TURN_USERNAME/TURN_CREDENTIAL is - TURN ignored");
    }
  }

  res.set("Cache-Control", "no-store");
  return res.json({ iceServers });
};
