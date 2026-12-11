// Presence, random matching and call-session state for SpeakPartner.
//
// This module is plain JavaScript with NO Socket.IO dependency: it receives two callbacks,
//   send(socketId, event, payload)   deliver to ONE socket
//   broadcast(event, payload)        deliver to everybody
// and every decision (who may talk to whom, which events are valid) is made here, so it can be
// unit-tested with a fake clock and a fake `send` (see backend/test/callService.test.js).
//
// ── Per-user state ───────────────────────────────────────────────────────────────────────────
//   IDLE      not searching, not in a call
//   WAITING   in the matching queue (bound to the socket that pressed "Connect")
//   IN A CALL in exactly one session (a user can never be in two)
//
// ── Session state (WAITING → MATCHED → CONNECTING → CONNECTED → ENDED) ──────────────────────
//   MATCHED     two users were paired; `match-found` sent; waiting for BOTH to open the call page
//               and report "my camera/mic is ready" (`call-join`)
//   CONNECTING  both are ready; `call-ready` sent (epoch N); offer/answer/ICE are being exchanged
//   CONNECTED   both reported `call-connected` for the current epoch
//   ENDED       hang-up / partner lost / timeout; the session is removed and both users are free
//
// Node runs every handler to completion before the next event, and none of the functions below
// awaits anything, so each operation is atomic - two users searching "at the same time" are simply
// processed one after the other (no lock needed).
import crypto from "node:crypto";
import { EVENTS, END_REASONS } from "./events.js";

export const DEFAULT_OPTIONS = Object.freeze({
  reconnectGraceMs: 15_000, // a call survives a dropped socket this long before the partner is told
  joinTimeoutMs: 60_000, // matched users must open the call page + allow camera/mic within this time
  queueTtlMs: 60_000, // safety net: a search older than this is dropped
  recentMatchTtlMs: 0, // >0 = avoid re-pairing the same two users for N ms (0 = allow immediately)
  maxSdpBytes: 64 * 1024, // reject absurdly large SDP blobs
  presenceDebounceMs: 250, // coalesce bursts of online/offline changes into one `online-users`
});

const ok = (extra = {}) => ({ ok: true, ...extra });
const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
const isId = (v) => typeof v === "string" && v.length > 0 && v.length <= 128;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function createCallService({
  send,
  broadcast,
  presence = new Map(), // userId -> Set<socketId>; shared with the REST "online users" endpoint
  options = {},
  now = Date.now,
  log = () => {},
}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  const socketOwner = new Map(); // socketId -> userId   (only sockets that are currently connected)
  const queue = new Map(); // userId -> { socketId, since }       insertion order = FIFO
  const sessions = new Map(); // sessionId -> session
  const userSession = new Map(); // userId -> sessionId               one active session per user
  const recent = new Map(); // "a|b" -> expiresAt                     only used when recentMatchTtlMs > 0

  const timer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.(); // never keep the process alive just for a timer
    return t;
  };

  // ── presence ────────────────────────────────────────────────────────────────────────────────
  let presenceTimer = null;
  function schedulePresenceBroadcast() {
    if (presenceTimer) return;
    presenceTimer = timer(() => {
      presenceTimer = null;
      broadcast(EVENTS.ONLINE_USERS, [...presence.keys()]);
    }, opts.presenceDebounceMs);
  }

  function onConnect(userId, socketId) {
    socketOwner.set(socketId, userId);
    let set = presence.get(userId);
    const cameOnline = !set;
    if (!set) presence.set(userId, (set = new Set()));
    set.add(socketId);
    if (cameOnline) schedulePresenceBroadcast();
    log("online", userId);
  }

  function onDisconnect(socketId) {
    const userId = socketOwner.get(socketId);
    if (!userId) return;
    socketOwner.delete(socketId);

    // 1. presence: only offline once the LAST socket of that user is gone (multi-tab safe)
    const set = presence.get(userId);
    set?.delete(socketId);
    if (set && set.size === 0) {
      presence.delete(userId);
      schedulePresenceBroadcast();
    }

    // 2. a search is bound to the socket that started it
    if (queue.get(userId)?.socketId === socketId) queue.delete(userId);

    // 3. a call is bound to one socket too; give it a grace period to come back (refresh / Wi-Fi blip)
    const session = sessions.get(userSession.get(userId));
    const member = session?.members.get(userId);
    if (member && member.socketId === socketId) {
      member.socketId = null;
      member.ready = false;
      startGrace(session, userId);
    }
    log("offline", userId);
  }

  // ── matching ────────────────────────────────────────────────────────────────────────────────
  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  function rememberPair(a, b) {
    if (opts.recentMatchTtlMs > 0) recent.set(pairKey(a, b), now() + opts.recentMatchTtlMs);
  }
  function isRecent(a, b) {
    if (!opts.recentMatchTtlMs) return false;
    const key = pairKey(a, b);
    const expires = recent.get(key);
    if (expires === undefined) return false;
    if (expires <= now()) {
      recent.delete(key);
      return false;
    }
    return true;
  }

  function findMatch(socketId) {
    const userId = socketOwner.get(socketId);
    if (!userId) return fail("NOT_AUTHENTICATED");

    // One active call per user. A call that is really running (negotiation started AND its tab is still
    // connected) blocks a new search. Anything else is abandoned, self-healing instead of blocking:
    //  - a match whose call page was never opened (a lost `match-found` would otherwise block the user
    //    until the join timeout), and
    //  - a call whose tab has disconnected (closed tab / dead network): searching from another tab is a
    //    clear signal that the user moved on, so the partner is told now, not after the grace period.
    const sid = userSession.get(userId);
    if (sid) {
      const session = sessions.get(sid);
      const callIsLive = session && session.state !== "MATCHED" && session.members.get(userId)?.socketId;
      if (callIsLive) return fail("ALREADY_IN_CALL", { sessionId: sid });
      if (session) endSession(session, { reason: END_REASONS.PARTNER_LEFT, by: userId });
    }

    // Searching twice (double click / second tab): keep the queue position, move to the newest socket.
    const existing = queue.get(userId);
    if (existing) {
      if (existing.socketId !== socketId) {
        send(existing.socketId, EVENTS.MATCH_CANCELLED, { reason: "replaced" });
        existing.socketId = socketId;
      }
      send(socketId, EVENTS.WAITING, {});
      return ok({ status: "waiting" });
    }

    // First waiting user (FIFO) who is still connected and not a very recent partner.
    for (const [candidateId, entry] of queue) {
      if (candidateId === userId) continue;
      if (!socketOwner.has(entry.socketId)) {
        queue.delete(candidateId); // stale entry (its socket is gone) - never match with a ghost
        continue;
      }
      if (isRecent(userId, candidateId)) continue;
      queue.delete(candidateId);
      const session = createSession(candidateId, entry.socketId, userId, socketId);
      return ok({ status: "matched", sessionId: session.id });
    }

    queue.set(userId, { socketId, since: now() });
    send(socketId, EVENTS.WAITING, {});
    return ok({ status: "waiting" });
  }

  function cancelMatch(socketId) {
    const userId = socketOwner.get(socketId);
    if (!userId) return fail("NOT_AUTHENTICATED");
    const entry = queue.get(userId);
    if (entry) {
      queue.delete(userId);
      send(entry.socketId, EVENTS.MATCH_CANCELLED, { reason: "cancelled" });
      return ok({ wasWaiting: true });
    }
    const sid = userSession.get(userId);
    if (sid) return fail("ALREADY_MATCHED", { sessionId: sid }); // the match-found event is already on its way
    return ok({ wasWaiting: false });
  }

  function createSession(userX, socketX, userY, socketY) {
    const id = crypto.randomUUID();
    const session = {
      id,
      state: "MATCHED",
      epoch: 0,
      createdAt: now(),
      initiatorId: userX < userY ? userX : userY, // the same, deterministic answer on both sides
      members: new Map([
        [userX, { socketId: socketX, ready: false, graceTimer: null }],
        [userY, { socketId: socketY, ready: false, graceTimer: null }],
      ]),
      connectedBy: new Set(),
      joinTimer: null,
    };
    session.joinTimer = timer(() => {
      const s = sessions.get(id);
      if (s && s.state === "MATCHED") endSession(s, { reason: END_REASONS.PARTNER_NO_SHOW });
    }, opts.joinTimeoutMs);

    sessions.set(id, session);
    userSession.set(userX, id);
    userSession.set(userY, id);
    rememberPair(userX, userY);
    send(socketX, EVENTS.MATCH_FOUND, { sessionId: id, partnerId: userY });
    send(socketY, EVENTS.MATCH_FOUND, { sessionId: id, partnerId: userX });
    log("match", id);
    return session;
  }

  // Only used when recentMatchTtlMs > 0: pairs that were blocked by the cool-down become eligible later.
  function drainQueue() {
    const entries = [...queue.entries()];
    for (let i = 0; i < entries.length; i++) {
      const [a, ea] = entries[i];
      if (!queue.has(a)) continue;
      for (let j = i + 1; j < entries.length; j++) {
        const [b, eb] = entries[j];
        if (!queue.has(b) || isRecent(a, b)) continue;
        if (!socketOwner.has(ea.socketId) || !socketOwner.has(eb.socketId)) continue;
        queue.delete(a);
        queue.delete(b);
        createSession(a, ea.socketId, b, eb.socketId);
        break;
      }
    }
  }

  // ── call sessions ───────────────────────────────────────────────────────────────────────────
  const partnerOf = (session, userId) => {
    for (const id of session.members.keys()) if (id !== userId) return id;
    return null;
  };

  // Look up the caller's session + membership; every handler below starts with this.
  function authorize(socketId, sessionId) {
    const userId = socketOwner.get(socketId);
    if (!userId) return { error: fail("NOT_AUTHENTICATED") };
    if (!isId(sessionId)) return { error: fail("BAD_REQUEST") };
    const session = sessions.get(sessionId);
    if (!session) return { error: fail("SESSION_NOT_FOUND") };
    const member = session.members.get(userId);
    if (!member) return { error: fail("NOT_A_MEMBER") };
    return { userId, session, member };
  }

  // "My camera/mic are ready, I am on the call page." Also the way back after a refresh/reconnect.
  function joinCall(socketId, payload) {
    const a = authorize(socketId, payload?.sessionId);
    if (a.error) return a.error;
    const { userId, session, member } = a;

    const alreadyBound = member.ready && member.socketId === socketId;
    if (!alreadyBound) {
      // A newer tab takes over the call; the older tab is told to let go (it does NOT end the call).
      if (member.socketId && member.socketId !== socketId && socketOwner.has(member.socketId)) {
        send(member.socketId, EVENTS.CALL_DISPLACED, { sessionId: session.id });
      }
      const wasAway = member.graceTimer !== null;
      clearTimeout(member.graceTimer);
      member.graceTimer = null;
      member.socketId = socketId;
      member.ready = true;
      if (wasAway) {
        const partner = session.members.get(partnerOf(session, userId));
        if (partner?.socketId) send(partner.socketId, EVENTS.PARTNER_STATUS, { sessionId: session.id, status: "online" });
      }
      maybeStartNegotiation(session);
    }
    return ok({ partnerId: partnerOf(session, userId), state: session.state });
  }

  // When BOTH sides are ready, tell both to build a fresh peer connection (new epoch). The server
  // picks who sends the offer, so the clients never have to guess (and never both offer / both wait).
  function maybeStartNegotiation(session) {
    const members = [...session.members.entries()];
    if (!members.every(([, m]) => m.ready && m.socketId)) return;
    clearTimeout(session.joinTimer);
    session.joinTimer = null;
    session.epoch += 1;
    session.state = "CONNECTING";
    session.connectedBy.clear();
    for (const [userId, m] of members) {
      send(m.socketId, EVENTS.CALL_READY, {
        sessionId: session.id,
        epoch: session.epoch,
        initiator: userId === session.initiatorId,
        partnerId: partnerOf(session, userId),
      });
    }
    log("negotiate", `${session.id} epoch ${session.epoch}`);
  }

  // Validate + relay offer / answer / ICE. The destination is ALWAYS derived from the session;
  // anything the client says about "to" is ignored, so nobody can address a stranger.
  function relaySignal(socketId, type, data) {
    const a = authorize(socketId, data?.sessionId);
    if (a.error) return a.error;
    const { userId, session, member } = a;
    if (member.socketId !== socketId) return fail("STALE_SOCKET");
    if (session.state === "MATCHED") return fail("NOT_READY");
    if (data.epoch !== session.epoch) return fail("STALE_EPOCH"); // an old negotiation - drop it

    const isInitiator = userId === session.initiatorId;
    let body;
    if (type === EVENTS.CALL_OFFER) {
      if (!isInitiator) return fail("FORBIDDEN"); // only the initiator offers (no glare, no injection)
      if (!validSdp(data.offer, "offer")) return fail("BAD_REQUEST");
      body = { offer: { type: "offer", sdp: data.offer.sdp } };
    } else if (type === EVENTS.CALL_ANSWER) {
      if (isInitiator) return fail("FORBIDDEN");
      if (!validSdp(data.answer, "answer")) return fail("BAD_REQUEST");
      body = { answer: { type: "answer", sdp: data.answer.sdp } };
    } else if (type === EVENTS.ICE_CANDIDATE) {
      const c = data.candidate;
      if (!isObj(c) || typeof c.candidate !== "string" || c.candidate.length > 2048) return fail("BAD_REQUEST");
      body = {
        candidate: {
          candidate: c.candidate,
          sdpMid: typeof c.sdpMid === "string" ? c.sdpMid : null,
          sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null,
          usernameFragment: typeof c.usernameFragment === "string" ? c.usernameFragment : null,
        },
      };
    } else {
      return fail("BAD_REQUEST");
    }

    const target = session.members.get(partnerOf(session, userId))?.socketId;
    if (!target) return fail("PARTNER_OFFLINE");
    send(target, type, { sessionId: session.id, epoch: session.epoch, ...body, from: userId });
    return ok();
  }

  function validSdp(desc, type) {
    return isObj(desc) && desc.type === type && typeof desc.sdp === "string" && desc.sdp.length > 0 && desc.sdp.length <= opts.maxSdpBytes;
  }

  // The peer connection for this epoch is up (reported by each side).
  function markConnected(socketId, payload) {
    const a = authorize(socketId, payload?.sessionId);
    if (a.error) return a.error;
    const { userId, session, member } = a;
    if (member.socketId !== socketId) return fail("STALE_SOCKET");
    if (payload.epoch !== session.epoch) return fail("STALE_EPOCH");
    session.connectedBy.add(userId);
    if (session.connectedBy.size === session.members.size && session.state === "CONNECTING") {
      session.state = "CONNECTED";
      session.connectedAt = now();
    }
    return ok({ state: session.state });
  }

  function endCall(socketId, payload) {
    const userId = socketOwner.get(socketId);
    if (!userId) return fail("NOT_AUTHENTICATED");
    if (!isId(payload?.sessionId)) return fail("BAD_REQUEST");
    const session = sessions.get(payload.sessionId);
    if (!session) return ok({ alreadyEnded: true }); // hanging up twice is harmless
    if (!session.members.has(userId)) return fail("NOT_A_MEMBER"); // you cannot end somebody else's call
    endSession(session, { reason: END_REASONS.PARTNER_LEFT, by: userId });
    return ok();
  }

  function startGrace(session, userId) {
    const partner = session.members.get(partnerOf(session, userId));
    if (partner?.socketId) send(partner.socketId, EVENTS.PARTNER_STATUS, { sessionId: session.id, status: "reconnecting" });
    const member = session.members.get(userId);
    clearTimeout(member.graceTimer);
    member.graceTimer = timer(() => {
      member.graceTimer = null;
      if (sessions.get(session.id) === session && !member.socketId) {
        endSession(session, { reason: END_REASONS.PARTNER_DISCONNECTED, by: userId });
      }
    }, opts.reconnectGraceMs);
  }

  function endSession(session, { reason, by } = {}) {
    if (session.state === "ENDED") return;
    session.state = "ENDED";
    clearTimeout(session.joinTimer);
    sessions.delete(session.id);
    for (const [userId, m] of session.members) {
      clearTimeout(m.graceTimer);
      m.graceTimer = null;
      if (userSession.get(userId) === session.id) userSession.delete(userId);
      if (userId !== by && m.socketId && socketOwner.has(m.socketId)) {
        send(m.socketId, EVENTS.CALL_ENDED, { sessionId: session.id, reason });
      }
    }
    log("ended", `${session.id} (${reason})`);
  }

  // ── housekeeping ────────────────────────────────────────────────────────────────────────────
  function sweep() {
    const t = now();
    for (const [userId, entry] of queue) {
      if (t - entry.since >= opts.queueTtlMs) {
        queue.delete(userId);
        send(entry.socketId, EVENTS.MATCH_CANCELLED, { reason: "timeout" });
      }
    }
    for (const [key, expires] of recent) if (expires <= t) recent.delete(key);
    if (opts.recentMatchTtlMs > 0) drainQueue();
  }
  const sweeper = setInterval(sweep, opts.recentMatchTtlMs > 0 ? 2_000 : 10_000);
  sweeper.unref?.();

  function shutdown() {
    clearInterval(sweeper);
    clearTimeout(presenceTimer);
    for (const s of sessions.values()) {
      clearTimeout(s.joinTimer);
      for (const m of s.members.values()) clearTimeout(m.graceTimer);
    }
  }

  return {
    presence,
    onConnect,
    onDisconnect,
    findMatch,
    cancelMatch,
    joinCall,
    relaySignal,
    markConnected,
    endCall,
    sweep,
    shutdown,
    getOnlineUserIds: () => [...presence.keys()],
    getSession: (id) => sessions.get(id),
    getSessionForUser: (userId) => sessions.get(userSession.get(userId)),
    stats: () => ({ online: presence.size, sockets: socketOwner.size, waiting: queue.size, sessions: sessions.size }),
  };
}
