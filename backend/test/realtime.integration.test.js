// Integration tests: the REAL Socket.IO server + real socket.io-client connections, in one process.
// No database is needed - tokens are minted locally with the test secret.
//   run:  npm test
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { io as createClient } from "socket.io-client";

// settings are read when initSocket() runs, so set them first (short timers keep the tests fast)
process.env.NODE_ENV = "test"; // silences the server's realtime log lines
const SECRET = "integration-test-secret";
process.env.JWT_SECRET = SECRET;
process.env.CALL_RECONNECT_GRACE_MS = "400";
process.env.CALL_JOIN_TIMEOUT_MS = "900";
process.env.SOCKET_PING_INTERVAL_MS = "2000";
process.env.SOCKET_PING_TIMEOUT_MS = "1500";
const { default: initSocket, onlineUsers, numberFromEnv } = await import("../src/socket.js");
const { EVENTS, END_REASONS } = await import("../src/realtime/events.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 24-hex ids like real Mongo ids. Every test gets BRAND-NEW users, so one test can never see another
// test's leftovers (a session lingers for the reconnect grace period after its sockets close).
// Ids ascend, so the first user of a test is always the one who sends the offer.
const uid = (n) => n.toString(16).padStart(24, "0");
let counter = 0x100;
const fresh = (n) => Array.from({ length: n }, () => uid(counter++));
const mint = (userId, options = { expiresIn: "15m" }) => jwt.sign({ userId, role: "user" }, SECRET, options);

let server, realtime, url;
const clients = [];

before(async () => {
  server = http.createServer();
  realtime = initSocket(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  clients.forEach((c) => c.socket.close());
  await realtime.close();
});
afterEach(async () => {
  clients.splice(0).forEach((c) => c.socket.close());
  await sleep(60); // let the server process the disconnects
});

// A client that records every event, so tests can assert on what did (and did NOT) arrive.
function connect(userId, { token = mint(userId), expectError = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createClient(url, { transports: ["websocket"], auth: { token }, forceNew: true, reconnection: false });
    const events = [];
    socket.onAny((event, ...args) => events.push({ event, payload: args[0] }));
    const client = {
      socket,
      events,
      userId,
      mark: () => events.length,
      count: (event, from = 0) => events.slice(from).filter((e) => e.event === event).length,
      async waitFor(event, { from = 0, timeout = 2000, match } = {}) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          const hit = events.slice(from).find((e) => e.event === event && (!match || match(e.payload)));
          if (hit) return hit.payload ?? {};
          await sleep(15);
        }
        return undefined;
      },
      ack: (event, payload) => new Promise((res) => socket.timeout(2000).emit(event, payload, (err, reply) => res(err ? { timedOut: true } : reply))),
    };
    clients.push(client);
    socket.once("connect", () => resolve(client));
    socket.once("connect_error", (error) => (expectError ? resolve({ ...client, error }) : reject(error)));
  });
}

// two users matched and both "ready": returns the live session
async function startCall() {
  const [id1, id2] = fresh(2);
  const a = await connect(id1);
  const b = await connect(id2);
  await a.ack(EVENTS.FIND_MATCH);
  await b.ack(EVENTS.FIND_MATCH);
  const { sessionId } = await a.waitFor(EVENTS.MATCH_FOUND);
  await b.waitFor(EVENTS.MATCH_FOUND);
  await a.ack(EVENTS.CALL_JOIN, { sessionId });
  await b.ack(EVENTS.CALL_JOIN, { sessionId });
  const readyA = await a.waitFor(EVENTS.CALL_READY);
  const readyB = await b.waitFor(EVENTS.CALL_READY);
  return { a, b, id1, id2, sessionId, epoch: readyA.epoch, readyA, readyB };
}
const sdp = (type) => ({ type, sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" });

describe("environment settings", () => {
  it("a blank or invalid number falls back to the default instead of becoming 0", () => {
    process.env.TEST_NUMBER = "";
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 15000);
    process.env.TEST_NUMBER = "   ";
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 15000);
    process.env.TEST_NUMBER = "abc";
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 15000);
    process.env.TEST_NUMBER = "-5";
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 15000);
    process.env.TEST_NUMBER = "2500";
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 2500);
    process.env.TEST_NUMBER = "0"; // an explicit 0 is a deliberate choice
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 0);
    delete process.env.TEST_NUMBER;
    assert.equal(numberFromEnv("TEST_NUMBER", 15000), 15000);
  });
});

describe("handshake authentication", () => {
  it("rejects a missing token", async () => {
    const [u] = fresh(1);
    const c = await connect(u, { token: "", expectError: true });
    assert.equal(c.error.message, "Authentication error");
    assert.equal(c.error.data.code, "NO_TOKEN");
  });
  it("rejects a garbage token and a token signed with another secret", async () => {
    const [u] = fresh(1);
    assert.equal((await connect(u, { token: "garbage", expectError: true })).error.data.code, "INVALID_TOKEN");
    const forged = jwt.sign({ userId: u }, "some-other-secret");
    assert.equal((await connect(u, { token: forged, expectError: true })).error.data.code, "INVALID_TOKEN");
  });
  it("rejects an unsigned (alg: none) token", async () => {
    const [u] = fresh(1);
    const none = jwt.sign({ userId: u }, "", { algorithm: "none" });
    assert.equal((await connect(u, { token: none, expectError: true })).error.data.code, "INVALID_TOKEN");
  });
  it("tells the client the token EXPIRED (so it can refresh and retry)", async () => {
    const [u] = fresh(1);
    const expired = jwt.sign({ userId: u }, SECRET, { expiresIn: -10 });
    const c = await connect(u, { token: expired, expectError: true });
    assert.equal(c.error.data.code, "TOKEN_EXPIRED");
  });
  it("accepts a valid token and marks the user online", async () => {
    const [u] = fresh(1);
    await connect(u);
    assert.equal(onlineUsers.has(u), true);
  });
});

describe("presence with several tabs", () => {
  it("stays online until the last tab closes (old bug: first close = offline)", async () => {
    const [u] = fresh(1);
    const t1 = await connect(u);
    const t2 = await connect(u);
    assert.equal(onlineUsers.get(u).size, 2);
    t1.socket.close();
    await sleep(80);
    assert.equal(onlineUsers.has(u), true);
    t2.socket.close();
    await sleep(80);
    assert.equal(onlineUsers.has(u), false);
  });
  it("broadcasts online-users with the ids of everybody online", async () => {
    const [watcherId, otherId] = fresh(2);
    const watcher = await connect(watcherId);
    await connect(otherId);
    const list = await watcher.waitFor(EVENTS.ONLINE_USERS, { match: (ids) => ids.includes(otherId) });
    assert.ok(Array.isArray(list));
    assert.ok(list.includes(otherId) && list.includes(watcherId));
  });
});

describe("full call flow", () => {
  it("match -> join -> call-ready -> offer/answer/ICE -> connected -> hang up -> rematch", async () => {
    const { a, b, id1, id2, sessionId, epoch, readyA, readyB } = await startCall();
    assert.equal(epoch, 1);
    assert.deepEqual([readyA.initiator, readyB.initiator], [true, false]); // exactly one offerer, decided by the server
    assert.equal(readyA.partnerId, id2);

    // offer A -> B
    assert.deepEqual(await a.ack(EVENTS.CALL_OFFER, { sessionId, epoch, offer: sdp("offer") }), { ok: true });
    const gotOffer = await b.waitFor(EVENTS.CALL_OFFER);
    assert.deepEqual([gotOffer.sessionId, gotOffer.epoch, gotOffer.from, gotOffer.offer.type], [sessionId, epoch, id1, "offer"]);
    // answer B -> A
    assert.deepEqual(await b.ack(EVENTS.CALL_ANSWER, { sessionId, epoch, answer: sdp("answer") }), { ok: true });
    assert.equal((await a.waitFor(EVENTS.CALL_ANSWER)).from, id2);
    // ICE both ways, always tagged with sessionId + epoch (old bug: sessionId was dropped)
    const cand = { candidate: "candidate:1 1 udp 2122260223 192.0.2.2 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
    await a.ack(EVENTS.ICE_CANDIDATE, { sessionId, epoch, candidate: cand });
    await b.ack(EVENTS.ICE_CANDIDATE, { sessionId, epoch, candidate: cand });
    const iceAtB = await b.waitFor(EVENTS.ICE_CANDIDATE);
    assert.deepEqual([iceAtB.sessionId, iceAtB.epoch, iceAtB.from], [sessionId, epoch, id1]);
    assert.equal((await a.waitFor(EVENTS.ICE_CANDIDATE)).from, id2);

    assert.equal((await a.ack(EVENTS.CALL_CONNECTED, { sessionId, epoch })).ok, true);
    assert.equal((await b.ack(EVENTS.CALL_CONNECTED, { sessionId, epoch })).state, "CONNECTED");

    // A hangs up: B is told; A is not
    assert.deepEqual(await a.ack(EVENTS.CALL_END, { sessionId }), { ok: true });
    assert.deepEqual(await b.waitFor(EVENTS.CALL_ENDED), { sessionId, reason: END_REASONS.PARTNER_LEFT });
    assert.equal(a.count(EVENTS.CALL_ENDED), 0);

    // both can immediately find another partner - here, each other again (old bug: never matched again)
    const markA = a.mark();
    const markB = b.mark();
    assert.equal((await a.ack(EVENTS.FIND_MATCH)).status, "waiting");
    assert.equal((await b.ack(EVENTS.FIND_MATCH)).status, "matched");
    const again = await a.waitFor(EVENTS.MATCH_FOUND, { from: markA });
    assert.equal((await b.waitFor(EVENTS.MATCH_FOUND, { from: markB })).sessionId, again.sessionId);
    assert.notEqual(again.sessionId, sessionId); // a brand-new session id
  });

  it("accepts the ack-only form emit(event, callback) too", async () => {
    const [u] = fresh(1);
    const a = await connect(u);
    const reply = await new Promise((resolve) => a.socket.emit(EVENTS.FIND_MATCH, resolve));
    assert.deepEqual(reply, { ok: true, status: "waiting" });
  });
});

describe("authorization (the old server let anyone do all of this)", () => {
  it("a stranger cannot hang up somebody else's call, even knowing the user ids", async () => {
    const { a, b, id1, sessionId } = await startCall();
    const [strangerId] = fresh(1);
    const stranger = await connect(strangerId);
    const mark = a.mark();
    assert.equal((await stranger.ack(EVENTS.CALL_END, { sessionId })).error, "NOT_A_MEMBER");
    assert.equal((await stranger.ack(EVENTS.CALL_END, { sessionId: "made-up", to: id1 })).alreadyEnded, true); // unknown session: no effect on anyone
    await sleep(150);
    assert.equal(a.count(EVENTS.CALL_ENDED, mark), 0);
    assert.equal(b.count(EVENTS.CALL_ENDED), 0);
  });

  it("a stranger cannot inject signaling into a call, and a member cannot redirect it with `to`", async () => {
    const { a, b, sessionId, epoch } = await startCall();
    const [strangerId] = fresh(1);
    const stranger = await connect(strangerId);
    const reply = await stranger.ack(EVENTS.CALL_OFFER, { sessionId, epoch, offer: sdp("offer") });
    assert.equal(reply.error, "NOT_A_MEMBER");
    assert.ok(await stranger.waitFor(EVENTS.CALL_ERROR, { timeout: 500 })); // told to leave

    // the initiator addresses the stranger with `to` - the server ignores it and relays to the real partner only
    await a.ack(EVENTS.CALL_OFFER, { sessionId, epoch, offer: sdp("offer"), to: strangerId });
    assert.ok(await b.waitFor(EVENTS.CALL_OFFER));
    await sleep(100);
    assert.equal(stranger.count(EVENTS.CALL_OFFER), 0);
  });

  it("drops stale epochs and wrong-role messages", async () => {
    const { a, b, sessionId, epoch } = await startCall();
    assert.equal((await a.ack(EVENTS.CALL_OFFER, { sessionId, epoch: epoch - 1, offer: sdp("offer") })).error, "STALE_EPOCH");
    assert.equal((await b.ack(EVENTS.CALL_OFFER, { sessionId, epoch, offer: sdp("offer") })).error, "FORBIDDEN"); // only the initiator offers
    assert.equal((await a.ack(EVENTS.CALL_ANSWER, { sessionId, epoch, answer: sdp("answer") })).error, "FORBIDDEN");
    await sleep(100);
    assert.equal(b.count(EVENTS.CALL_OFFER), 0);
    assert.equal(a.count(EVENTS.CALL_ANSWER), 0);
  });

  it("rejects an oversized SDP", async () => {
    const { a, sessionId, epoch } = await startCall();
    const huge = { type: "offer", sdp: "x".repeat(70_000) };
    assert.equal((await a.ack(EVENTS.CALL_OFFER, { sessionId, epoch, offer: huge })).error, "BAD_REQUEST");
  });
});

describe("one active call per user", () => {
  it("a user in a call cannot be matched into a second one (old bug: two sessions)", async () => {
    const { a } = await startCall();
    const [cId] = fresh(1);
    const c = await connect(cId);
    await c.ack(EVENTS.FIND_MATCH);
    const mark = a.mark();
    const reply = await a.ack(EVENTS.FIND_MATCH);
    assert.equal(reply.error, "ALREADY_IN_CALL");
    await sleep(100);
    assert.equal(a.count(EVENTS.MATCH_FOUND, mark), 0);
    assert.equal(c.count(EVENTS.MATCH_FOUND), 0);
  });
  it("two tabs of the same user never match each other", async () => {
    const [u] = fresh(1);
    const t1 = await connect(u);
    const t2 = await connect(u);
    await t1.ack(EVENTS.FIND_MATCH);
    assert.equal((await t2.ack(EVENTS.FIND_MATCH)).status, "waiting");
    await sleep(100);
    assert.equal(t1.count(EVENTS.MATCH_FOUND) + t2.count(EVENTS.MATCH_FOUND), 0);
    assert.deepEqual(await t1.waitFor(EVENTS.MATCH_CANCELLED), { reason: "replaced" }); // the first tab learns it was replaced
  });
});

describe("cancelling a search", () => {
  it("leaves the queue on the SERVER (old bug: cancel was only a UI change)", async () => {
    const [ia, ib] = fresh(2);
    const a = await connect(ia);
    const b = await connect(ib);
    await a.ack(EVENTS.FIND_MATCH);
    assert.deepEqual(await a.ack(EVENTS.CANCEL_MATCH), { ok: true, wasWaiting: true });
    assert.deepEqual(await a.waitFor(EVENTS.MATCH_CANCELLED), { reason: "cancelled" });
    assert.equal((await b.ack(EVENTS.FIND_MATCH)).status, "waiting");
    await sleep(100);
    assert.equal(a.count(EVENTS.MATCH_FOUND), 0);
  });
});

describe("disconnects, refreshes and network drops", () => {
  it("tells the partner right away, then ends the call after the grace period (old bug: never told)", async () => {
    const { a, b, sessionId } = await startCall();
    b.socket.close();
    assert.deepEqual(await a.waitFor(EVENTS.PARTNER_STATUS), { sessionId, status: "reconnecting" });
    const ended = await a.waitFor(EVENTS.CALL_ENDED, { timeout: 1500 });
    assert.deepEqual(ended, { sessionId, reason: END_REASONS.PARTNER_DISCONNECTED });
    assert.equal((await a.ack(EVENTS.FIND_MATCH)).ok, true); // the survivor is free again
  });

  it("a reconnect inside the grace period keeps the call and renegotiates with epoch 2", async () => {
    const { a, b, id2, sessionId, epoch } = await startCall();
    b.socket.close();
    await a.waitFor(EVENTS.PARTNER_STATUS, { match: (p) => p.status === "reconnecting" });
    const b2 = await connect(id2); // "page refreshed": new socket, same user
    assert.equal((await b2.ack(EVENTS.CALL_JOIN, { sessionId })).ok, true);
    assert.deepEqual(await a.waitFor(EVENTS.PARTNER_STATUS, { match: (p) => p.status === "online" }), { sessionId, status: "online" });
    const readyA = await a.waitFor(EVENTS.CALL_READY, { match: (p) => p.epoch === epoch + 1 });
    const readyB = await b2.waitFor(EVENTS.CALL_READY);
    assert.deepEqual([readyA.epoch, readyB.epoch], [epoch + 1, epoch + 1]);
    await sleep(700); // longer than the grace period: the call must still exist
    assert.equal(a.count(EVENTS.CALL_ENDED), 0);
  });

  it("re-joining after the partner already hung up tells the client the session is gone", async () => {
    const { a, b, id2, sessionId } = await startCall();
    b.socket.close();
    await a.waitFor(EVENTS.PARTNER_STATUS);
    await a.ack(EVENTS.CALL_END, { sessionId });
    const b2 = await connect(id2);
    assert.equal((await b2.ack(EVENTS.CALL_JOIN, { sessionId })).error, "SESSION_NOT_FOUND");
  });

  it("ends a match whose partner never opens the call page (partner-no-show)", async () => {
    const [ia, ib] = fresh(2);
    const a = await connect(ia);
    const b = await connect(ib);
    await a.ack(EVENTS.FIND_MATCH);
    await b.ack(EVENTS.FIND_MATCH);
    const { sessionId } = await a.waitFor(EVENTS.MATCH_FOUND);
    await a.ack(EVENTS.CALL_JOIN, { sessionId }); // b never joins
    assert.deepEqual(await a.waitFor(EVENTS.CALL_ENDED, { timeout: 2000 }), { sessionId, reason: END_REASONS.PARTNER_NO_SHOW });
  });

  it("a second tab taking over the call displaces the first (which can no longer signal)", async () => {
    const { a, b, id2, sessionId, epoch } = await startCall();
    const b2 = await connect(id2);
    await b2.ack(EVENTS.CALL_JOIN, { sessionId });
    assert.deepEqual(await b.waitFor(EVENTS.CALL_DISPLACED), { sessionId });
    assert.equal((await b.ack(EVENTS.CALL_ANSWER, { sessionId, epoch: epoch + 1, answer: sdp("answer") })).error, "STALE_SOCKET");
    assert.ok(await a.waitFor(EVENTS.CALL_READY, { match: (p) => p.epoch === epoch + 1 }));
  });

  it("closing the call tab and searching from another tab ends the old call at once (no 15 s wait)", async () => {
    const { a, b, id2, sessionId } = await startCall();
    b.socket.close();
    await a.waitFor(EVENTS.PARTNER_STATUS, { match: (p) => p.status === "reconnecting" });
    const dashboardTab = await connect(id2);
    const reply = await dashboardTab.ack(EVENTS.FIND_MATCH);
    assert.deepEqual([reply.ok, reply.status], [true, "waiting"]); // not ALREADY_IN_CALL
    assert.deepEqual(await a.waitFor(EVENTS.CALL_ENDED), { sessionId, reason: END_REASONS.PARTNER_LEFT });
  });
});
