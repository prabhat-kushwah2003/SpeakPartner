import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import User from "../models/User.js";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isText = (value) => typeof value === "string" && value.trim().length > 0;

// generate jwt access token
const generateAccessToken = (user) => {
  return jwt.sign(
    { userId: user._id, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  );
};

const generateRefreshToken = (user) => {
  return jwt.sign({ userId: user._id }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: "7d",
  });
};

export const signup = async (req, res) => {
  try {
    const { username, email, password } = req.body ?? {};

    // validate input (values must be real strings: objects such as { "$ne": null } never reach a query)
    if (!isText(username) || !isText(email) || typeof password !== "string" || password.length === 0) {
      return res.status(400).json({
        message: "Username, Email and Password are required",
      });
    }

    const cleanUsername = username.trim();
    const cleanEmail = email.trim();

    if (cleanUsername.length < 3 || cleanUsername.length > 20) {
      return res.status(400).json({
        message: "Username must be between 3 and 20 characters",
      });
    }
    if (cleanEmail.length > 254 || !EMAIL_PATTERN.test(cleanEmail)) {
      return res.status(400).json({ message: "Please enter a valid email address" });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters long" });
    }
    if (Buffer.byteLength(password, "utf8") > 72) {
      // bcrypt silently ignores everything after 72 bytes
      return res.status(400).json({ message: "Password is too long (maximum 72 characters)" });
    }

    // check username uniqueness
    const existingUsername = await User.findOne({ username: cleanUsername });
    if (existingUsername) {
      return res.status(409).json({
        message: "Username already taken",
      });
    }

    // check existing email
    const existingEmail = await User.findOne({ email: cleanEmail });
    if (existingEmail) {
      return res.status(409).json({
        message: "Email already registered",
      });
    }

    // hash password
    const passwordHash = await bcrypt.hash(password, 12);

    // create new user
    const user = await User.create({
      username: cleanUsername,
      email: cleanEmail,
      passwordHash,
    });

    const accessToken = generateAccessToken(user);

    // send response
    return res.status(201).json({
      message: "User registered successfully",
      accessToken,
    });
  } catch (error) {
    // two signups racing past the checks above are stopped by the unique indexes
    if (error?.code === 11000) {
      const field = Object.keys(error.keyPattern ?? error.keyValue ?? {})[0];
      return res.status(409).json({
        message: field === "email" ? "Email already registered" : "Username already taken",
      });
    }
    if (error?.name === "ValidationError") {
      return res.status(400).json({ message: Object.values(error.errors)[0]?.message ?? "Invalid input" });
    }
    console.error("signup failed:", error);
    return res.status(500).json({
      message: "server error",
    });
  }
};

// Login
export const login = async (req, res) => {
  try {
    const { email, password } = req.body ?? {};

    // validate input
    if (!isText(email) || typeof password !== "string" || password.length === 0) {
      return res.status(400).json({
        message: "Email or  password are required",
      });
    }

    // find user
    const user = await User.findOne({ email: email.trim() });
    if (!user) {
      // same message as a wrong password, so the response does not reveal which emails are registered
      return res.status(401).json({
        message: "Invalid credentials",
      });
    }

    // blocked user check
    if (user.isBlocked) {
      return res.status(403).json({
        message: "Account is blocked",
      });
    }

    // compare password
    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({
        message: "Invalid credentials",
      });
    }

    // generate tokens
    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);

    // hash and store refresh token
    const refreshTokenHash = await bcrypt.hash(refreshToken, 12);
    user.refreshTokenHash = refreshTokenHash;
    await user.save();

    return res.status(200).json({
      message: "Login successful",
      accessToken,
      refreshToken,
    });
  } catch (error) {
    console.error("login failed:", error);
    return res.status(500).json({
      message: "server error",
    });
  }
};

export const refreshAccessToken = async (req, res) => {
  try {
    const { refreshToken } = req.body ?? {};

    // check presence
    if (typeof refreshToken !== "string" || refreshToken.length === 0) {
      return res.status(401).json({
        message: "refresh token required",
      });
    }

    // verify refresh token
    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, { algorithms: ["HS256"] });

    // find user
    const user = await User.findById(decoded.userId);
    if (!user || !user.refreshTokenHash) {
      return res.status(401).json({
        message: "invalid refresh token",
      });
    }

    // a blocked user must not keep minting access tokens
    if (user.isBlocked) {
      return res.status(403).json({
        message: "Account is blocked",
      });
    }

    // compare token with stored hash
    const isValid = await bcrypt.compare(refreshToken, user.refreshTokenHash);
    if (!isValid) {
      return res.status(401).json({
        message: "Invalid refresh token",
      });
    }

    // issue new access token
    const newAccessToken = generateAccessToken(user);

    return res.status(200).json({
      accessToken: newAccessToken,
    });
  } catch (error) {
    return res.status(401).json({
      message: "Refresh token expired or invalid",
    });
  }
};

export const logout = async (req, res) => {
  try {
    const { refreshToken } = req.body ?? {};

    // If no refresh token, stile response ok
    if (typeof refreshToken !== "string" || refreshToken.length === 0) {
      return res.status(200).json({
        message: "Logged out",
      });
    }

    // decode refresh token to get userId
    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, { algorithms: ["HS256"] });

    // find user
    const user = await User.findById(decoded.userId);
    if (user) {
      // remove stored refresh token
      user.refreshTokenHash = null;
      await user.save();
    }

    return res.status(200).json({
      message: "Logged out successfully",
    });
  } catch (error) {
    // even if token is invalid, logged out successed
    return res.status(200).json({
      message: "Logged out",
    });
  }
};
