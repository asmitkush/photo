require("dotenv").config();

const cloudinary = require("cloudinary").v2;
const { MongoClient } = require("mongodb");
const { createApp, createCloudinaryStorage, cleanupExpiredRooms } = require("./server");

const requiredEnvironment = [
  "MONGODB_URI",
  "MONGODB_DB",
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "FRONTEND_ORIGINS",
];

const missingEnvironment = requiredEnvironment.filter((key) => !process.env[key]);
if (missingEnvironment.length) {
  console.error(`Missing required environment variables: ${missingEnvironment.join(", ")}`);
  process.exit(1);
}

const port = Number(process.env.PORT || 3000);
const roomTtlDays = Number(process.env.ROOM_TTL_DAYS || 30);
const rateLimitMax = Number(process.env.RATE_LIMIT_MAX || 300);
const origins = process.env.FRONTEND_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("PORT must be a valid TCP port.");
  process.exit(1);
}
if (!Number.isFinite(roomTtlDays) || roomTtlDays < 1 || roomTtlDays > 365) {
  console.error("ROOM_TTL_DAYS must be between 1 and 365.");
  process.exit(1);
}
if (!Number.isInteger(rateLimitMax) || rateLimitMax < 10 || rateLimitMax > 10000) {
  console.error("RATE_LIMIT_MAX must be between 10 and 10000.");
  process.exit(1);
}
if (origins.some((origin) => {
  try {
    const url = new URL(origin);
    return url.origin !== origin || !["http:", "https:"].includes(url.protocol);
  } catch {
    return true;
  }
})) {
  console.error("FRONTEND_ORIGINS must contain comma-separated exact origins with no paths or trailing slash.");
  process.exit(1);
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

const mongo = new MongoClient(process.env.MONGODB_URI, {
  serverSelectionTimeoutMS: 10000,
  appName: "other-half-photo-booth",
  promoteBuffers: true,
});

const shutdown = async (server) => {
  server.close(async () => {
    await mongo.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
};

async function main() {
  await mongo.connect();
  const rooms = mongo.db(process.env.MONGODB_DB).collection("photo_rooms");
  await rooms.createIndex({ expiresAt: 1 });
  await rooms.createIndex({ createdAt: -1 });

  const storage = createCloudinaryStorage(cloudinary);
  const app = createApp({
    rooms,
    storage,
    origins,
    roomTtlDays,
    rateLimitMax,
  });
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`Other Half API listening on port ${port}`);
  });

  const cleanup = async () => {
    try {
      const deleted = await cleanupExpiredRooms({ rooms, storage });
      if (deleted) console.log(`Cleaned ${deleted} expired photo room(s).`);
    } catch (error) {
      console.error("Expired-room cleanup failed:", error.message);
    }
  };
  await cleanup();
  const cleanupTimer = setInterval(cleanup, 60 * 60 * 1000);
  cleanupTimer.unref();

  process.on("SIGTERM", () => {
    clearInterval(cleanupTimer);
    void shutdown(server);
  });
  process.on("SIGINT", () => {
    clearInterval(cleanupTimer);
    void shutdown(server);
  });
}

main().catch((error) => {
  console.error("Could not start the photo-sharing API:", error.message);
  void mongo.close();
  process.exit(1);
});
