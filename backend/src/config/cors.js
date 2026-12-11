// Which browser origins may call the REST API and open sockets.
//
//   CORS_ORIGINS="https://my-frontend.onrender.com,https://www.example.com"   -> only those origins
//   (not set)                                                                 -> every origin (the behaviour
//                                                                                before this option existed)
//
// A new variable name is used on purpose: the old README documented `CLIENT_URL`, but the code never read it,
// so an existing deployment may have a stale `CLIENT_URL` (e.g. http://localhost:3000) that must NOT start
// restricting traffic now.
export function getAllowedOrigins() {
  const raw = process.env.CORS_ORIGINS;
  if (!raw) return null;
  const list = raw
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, "")) // "https://x.com/" and "https://x.com" are the same origin
    .filter(Boolean);
  return list.length ? list : null;
}
