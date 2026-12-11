// Unit tests for the matching / call-session state machine (no sockets, fake clock).
//   run:  npm test
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createCallService } from "../src/realtime/callService.js";
import { EVENTS, END_REASONS } from "../src/realtime/events.js";

function setup(options = {}) {
  const sent = [];
  const broadcasts = [];
  const svc = createCallService({
    send: (socketId, event, payload) => sent.push({ socketId, event, payload }),
    broadcast: (event, payload) => broadcasts.push({ event, payload }),
    options,
  });
  const eventsTo = (socketId, event) =>
    sent
      .filter((e) => e.socketId === socketId && (!event || e.event === event))
      .map((e) => e.payload);
  const connect = (userId, socketId) => svc.onConnect(userId, socketId);
  return { svc, sent, broadcasts, eventsTo, connect };
}

// u1 < u2 (string compare), so u1 is always the initiator in these tests.
function matchedPair(t, a = ["u1", "s1"], b = ["u2", "s2"]) {
  t.connect(...a);
  t.connect(...b);
  t.svc.findMatch(a[1]);
  const res = t.svc.findMatch(b[1]);
  assert.equal(res.status, "matched");
  return res.sessionId;
}
function startedCall(t) {
  const sessionId = matchedPair(t);
  t.svc.joinCall("s1", { sessionId });
  t.svc.joinCall("s2", { sessionId });
  return sessionId;
}
const offer = (sessionId, epoch, sdp = "v=0\r\n") => ({
  sessionId,
  epoch,
  offer: { type: "offer", sdp },
});

beforeEach(() =>
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] }),
);
afterEach(() => mock.timers.reset());

describe("presence", () => {
  it("a user with two tabs stays online until the LAST socket disconnects", () => {
    const t = setup();
    t.connect("u1", "s1");
    t.connect("u1", "s2");
    t.svc.onDisconnect("s1");
    assert.deepEqual(t.svc.getOnlineUserIds(), ["u1"]);
    t.svc.onDisconnect("s2");
    assert.deepEqual(t.svc.getOnlineUserIds(), []);
  });
  it("coalesces a burst of changes into ONE online-users broadcast", () => {
    const t = setup();
    ["u1", "u2", "u3"].forEach((u, i) => t.connect(u, `s${i}`));
    assert.equal(t.broadcasts.length, 0);
    mock.timers.tick(300);
    assert.equal(t.broadcasts.length, 1);
    assert.deepEqual(t.broadcasts[0].payload.sort(), ["u1", "u2", "u3"]);
  });
});

describe("random matching", () => {
  it("never matches a user with themselves (second tab re-binds the search)", () => {
    const t = setup();
    t.connect("u1", "s1");
    t.connect("u1", "s2");
    t.svc.findMatch("s1");
    const res = t.svc.findMatch("s2");
    assert.equal(res.status, "waiting");
    assert.equal(t.svc.stats().waiting, 1);
    assert.equal(
      t.sent.filter((e) => e.event === EVENTS.MATCH_FOUND).length,
      0,
    );
    assert.deepEqual(t.eventsTo("s1", EVENTS.MATCH_CANCELLED), [
      { reason: "replaced" },
    ]);
  });
  it("gives BOTH users the same sessionId and the right partner", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    assert.deepEqual(t.eventsTo("s1", EVENTS.MATCH_FOUND), [
      { sessionId, partnerId: "u2" },
    ]);
    assert.deepEqual(t.eventsTo("s2", EVENTS.MATCH_FOUND), [
      { sessionId, partnerId: "u1" },
    ]);
  });
  it("is first-come-first-served", () => {
    const t = setup();
    ["u1", "u2", "u3"].forEach((u, i) => t.connect(u, `s${i + 1}`));
    t.svc.findMatch("s1");
    t.svc.findMatch("s2");
    // s1 and s2 matched each other already; u3 must wait, not join them
    assert.equal(t.svc.findMatch("s3").status, "waiting");
  });
  it("a waiting user who disconnects is removed (no ghost match)", () => {
    const t = setup();
    t.connect("u1", "s1");
    t.connect("u2", "s2");
    t.svc.findMatch("s1");
    t.svc.onDisconnect("s1");
    assert.equal(t.svc.findMatch("s2").status, "waiting");
    assert.equal(
      t.sent.filter((e) => e.event === EVENTS.MATCH_FOUND).length,
      0,
    );
  });
  it("cancel-match really leaves the queue", () => {
    const t = setup();
    t.connect("u1", "s1");
    t.connect("u2", "s2");
    t.svc.findMatch("s1");
    assert.deepEqual(t.svc.cancelMatch("s1"), { ok: true, wasWaiting: true });
    assert.equal(t.svc.findMatch("s2").status, "waiting"); // u1 gave up, so u2 waits
  });
  it("searching twice from the same socket keeps one queue entry", () => {
    const t = setup();
    t.connect("u1", "s1");
    t.svc.findMatch("s1");
    t.svc.findMatch("s1");
    assert.equal(t.svc.stats().waiting, 1);
  });
  it("a user in a started call cannot start another search", () => {
    const t = setup();
    const sessionId = startedCall(t);
    const res = t.svc.findMatch("s1");
    assert.deepEqual(res, { ok: false, error: "ALREADY_IN_CALL", sessionId });
  });
  it("a match whose call page was never opened is abandoned on the next search (partner is told)", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    const res = t.svc.findMatch("s1");
    assert.equal(res.status, "waiting");
    assert.deepEqual(t.eventsTo("s2", EVENTS.CALL_ENDED), [
      { sessionId, reason: END_REASONS.PARTNER_LEFT },
    ]);
    assert.equal(t.svc.getSessionForUser("u2"), undefined);
  });
  it("a user whose call tab disconnected can search again from another tab (old call is abandoned, partner told)", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.onDisconnect("s1"); // call tab closed
    t.connect("u1", "s1-dashboard");
    assert.equal(t.svc.findMatch("s1-dashboard").status, "waiting");
    assert.deepEqual(t.eventsTo("s2", EVENTS.CALL_ENDED), [
      { sessionId, reason: END_REASONS.PARTNER_LEFT },
    ]);
    mock.timers.tick(30_000); // the old grace timer must not fire a second notification
    assert.equal(t.eventsTo("s2", EVENTS.CALL_ENDED).length, 1);
  });
  it("cancel after being matched reports ALREADY_MATCHED", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    assert.deepEqual(t.svc.cancelMatch("s1"), {
      ok: false,
      error: "ALREADY_MATCHED",
      sessionId,
    });
  });
  it("by default the same two users can be matched again right after a call (old bug: never)", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.endCall("s1", { sessionId });
    t.svc.findMatch("s1");
    assert.equal(t.svc.findMatch("s2").status, "matched");
  });
  it("optional cool-down: blocks an immediate rematch, then pairs them automatically when it expires", () => {
    const t = setup({ recentMatchTtlMs: 10_000 });
    const sessionId = startedCall(t);
    t.svc.endCall("s1", { sessionId });
    t.svc.findMatch("s1");
    assert.equal(t.svc.findMatch("s2").status, "waiting");
    mock.timers.tick(8_000);
    assert.equal(t.svc.stats().sessions, 0);
    mock.timers.tick(6_000); // cool-down over; the 2 s sweeper pairs the waiting users
    assert.equal(t.svc.stats().sessions, 1);
  });
  it("drops a search that outlives the queue TTL (safety net)", () => {
    const t = setup();
    t.connect("u1", "s1");
    t.svc.findMatch("s1");
    mock.timers.tick(70_000);
    assert.equal(t.svc.stats().waiting, 0);
    assert.deepEqual(t.eventsTo("s1", EVENTS.MATCH_CANCELLED), [
      { reason: "timeout" },
    ]);
  });
});

describe("call session lifecycle", () => {
  it("starts negotiation only when BOTH are ready; exactly one initiator; epoch 1", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    t.svc.joinCall("s1", { sessionId });
    assert.equal(t.sent.filter((e) => e.event === EVENTS.CALL_READY).length, 0);
    t.svc.joinCall("s2", { sessionId });
    assert.deepEqual(t.eventsTo("s1", EVENTS.CALL_READY), [
      { sessionId, epoch: 1, initiator: true, partnerId: "u2" },
    ]);
    assert.deepEqual(t.eventsTo("s2", EVENTS.CALL_READY), [
      { sessionId, epoch: 1, initiator: false, partnerId: "u1" },
    ]);
    assert.equal(t.svc.getSession(sessionId).state, "CONNECTING");
  });
  it("join: unknown session / stranger are rejected", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    t.connect("u9", "s9");
    assert.equal(
      t.svc.joinCall("s1", { sessionId: "nope" }).error,
      "SESSION_NOT_FOUND",
    );
    assert.equal(t.svc.joinCall("s9", { sessionId }).error, "NOT_A_MEMBER");
    assert.equal(t.svc.joinCall("s1", {}).error, "BAD_REQUEST");
  });
  it("joining twice from the same socket does not restart the negotiation", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.joinCall("s1", { sessionId });
    assert.equal(t.svc.getSession(sessionId).epoch, 1);
  });
  it("re-joining from a new socket bumps the epoch and displaces the old tab", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.connect("u1", "s1b");
    t.svc.joinCall("s1b", { sessionId });
    assert.equal(t.svc.getSession(sessionId).epoch, 2);
    assert.deepEqual(t.eventsTo("s1", EVENTS.CALL_DISPLACED), [{ sessionId }]);
    assert.deepEqual(
      t.eventsTo("s2", EVENTS.CALL_READY).map((e) => e.epoch),
      [1, 2],
    );
    // the displaced tab can no longer signal
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.CALL_OFFER, offer(sessionId, 2)).error,
      "STALE_SOCKET",
    );
  });
  it("ends a session when the matched partner never opens the call page", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    t.svc.joinCall("s1", { sessionId });
    mock.timers.tick(61_000);
    assert.deepEqual(t.eventsTo("s1", EVENTS.CALL_ENDED), [
      { sessionId, reason: END_REASONS.PARTNER_NO_SHOW },
    ]);
    assert.equal(t.svc.getSessionForUser("u1"), undefined);
    assert.equal(t.svc.findMatch("s1").status, "waiting"); // free again
  });
  it("hang-up notifies the partner and frees both; hanging up twice is harmless", () => {
    const t = setup();
    const sessionId = startedCall(t);
    assert.deepEqual(t.svc.endCall("s2", { sessionId }), { ok: true });
    assert.deepEqual(t.eventsTo("s1", EVENTS.CALL_ENDED), [
      { sessionId, reason: END_REASONS.PARTNER_LEFT },
    ]);
    assert.equal(t.eventsTo("s2", EVENTS.CALL_ENDED).length, 0); // the one who hung up is not notified
    assert.equal(t.svc.endCall("s2", { sessionId }).alreadyEnded, true);
    assert.equal(t.svc.stats().sessions, 0);
  });
  it("a stranger cannot end somebody else's call", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.connect("u9", "s9");
    assert.equal(t.svc.endCall("s9", { sessionId }).error, "NOT_A_MEMBER");
    assert.equal(t.svc.stats().sessions, 1);
    assert.equal(t.eventsTo("s1", EVENTS.CALL_ENDED).length, 0);
  });
  it("tracks CONNECTING -> CONNECTED once both report, ignoring stale epochs", () => {
    const t = setup();
    const sessionId = startedCall(t);
    assert.equal(
      t.svc.markConnected("s1", { sessionId, epoch: 0 }).error,
      "STALE_EPOCH",
    );
    t.svc.markConnected("s1", { sessionId, epoch: 1 });
    assert.equal(t.svc.getSession(sessionId).state, "CONNECTING");
    t.svc.markConnected("s2", { sessionId, epoch: 1 });
    assert.equal(t.svc.getSession(sessionId).state, "CONNECTED");
  });
});

describe("signaling authorization", () => {
  it("relays an offer from the initiator to the partner only, with a sanitized payload; client `to` is ignored", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.connect("u9", "s9");
    const res = t.svc.relaySignal("s1", EVENTS.CALL_OFFER, {
      ...offer(sessionId, 1, "v=0\r\nreal"),
      to: "u9",
      evil: "x",
    });
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(t.eventsTo("s2", EVENTS.CALL_OFFER), [
      {
        sessionId,
        epoch: 1,
        offer: { type: "offer", sdp: "v=0\r\nreal" },
        from: "u1",
      },
    ]);
    assert.equal(t.eventsTo("s9").length, 0); // the stranger got nothing
  });
  it("only the initiator may offer and only the other side may answer", () => {
    const t = setup();
    const sessionId = startedCall(t);
    assert.equal(
      t.svc.relaySignal("s2", EVENTS.CALL_OFFER, offer(sessionId, 1)).error,
      "FORBIDDEN",
    );
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.CALL_ANSWER, {
        sessionId,
        epoch: 1,
        answer: { type: "answer", sdp: "v=0" },
      }).error,
      "FORBIDDEN",
    );
    assert.equal(
      t.svc.relaySignal("s2", EVENTS.CALL_ANSWER, {
        sessionId,
        epoch: 1,
        answer: { type: "answer", sdp: "v=0" },
      }).ok,
      true,
    );
  });
  it("drops stale epochs, stranger senders and signaling before the call is ready", () => {
    const t = setup();
    const sessionId = matchedPair(t);
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.CALL_OFFER, offer(sessionId, 0)).error,
      "NOT_READY",
    );
    t.svc.joinCall("s1", { sessionId });
    t.svc.joinCall("s2", { sessionId });
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.CALL_OFFER, offer(sessionId, 99)).error,
      "STALE_EPOCH",
    );
    t.connect("u9", "s9");
    assert.equal(
      t.svc.relaySignal("s9", EVENTS.CALL_OFFER, offer(sessionId, 1)).error,
      "NOT_A_MEMBER",
    );
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.CALL_OFFER, offer("other-session", 1))
        .error,
      "SESSION_NOT_FOUND",
    );
    assert.equal(t.sent.filter((e) => e.event === EVENTS.CALL_OFFER).length, 0);
  });
  it("rejects malformed or oversized payloads", () => {
    const t = setup();
    const sessionId = startedCall(t);
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.CALL_OFFER, {
        sessionId,
        epoch: 1,
        offer: { type: "answer", sdp: "v=0" },
      }).error,
      "BAD_REQUEST",
    );
    assert.equal(
      t.svc.relaySignal(
        "s1",
        EVENTS.CALL_OFFER,
        offer(sessionId, 1, "x".repeat(70_000)),
      ).error,
      "BAD_REQUEST",
    );
    assert.equal(
      t.svc.relaySignal("s1", EVENTS.ICE_CANDIDATE, {
        sessionId,
        epoch: 1,
        candidate: "nope",
      }).error,
      "BAD_REQUEST",
    );
    assert.equal(
      t.svc.relaySignal("s1", "something-else", { sessionId, epoch: 1 }).error,
      "BAD_REQUEST",
    );
  });
  it("ICE candidates carry sessionId + epoch and only whitelisted fields", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.relaySignal("s2", EVENTS.ICE_CANDIDATE, {
      sessionId,
      epoch: 1,
      candidate: {
        candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
        junk: 1,
      },
    });
    assert.deepEqual(t.eventsTo("s1", EVENTS.ICE_CANDIDATE), [
      {
        sessionId,
        epoch: 1,
        candidate: {
          candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: null,
        },
        from: "u2",
      },
    ]);
  });
});

describe("disconnects, refresh and network drops", () => {
  it("tells the partner immediately, then ends the call after the grace period", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.onDisconnect("s2");
    assert.deepEqual(t.eventsTo("s1", EVENTS.PARTNER_STATUS), [
      { sessionId, status: "reconnecting" },
    ]);
    mock.timers.tick(14_000);
    assert.equal(t.eventsTo("s1", EVENTS.CALL_ENDED).length, 0);
    mock.timers.tick(2_000);
    assert.deepEqual(t.eventsTo("s1", EVENTS.CALL_ENDED), [
      { sessionId, reason: END_REASONS.PARTNER_DISCONNECTED },
    ]);
    assert.equal(t.svc.getSessionForUser("u1"), undefined);
    assert.equal(t.svc.findMatch("s1").status, "waiting"); // the survivor can search again
  });
  it("a reconnect inside the grace period keeps the call and renegotiates (epoch 2)", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.onDisconnect("s2");
    mock.timers.tick(5_000);
    t.connect("u2", "s2b");
    t.svc.joinCall("s2b", { sessionId });
    assert.deepEqual(
      t.eventsTo("s1", EVENTS.PARTNER_STATUS).map((e) => e.status),
      ["reconnecting", "online"],
    );
    assert.deepEqual(
      t.eventsTo("s1", EVENTS.CALL_READY).map((e) => e.epoch),
      [1, 2],
    );
    mock.timers.tick(30_000);
    assert.equal(t.eventsTo("s1", EVENTS.CALL_ENDED).length, 0); // grace timer was cancelled
    assert.equal(t.svc.getSession(sessionId).state, "CONNECTING");
  });
  it("closing a tab that is NOT the call tab does not disturb the call", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.connect("u1", "s1-dashboard");
    t.svc.onDisconnect("s1-dashboard");
    assert.equal(t.eventsTo("s2", EVENTS.PARTNER_STATUS).length, 0);
    assert.equal(t.svc.getSession(sessionId).state, "CONNECTING");
  });
  it("if the partner hangs up while a user is reconnecting, the late re-join is told the session is gone", () => {
    const t = setup();
    const sessionId = startedCall(t);
    t.svc.onDisconnect("s2");
    t.svc.endCall("s1", { sessionId });
    t.connect("u2", "s2b");
    assert.equal(
      t.svc.joinCall("s2b", { sessionId }).error,
      "SESSION_NOT_FOUND",
    );
  });
  it("shutdown clears every pending timer (no events fire afterwards)", () => {
    const t = setup();
    matchedPair(t); // would normally end with partner-no-show after 60 s
    t.svc.shutdown();
    mock.timers.tick(120_000);
    assert.equal(t.sent.filter((e) => e.event === EVENTS.CALL_ENDED).length, 0);
  });
});
