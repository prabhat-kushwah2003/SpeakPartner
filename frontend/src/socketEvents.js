// Socket.IO event names. This file mirrors backend/src/realtime/events.js - keep both in sync.
//
// Naming rule: kebab-case. Client -> server events are commands (find-match, call-join, call-end ...),
// server -> client events are notifications (match-found, call-ready, call-ended ...).
// WebRTC signaling events (call-offer, call-answer, ice-candidate) use the same name in both directions.
//
// Every signaling payload carries { sessionId, epoch }:
//   sessionId - which call the message belongs to (a new call = a new id)
//   epoch     - which negotiation of that call (it goes up when both sides must negotiate again,
//               e.g. after a refresh or reconnect). Messages with an old sessionId/epoch are ignored.
export const EVENTS = Object.freeze({
  ONLINE_USERS: "online-users",

  FIND_MATCH: "find-match",
  CANCEL_MATCH: "cancel-match",
  WAITING: "waiting",
  MATCH_CANCELLED: "match-cancelled",
  MATCH_FOUND: "match-found",

  CALL_JOIN: "call-join",
  CALL_READY: "call-ready",
  CALL_CONNECTED: "call-connected",
  CALL_END: "call-end",
  CALL_ENDED: "call-ended",
  CALL_DISPLACED: "call-displaced",
  PARTNER_STATUS: "partner-status",
  CALL_ERROR: "call-error",

  CALL_OFFER: "call-offer",
  CALL_ANSWER: "call-answer",
  ICE_CANDIDATE: "ice-candidate",
});

export const END_REASONS = Object.freeze({
  PARTNER_LEFT: "partner-left",
  PARTNER_DISCONNECTED: "partner-disconnected",
  PARTNER_NO_SHOW: "partner-no-show",
});
