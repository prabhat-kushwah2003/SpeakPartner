import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import socket from "../socket.js";
import { EVENTS } from "../socketEvents.js";

// The server decides when two users are matched, whatever page each of them is on at that moment.
// One app-wide listener therefore opens the call page. A match can never get "lost" because the page
// that started the search was already closed (the old Dashboard-only listener could miss it).
const MatchListener = () => {
  const navigate = useNavigate();

  useEffect(() => {
    const onMatchFound = ({ sessionId, partnerId }) => {
      navigate("/call", { state: { sessionId, partnerId } });
    };
    socket.on(EVENTS.MATCH_FOUND, onMatchFound);
    return () => {
      socket.off(EVENTS.MATCH_FOUND, onMatchFound); // only OUR listener, never every listener of the event
    };
  }, [navigate]);

  return null;
};

export default MatchListener;
