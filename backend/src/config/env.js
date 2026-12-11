// Fail fast with a readable message instead of failing later with a vague "server error"
// (for example login returning 500 because JWT_REFRESH_SECRET was never set).
const REQUIRED = ["MONGO_URI", "JWT_SECRET", "JWT_REFRESH_SECRET"];

export function assertRequiredEnv() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(", ")}`);
    console.error("See backend/.env.example for the full list.");
    process.exit(1);
  }
}
