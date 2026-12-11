import socket from "../socket.js";
import api from "../api/axios.js";
import { EVENTS } from "../socketEvents.js";

// All WebRTC + signaling logic of ONE call, as a plain class (no React inside), so it is easy to reason about
// and cannot be re-created by accident on a re-render.
//
//   start()   -> camera/mic -> ICE servers -> tell the server "I am ready" (call-join)
//   server    -> "call-ready { epoch, initiator }" once BOTH sides are ready
//   initiator -> offer ->  other side -> answer ->  both exchange ICE candidates
//
// Why it is built this way (these were the bugs of the old component):
//  * the server decides who sends the offer and only starts after BOTH sides reported ready, so an offer
//    can never be sent to a page that is still waiting for the camera permission prompt;
//  * every signaling message carries { sessionId, epoch }; anything from an older call/negotiation is dropped;
//  * every socket listener is removed with the exact function that was added (never socket.off("event"));
//  * the camera/mic stream is held on the instance, so cleanup always stops the real tracks.

const FALLBACK_ICE_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
const ICE_SERVERS_TIMEOUT_MS = 4000;
const ACK_TIMEOUT_MS = 8000;
const ICE_RESTART_AFTER_DISCONNECT_MS = 5000; // "disconnected" often heals by itself; wait a little first
const ICE_RESTART_RETRY_MS = 8000;
const MAX_ICE_RESTARTS = 3;

const MEDIA_ERRORS = {
  NotAllowedError: "Camera/Microphone access denied. Please enable permissions and try again.",
  SecurityError: "Camera/Microphone access denied. Please enable permissions and try again.",
  NotFoundError: "No camera or microphone was found on this device.",
  NotReadableError: "Your camera or microphone is being used by another application.",
};
const MEDIA_ERROR_FALLBACK = "Could not access your camera/microphone. Please check your device and try again.";

export default class CallSession {
  // handlers: { onStatus(text), onLocalStream(stream), onRemoteStream(stream), onMediaState({camera, mic}),
  //             onEnded(reason), onMediaError(message) }
  constructor({ sessionId, handlers }) {
    this.sessionId = sessionId;
    this.h = handlers;

    this.localStream = null;
    this.remoteStream = null;
    this.pc = null;
    this.epoch = 0; // the negotiation we are currently in (0 = none yet)
    this.initiator = false;
    this.pendingIce = []; // candidates that arrived before the remote description
    this.remoteDescriptionSet = false;
    this.iceServers = FALLBACK_ICE_SERVERS;

    this.mediaReady = false;
    this.joined = false;
    this.ended = false;
    this.disposed = false;
    this.partnerReconnecting = false;
    this.reportedEpoch = 0;
    this.restartAttempts = 0;
    this.restartTimer = null;
    this.work = Promise.resolve(); // offer/answer/ICE handling runs strictly one after another

    // Stable function references: socket.off(event, fn) then removes exactly OUR listeners.
    this.listeners = {
      [EVENTS.CALL_READY]: (m) => this._onReady(m),
      [EVENTS.CALL_OFFER]: (m) => this._onOffer(m),
      [EVENTS.CALL_ANSWER]: (m) => this._onAnswer(m),
      [EVENTS.ICE_CANDIDATE]: (m) => this._onIce(m),
      [EVENTS.PARTNER_STATUS]: (m) => this._onPartnerStatus(m),
      [EVENTS.CALL_ENDED]: (m) => this._onEnded(m),
      [EVENTS.CALL_DISPLACED]: (m) => this._onDisplaced(m),
      [EVENTS.CALL_ERROR]: (m) => this._onCallError(m),
    };
    // after a reconnect (new socket id) tell the server we are still here; it renegotiates
    this.onConnect = () => {
      if (this.mediaReady && !this.ended && !this.disposed) this._join();
    };
  }

  // ── public API ────────────────────────────────────────────────────────────────────────────────
  async start() {
    this._bind(); // listeners first, so nothing the server sends can be missed

    let stream;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        // plain http:// pages (other than localhost) have no camera access at all
        throw Object.assign(new Error("insecure context"), { name: "SecurityError" });
      }
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    } catch (error) {
      if (this.disposed || this.ended) return;
      console.error("Could not get camera/microphone:", error);
      // tell the server we are leaving, otherwise the partner would wait for us until the join timeout
      this._finish("media-error", { notifyServer: true, silent: true });
      this.h.onMediaError?.(MEDIA_ERRORS[error?.name] ?? MEDIA_ERROR_FALLBACK);
      return;
    }

    if (this.disposed || this.ended) {
      // the call ended (or the page was left) while the permission prompt was open
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.localStream = stream;
    this.mediaReady = true;
    this.h.onLocalStream?.(stream);
    this._emitMediaState();

    this.iceServers = await this._loadIceServers();
    if (this.disposed || this.ended) return;

    await this._join();
  }

  toggleCamera() {
    const track = this.localStream?.getVideoTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    this._emitMediaState();
  }

  toggleMic() {
    const track = this.localStream?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    this._emitMediaState();
  }

  // the user pressed "End Call"
  endCall() {
    this._finish("local-hangup", { notifyServer: true });
  }

  // the page/component is going away. If the call page is simply left, the call is over for us:
  // tell the partner (unless we never got as far as joining, e.g. React StrictMode's first, discarded mount).
  dispose() {
    if (this.disposed) return;
    const stillActive = !this.ended;
    this.disposed = true; // from now on no handler is called
    if (stillActive) this._finish("unmounted", { notifyServer: this.joined, silent: true });
  }

  // ── setup ─────────────────────────────────────────────────────────────────────────────────────
  async _loadIceServers() {
    try {
      const response = await api.get("/webrtc/ice-servers", { timeout: ICE_SERVERS_TIMEOUT_MS });
      const servers = response.data?.iceServers;
      if (Array.isArray(servers) && servers.length > 0) return servers;
    } catch {
      // fall through to the public STUN servers
    }
    return FALLBACK_ICE_SERVERS;
  }

  async _join() {
    if (this.disposed || this.ended) return;
    this.joined = true;
    const reply = await this._emitWithAck(EVENTS.CALL_JOIN, { sessionId: this.sessionId });
    if (this.disposed || this.ended) return;
    if (reply?.ok === false && (reply.error === "SESSION_NOT_FOUND" || reply.error === "NOT_A_MEMBER")) {
      this._finish("session-gone", { notifyServer: false });
    }
    // no reply = the socket is (re)connecting; the "connect" listener joins again
  }

  _emitWithAck(event, payload) {
    return new Promise((resolve) => {
      socket.timeout(ACK_TIMEOUT_MS).emit(event, payload, (error, reply) => resolve(error ? undefined : reply));
    });
  }

  _bind() {
    for (const [event, listener] of Object.entries(this.listeners)) socket.on(event, listener);
    socket.on("connect", this.onConnect);
  }

  _unbind() {
    for (const [event, listener] of Object.entries(this.listeners)) socket.off(event, listener);
    socket.off("connect", this.onConnect);
  }

  // ── server events ─────────────────────────────────────────────────────────────────────────────
  _mine(message) {
    return !this.ended && message?.sessionId === this.sessionId;
  }

  // Both sides are ready: build a FRESH peer connection for this epoch (the previous one, if any, is discarded).
  _onReady(message) {
    if (!this._mine(message) || !(message.epoch > this.epoch) || !this.localStream) return;
    this.epoch = message.epoch;
    this.initiator = !!message.initiator;
    this.partnerReconnecting = false;
    this._closePeer();
    this._createPeer();
    this.h.onStatus?.("Connecting...");
    if (this.initiator) this._enqueue(() => this._makeOffer(false));
  }

  _onOffer(message) {
    if (!this._mine(message) || message.epoch !== this.epoch || !this.pc || this.initiator) return;
    const pc = this.pc;
    this._enqueue(async () => {
      if (this.pc !== pc) return;
      await pc.setRemoteDescription(message.offer);
      this.remoteDescriptionSet = true;
      await this._flushIce(pc);
      const answer = await pc.createAnswer();
      if (this.pc !== pc) return;
      await pc.setLocalDescription(answer);
      if (this.pc !== pc) return;
      socket.emit(EVENTS.CALL_ANSWER, {
        sessionId: this.sessionId,
        epoch: message.epoch,
        answer: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
      });
    });
  }

  _onAnswer(message) {
    if (!this._mine(message) || message.epoch !== this.epoch || !this.pc || !this.initiator) return;
    const pc = this.pc;
    this._enqueue(async () => {
      if (this.pc !== pc || pc.signalingState !== "have-local-offer") return;
      await pc.setRemoteDescription(message.answer);
      this.remoteDescriptionSet = true;
      await this._flushIce(pc);
    });
  }

  _onIce(message) {
    if (!this._mine(message) || message.epoch !== this.epoch || !this.pc || !message.candidate) return;
    const pc = this.pc;
    this._enqueue(async () => {
      if (this.pc !== pc) return;
      if (!this.remoteDescriptionSet) {
        this.pendingIce.push(message.candidate); // too early: keep it until the remote description is set
        return;
      }
      await this._addCandidate(pc, message.candidate);
    });
  }

  _onPartnerStatus(message) {
    if (!this._mine(message)) return;
    this.partnerReconnecting = message.status === "reconnecting";
    if (this.partnerReconnecting) {
      this.h.onStatus?.("Partner reconnecting...");
    } else {
      this.h.onStatus?.(this.pc?.connectionState === "connected" ? "Connected" : "Connecting...");
    }
  }

  _onEnded(message) {
    if (!this._mine(message)) return;
    this._finish(message.reason || "partner-left", { notifyServer: false });
  }

  // another tab of this user took over the call: let go quietly, the call itself continues over there
  _onDisplaced(message) {
    if (!this._mine(message)) return;
    this._finish("displaced", { notifyServer: false });
  }

  _onCallError(message) {
    if (!this._mine(message)) return;
    if (message.code === "SESSION_NOT_FOUND" || message.code === "NOT_A_MEMBER" || message.code === "STALE_SOCKET") {
      this._finish("session-gone", { notifyServer: false });
    }
  }

  // ── peer connection ───────────────────────────────────────────────────────────────────────────
  _createPeer() {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const epoch = this.epoch;
    this.pc = pc;
    this.remoteDescriptionSet = false;
    this.pendingIce = [];
    this.restartAttempts = 0;

    this.localStream.getTracks().forEach((track) => pc.addTrack(track, this.localStream));

    pc.ontrack = (event) => {
      if (this.pc !== pc) return;
      let stream = event.streams[0];
      if (!stream) {
        this.remoteStream ??= new MediaStream();
        this.remoteStream.addTrack(event.track);
        stream = this.remoteStream;
      }
      this.h.onRemoteStream?.(stream);
    };

    pc.onicecandidate = (event) => {
      if (this.pc !== pc || !event.candidate) return;
      socket.emit(EVENTS.ICE_CANDIDATE, { sessionId: this.sessionId, epoch, candidate: event.candidate.toJSON() });
    };

    pc.onconnectionstatechange = () => this._onPeerState(pc, epoch);
  }

  async _makeOffer(iceRestart) {
    const pc = this.pc;
    const epoch = this.epoch;
    if (!pc) return;
    const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    if (this.pc !== pc) return;
    await pc.setLocalDescription(offer);
    if (this.pc !== pc) return;
    socket.emit(EVENTS.CALL_OFFER, {
      sessionId: this.sessionId,
      epoch,
      offer: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
    });
  }

  _onPeerState(pc, epoch) {
    if (this.pc !== pc || this.ended) return;

    switch (pc.connectionState) {
      case "connected":
        clearTimeout(this.restartTimer);
        this.restartAttempts = 0;
        this.h.onStatus?.(this.partnerReconnecting ? "Partner reconnecting..." : "Connected");
        if (this.reportedEpoch !== epoch) {
          this.reportedEpoch = epoch;
          socket.emit(EVENTS.CALL_CONNECTED, { sessionId: this.sessionId, epoch });
        }
        break;
      case "disconnected":
        // often heals by itself; if it does not, restart ICE
        this.h.onStatus?.("Disconnected");
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this._restartIce(pc), ICE_RESTART_AFTER_DISCONNECT_MS);
        break;
      case "failed":
        this.h.onStatus?.("Disconnected");
        clearTimeout(this.restartTimer);
        this._restartIce(pc);
        break;
      default:
        break; // "new", "connecting", "closed"
    }
  }

  // Only the side that makes offers can renegotiate. A bounded number of attempts, then the user decides.
  _restartIce(pc) {
    if (this.pc !== pc || this.ended || pc.connectionState === "connected" || !this.initiator) return;
    if (this.restartAttempts >= MAX_ICE_RESTARTS) {
      this.h.onStatus?.("Connection lost. You can end the call and find another partner.");
      return;
    }
    this.restartAttempts += 1;
    this._enqueue(() => this._makeOffer(true));
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this._restartIce(pc), ICE_RESTART_RETRY_MS);
  }

  async _flushIce(pc) {
    const pending = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of pending) await this._addCandidate(pc, candidate);
  }

  async _addCandidate(pc, candidate) {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // a stale or duplicate candidate is harmless
    }
  }

  // offer/answer/ICE handling must not overlap (an ICE candidate must wait while setRemoteDescription runs)
  _enqueue(task) {
    this.work = this.work.then(task).catch((error) => console.error("WebRTC signaling step failed:", error));
  }

  // ── end / cleanup ─────────────────────────────────────────────────────────────────────────────
  _emitMediaState() {
    this.h.onMediaState?.({
      camera: this.localStream?.getVideoTracks()[0]?.enabled ?? false,
      mic: this.localStream?.getAudioTracks()[0]?.enabled ?? false,
    });
  }

  _finish(reason, { notifyServer, silent = false }) {
    if (this.ended) return;
    this.ended = true;
    if (notifyServer) socket.emit(EVENTS.CALL_END, { sessionId: this.sessionId });
    clearTimeout(this.restartTimer);
    this._unbind();
    this._closePeer();
    this.localStream?.getTracks().forEach((track) => track.stop()); // really releases the camera + microphone
    this.localStream = null;
    this.remoteStream = null;
    if (!silent && !this.disposed) this.h.onEnded?.(reason);
  }

  _closePeer() {
    const pc = this.pc;
    this.pc = null;
    this.pendingIce = [];
    this.remoteDescriptionSet = false;
    if (!pc) return;
    pc.ontrack = null;
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    try {
      pc.close();
    } catch {
      // already closed
    }
  }
}
