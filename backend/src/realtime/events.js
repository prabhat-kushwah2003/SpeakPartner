// Socket.IO event names, shared BY CONVENTION between backend and frontend.
// The frontend keeps an identical copy in `frontend/src/socketEvents.js` - keep both files in sync.
//
// Naming rule: kebab-case.
//  - client -> server events are commands            (find-match, cancel-match, call-join, call-end ...)
//  - server -> client events are notifications        (match-found, call-ready, call-ended ...)
//  - WebRTC signaling events (call-offer, call-answer, ice-candidate) keep the SAME name in both
//    directions: the client sends them, the server validates them and relays them to the partner.
//
// Every signaling payload carries { sessionId, epoch }.
//   sessionId - which call this message belongs to (a new call = a new id)
//   epoch     - which negotiation of that call (bumps when both sides must negotiate again,
//               e.g. after a page refresh or a socket reconnect). Anything with an old
//               sessionId/epoch is dropped, so stale events can never touch a newer call.
export const EVENTS = Object.freeze({
  // presence
  ONLINE_USERS: "online-users", // server -> client  [userId, ...]

  // matching
  FIND_MATCH: "find-match", // client -> server  (ack: { ok, status: "waiting" | "matched" } | { ok:false, error })
  CANCEL_MATCH: "cancel-match", // client -> server  (ack: { ok })
  WAITING: "waiting", // server -> client  search accepted, no partner yet
  MATCH_CANCELLED: "match-cancelled", // server -> client  { reason: "cancelled" | "replaced" | "timeout" }
  MATCH_FOUND: "match-found", // server -> client  { sessionId, partnerId }

  // call lifecycle
  CALL_JOIN: "call-join", // client -> server  { sessionId }  "my media is ready" (also used to re-join)
  CALL_READY: "call-ready", // server -> client  { sessionId, epoch, initiator, partnerId }  start negotiating
  CALL_CONNECTED: "call-connected", // client -> server  { sessionId, epoch }  peer connection is up
  CALL_END: "call-end", // client -> server  { sessionId }  hang up
  CALL_ENDED: "call-ended", // server -> client  { sessionId, reason }
  CALL_DISPLACED: "call-displaced", // server -> client  { sessionId }  the call moved to another tab
  PARTNER_STATUS: "partner-status", // server -> client  { sessionId, status: "reconnecting" | "online" }
  CALL_ERROR: "call-error", // server -> client  { sessionId, code }

  // WebRTC signaling (relayed, validated)
  CALL_OFFER: "call-offer",
  CALL_ANSWER: "call-answer",
  ICE_CANDIDATE: "ice-candidate",
});

// Why a call ended (CALL_ENDED.reason)
export const END_REASONS = Object.freeze({
  PARTNER_LEFT: "partner-left", // partner pressed End Call / left the call page
  PARTNER_DISCONNECTED: "partner-disconnected", // partner's connection did not come back in time
  PARTNER_NO_SHOW: "partner-no-show", // matched, but the partner never opened the call page
});
