import mongoose from "mongoose";

const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("mongodb connected");
  } catch (error) {
    // error.message names the problem (bad password, IP not allowed, DNS ...) without echoing the connection string
    console.error("mongodb connection failed:", error.message);
    process.exit(1);
  }
};

export default connectDB;
