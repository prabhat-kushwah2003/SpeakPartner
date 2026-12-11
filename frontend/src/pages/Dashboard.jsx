import { Video, Phone } from "lucide-react";
import { useCallback, useEffect, useState, useRef } from "react";
import socket from "../socket.js";
import { EVENTS } from "../socketEvents.js";

const SEARCH_TIMEOUT_MS = 15000; // how long to look for a partner before giving up

const NOTICES = {
  noPartner: { title: "No partner available right now.", detail: "Please try again in a moment." },
  inCall: { title: "You're already in a call.", detail: "Finish that call before looking for a new partner." },
  offline: { title: "Not connected to the server yet.", detail: "Please try again in a moment." },
  error: { title: "Something went wrong.", detail: "Please try again in a moment." },
};

function Dashboard() {
  const [searching, setSearching] = useState(false);
  const [notice, setNotice] = useState(null);
  const searchingRef = useRef(false); // same as `searching`, readable from socket listeners
  const searchTimeoutRef = useRef(null);

  const clearSearchTimer = useCallback(() => {
    clearTimeout(searchTimeoutRef.current);
    searchTimeoutRef.current = null;
  }, []);

  // leave the "searching" state on this page (the server side is handled by the callers)
  const endSearch = useCallback(
    (nextNotice = null) => {
      clearSearchTimer();
      searchingRef.current = false;
      setSearching(false);
      setNotice(nextNotice);
    },
    [clearSearchTimer],
  );

  const handleConnect = () => {
    if (searchingRef.current) return;

    if (!socket.connected) {
      setNotice(NOTICES.offline);
      return;
    }

    searchingRef.current = true;
    setSearching(true);
    setNotice(null);

    // The server answers { ok, status: "waiting" | "matched" } or { ok: false, error }.
    // The match itself arrives as a "match-found" event (MatchListener opens the call page).
    socket.emit(EVENTS.FIND_MATCH, (reply) => {
      if (reply?.ok === false) {
        endSearch(reply.error === "ALREADY_IN_CALL" ? NOTICES.inCall : NOTICES.error);
      }
    });

    // Set timeout for "no partner available" message - and really leave the queue on the server
    searchTimeoutRef.current = setTimeout(() => {
      socket.emit(EVENTS.CANCEL_MATCH);
      endSearch(NOTICES.noPartner);
    }, SEARCH_TIMEOUT_MS);
  };

  const cancelSearch = () => {
    socket.emit(EVENTS.CANCEL_MATCH); // leave the queue on the server (before, only the screen changed)
    endSearch();
  };

  useEffect(() => {
    // matched: the call page opens, so this page is done searching (nothing to cancel on unmount)
    const onMatchFound = () => {
      clearSearchTimer();
      searchingRef.current = false;
    };
    // the server stopped our search (another tab replaced it, or it timed out there)
    const onMatchCancelled = ({ reason } = {}) => {
      if (searchingRef.current) endSearch(reason === "timeout" ? NOTICES.noPartner : null);
    };
    // the connection dropped and came back while searching: the server forgot the search, so ask again
    const onReconnect = () => {
      if (searchingRef.current) socket.emit(EVENTS.FIND_MATCH);
    };

    socket.on(EVENTS.MATCH_FOUND, onMatchFound);
    socket.on(EVENTS.MATCH_CANCELLED, onMatchCancelled);
    socket.on("connect", onReconnect);

    return () => {
      socket.off(EVENTS.MATCH_FOUND, onMatchFound);
      socket.off(EVENTS.MATCH_CANCELLED, onMatchCancelled);
      socket.off("connect", onReconnect);
      clearSearchTimer();
      // leaving this page while still searching must not leave a ghost in the server queue
      if (searchingRef.current) {
        searchingRef.current = false;
        socket.emit(EVENTS.CANCEL_MATCH);
      }
    };
  }, [clearSearchTimer, endSearch]);

  return (
    <div className="p-6">
      {/* Greeting */}
      <h1 className="text-3xl font-bold text-gray-800 mb-1">
        Good Morning, username!
      </h1>
      <p className="text-gray-500 mb-8">
        Ready to continue your English journey?
      </p>

      {/* Practice Card */}
      <div className="bg-white rounded-3xl shadow-sm border p-12 text-center">
        {/* Icon Circle */}
        <div className="w-20 h-20 mx-auto flex items-center justify-center rounded-full bg-indigo-100 mb-6">
          <Video className="text-indigo-600" size={36} />
        </div>

        {/* Title */}
        <h2 className="text-2xl font-bold text-gray-800 mb-3">
          Practice Speaking Today
        </h2>

        {/* Subtitle */}
        <p className="text-gray-500 max-w-xl mx-auto mb-8">
          Improve your fluency and confidence by connecting instantly with a
          native speaker.
        </p>

        {/* No Partner Message */}
        {notice && (
          <div className="bg-yellow-50 border border-yellow-200 text-yellow-800 px-4 py-3 rounded-xl mb-4 max-w-md mx-auto">
            <p className="font-medium">{notice.title}</p>
            <p className="text-sm">{notice.detail}</p>
          </div>
        )}

        {/* Button */}
        {!searching ? (
          <button
            onClick={handleConnect}
            className="inline-flex items-center gap-3 bg-gradient-to-r from-purple-600 to-indigo-600 text-white px-8 py-4 rounded-xl font-semibold shadow-lg hover:opacity-90 transition"
          >
            <Phone size={18} />
            Connect with English Partner
          </button>
        ) : (
          <div className="inline-flex flex-col items-center gap-3">
            <button
              disabled
              className="inline-flex items-center gap-3 bg-gradient-to-r from-purple-600 to-indigo-600 text-white px-8 py-4 rounded-xl font-semibold shadow-lg opacity-75"
            >
              <Phone size={18} className="animate-pulse" />
              Finding Partner...
            </button>
            <button
              onClick={cancelSearch}
              className="text-sm text-gray-500 hover:text-gray-700 underline"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default Dashboard;
