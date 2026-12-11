import axios from "axios";

const API_URL = import.meta.env.VITE_API_URL;

const api = axios.create({
  baseURL: API_URL,
});

// attach access token to every request
api.interceptors.request.use((config) => {
  const token = sessionStorage.getItem("accessToken");

  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }

  return config;
});

// Only one refresh request runs at a time. Everything that needs a new access token shares it:
// REST requests that got a 401 AND the socket (its handshake token expires after 15 minutes too).
let refreshInFlight = null;

export const refreshAccessToken = () => {
  if (!refreshInFlight) {
    const refreshToken = sessionStorage.getItem("refreshToken");

    if (!refreshToken) {
      return Promise.reject(new Error("No refresh token"));
    }

    refreshInFlight = axios
      .post(`${API_URL}/auth/refresh`, { refreshToken })
      .then((response) => {
        const newAccessToken = response.data.accessToken;
        sessionStorage.setItem("accessToken", newAccessToken);
        return newAccessToken;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }

  return refreshInFlight;
};

// A refresh that failed because the network is down says nothing about the session itself.
export const isNetworkFailure = (error) => axios.isAxiosError(error) && !error.response;

// The session cannot be recovered: forget the tokens and go back to the login page.
export const endSession = () => {
  sessionStorage.removeItem("accessToken");
  sessionStorage.removeItem("refreshToken");
  window.location.href = "/";
};

// handle expired access token
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;

    if (
      error.response?.status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      !originalRequest.url?.includes("/auth/")
    ) {
      originalRequest._retry = true;

      try {
        const newAccessToken = await refreshAccessToken();
        originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
        return api(originalRequest);
      } catch (refreshError) {
        // offline while refreshing: keep the session, just report the failed request
        if (isNetworkFailure(refreshError)) return Promise.reject(error);
        endSession();
        return Promise.reject(refreshError);
      }
    }

    return Promise.reject(error);
  },
);

export default api;
