import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Video, VideoOff, Mic, MicOff, PhoneOff } from "lucide-react";
import CallSession from "../webrtc/CallSession.js";

// What the user is told when the call ends because of the other side (or the server).
// "local-hangup" and "displaced" (the call moved to another tab) end silently.
const END_MESSAGES = {
  "partner-left": "Your partner has left the call.",
  "partner-disconnected": "Your partner has left the call.",
  "partner-no-show": "Your partner could not join the call.",
  "session-gone": "This call has already ended.",
};

// All call logic lives in webrtc/CallSession.js; this component only shows it.
const VideoCall = ({ sessionId }) => {
  const localRef = useRef(null);
  const remoteRef = useRef(null);
  const sessionRef = useRef(null);
  const navigate = useNavigate();
  // The effect below must depend on the call only: if `navigate` changed identity it would otherwise
  // tear the call down and hang up on the partner.
  const navigateRef = useRef(navigate);

  const [isCameraOn, setIsCameraOn] = useState(true);
  const [isMicOn, setIsMicOn] = useState(true);
  const [callStatus, setCallStatus] = useState("Connecting...");
  const [audioBlocked, setAudioBlocked] = useState(false);

  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(() => {
    const localEl = localRef.current;
    const remoteEl = remoteRef.current;

    const session = new CallSession({
      sessionId,
      handlers: {
        onStatus: setCallStatus,
        onLocalStream: (stream) => {
          localEl.srcObject = stream;
        },
        onRemoteStream: (stream) => {
          if (remoteEl.srcObject !== stream) remoteEl.srcObject = stream;
          // Browsers may refuse to start sound without a click (for example right after a page refresh):
          // start the picture muted, and let the next click turn the sound on.
          remoteEl.play?.().catch(() => {
            remoteEl.muted = true;
            remoteEl.play().catch(() => {});
            setAudioBlocked(true);
          });
        },
        onMediaState: ({ camera, mic }) => {
          setIsCameraOn(camera);
          setIsMicOn(mic);
        },
        onEnded: (reason) => {
          const message = END_MESSAGES[reason];
          if (message) alert(message);
          navigateRef.current("/dashboard");
        },
        onMediaError: (message) => {
          console.error("Permission denied:", message);
          alert(message);
          navigateRef.current("/dashboard");
        },
      },
    });

    sessionRef.current = session;
    session.start();

    return () => {
      // stops camera + microphone, closes the peer connection, removes this call's socket listeners
      // and (if the call page is simply left) tells the partner
      session.dispose();
      sessionRef.current = null;
      localEl.srcObject = null;
      remoteEl.srcObject = null;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!audioBlocked) return undefined;
    const unmute = () => {
      if (remoteRef.current) {
        remoteRef.current.muted = false;
        remoteRef.current.play().catch(() => {});
      }
      setAudioBlocked(false);
    };
    document.addEventListener("click", unmute, { once: true });
    return () => document.removeEventListener("click", unmute);
  }, [audioBlocked]);

  const toggleCamera = () => sessionRef.current?.toggleCamera();
  const toggleMic = () => sessionRef.current?.toggleMic();
  const endCall = () => sessionRef.current?.endCall();

  return (
    <div className="min-h-screen bg-gray-100 p-6">
      <div className="max-w-6xl mx-auto">
        {/* Header */}
        <div className="bg-white rounded-2xl shadow-sm border p-4 mb-4 flex justify-between items-center">
          <h2 className="text-xl font-bold text-gray-800">Video Call</h2>
          <span className="text-sm text-gray-500">
            {audioBlocked ? "Click anywhere to hear your partner" : callStatus}
          </span>
        </div>

        {/* Video Container */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
          {/* Remote Video (Partner) */}
          <div className="bg-black rounded-2xl overflow-hidden aspect-video relative">
            <video
              ref={remoteRef}
              autoPlay
              playsInline
              className="w-full h-full object-cover"
            />
            <div className="absolute bottom-4 left-4 bg-black/50 text-white px-3 py-1 rounded-lg text-sm">
              Partner
            </div>
          </div>

          {/* Local Video (You) */}
          <div className="bg-black rounded-2xl overflow-hidden aspect-video relative">
            <video
              ref={localRef}
              autoPlay
              muted
              playsInline
              className="w-full h-full object-cover"
            />
            <div className="absolute bottom-4 left-4 bg-black/50 text-white px-3 py-1 rounded-lg text-sm">
              You
            </div>
          </div>
        </div>

        {/* Controls */}
        <div className="bg-white rounded-2xl shadow-sm border p-6">
          <div className="flex justify-center gap-4">
            {/* Camera Toggle */}
            <button
              onClick={toggleCamera}
              className={`flex items-center gap-2 px-6 py-3 rounded-xl font-semibold transition ${isCameraOn
                  ? "bg-gray-200 text-gray-800 hover:bg-gray-300"
                  : "bg-red-500 text-white hover:bg-red-600"
                }`}
            >
              {isCameraOn ? (
                <>
                  <Video size={20} />
                  Camera On
                </>
              ) : (
                <>
                  <VideoOff size={20} />
                  Camera Off
                </>
              )}
            </button>

            {/* Mic Toggle */}
            <button
              onClick={toggleMic}
              className={`flex items-center gap-2 px-6 py-3 rounded-xl font-semibold transition ${isMicOn
                  ? "bg-gray-200 text-gray-800 hover:bg-gray-300"
                  : "bg-red-500 text-white hover:bg-red-600"
                }`}
            >
              {isMicOn ? (
                <>
                  <Mic size={20} />
                  Unmuted
                </>
              ) : (
                <>
                  <MicOff size={20} />
                  Muted
                </>
              )}
            </button>

            {/* End Call */}
            <button
              onClick={endCall}
              className="flex items-center gap-2 bg-red-600 text-white px-6 py-3 rounded-xl font-semibold hover:bg-red-700 transition"
            >
              <PhoneOff size={20} />
              End Call
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default VideoCall;
