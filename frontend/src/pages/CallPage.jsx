import { Navigate, useLocation } from "react-router-dom";
import VideoCall from "../components/VideoCall.jsx";

const CallPage = () => {
  const { state } = useLocation();

  // opened without a match (typed the address, or an old bookmark): there is no call to show
  if (!state?.sessionId) return <Navigate to="/dashboard" replace />;

  return <VideoCall sessionId={state.sessionId} />;
};

export default CallPage;
