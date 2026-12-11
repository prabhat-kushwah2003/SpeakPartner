import { useContext, useState, createContext, useEffect } from "react";
import api from "../api/axios.js";
import { connectSocket, disconnectSocket } from "../socket.js";

// create context
const AuthContext = createContext(null);

// provider component
export const AuthProvider = ({ children }) => {
  const [isAuthenticated, setIsAuthenticated] = useState(
    !!sessionStorage.getItem("accessToken"),
  );

  const [user, setUser] = useState(null);

  // Login function
  const login = async (email, password) => {
    const res = await api.post("/auth/login", { email, password });

    const { accessToken, refreshToken } = res.data;
    sessionStorage.setItem("accessToken", accessToken);
    sessionStorage.setItem("refreshToken", refreshToken);

    // The effect below loads the profile and opens the socket - exactly once, for a fresh login and
    // for a page refresh alike (a login used to do both twice).
    setIsAuthenticated(true);
  };

  // Logout function
  const logout = async () => {
    // Call backend to invalidate refresh token
    try {
      const refreshToken = sessionStorage.getItem("refreshToken");
      if (refreshToken) {
        await api.post("/auth/logout", { refreshToken });
      }
    } catch {
      // Ignore errors — we're logging out anyway
    }

    sessionStorage.removeItem("accessToken");
    sessionStorage.removeItem("refreshToken");
    // NOTE: Do NOT remove loginTimestamp — timer should persist across logout
    setIsAuthenticated(false);
    setUser(null);

    // Disconnect socket on logout so user goes offline
    disconnectSocket();
  };

  // *
  const updateUser = (updatedUser) => {
    setUser(updatedUser);
  };

  // Signed in (fresh login OR page refresh): load the profile and open the socket, once per sign-in.
  // Signed out (logout, or the session could not be recovered): make sure the socket is closed.
  useEffect(() => {
    if (!isAuthenticated) {
      disconnectSocket();
      return undefined;
    }

    let cancelled = false;

    const loadUser = async () => {
      try {
        const res = await api.get("/user/profile");
        if (!cancelled) setUser(res.data);
      } catch (error) {
        // Don't call logout() here - the axios interceptor handles 401 refresh.
        // Only clear auth state if we truly can't recover.
        if (!cancelled && error.response?.status === 401) {
          setIsAuthenticated(false);
          setUser(null);
        }
      }
    };

    loadUser();
    connectSocket(); // idempotent; the socket reads the newest access token on every (re)connect

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated]);

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated,
        user,
        login,
        logout,
        updateUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

// custom hook
// (kept next to the provider on purpose: it is imported from here in many places; the only cost of
//  sharing a file is that editing it reloads the page instead of hot-swapping during development)
// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
  return useContext(AuthContext);
};

