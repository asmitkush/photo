const { createHash, timingSafeEqual, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");

const MAX_PHOTO_LENGTH = 400000;
const PHOTO_DATA_PATTERN = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
const ROOM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLE_TO_FIELD = { owner: "ownerPhotos", partner: "partnerPhotos" };
const GENERIC_SERVER_ERROR = "The sharing service is having trouble right now. Please try again.";

const sanitizeErrorMessage = (message) => String(message || "Unknown error")
  .replace(/https?:\/\/[^\s"'<>]+/gi, "[url]")
  .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
  .replace(/\b(?:[a-f0-9]{64})\b/gi, "[redacted]")
  .replace(/\b(api[_ -]?key|secret|password|token)\s*[:=]\s*([^\s,;]+)/gi, "$1=[redacted]")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .slice(0, 300);

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const tokenDigest = (token) => createHash("sha256").update(token, "utf8").digest();

const tokenMatches = (token, hash) => {
  const storedHash = Buffer.isBuffer(hash)
    ? hash
    : hash?._bsontype === "Binary" && typeof hash.value === "function"
      ? hash.value()
      : null;
  if (!TOKEN_PATTERN.test(token || "") || !Buffer.isBuffer(storedHash)) return false;
  const received = tokenDigest(token);
  return received.length === storedHash.length && timingSafeEqual(received, storedHash);
};

const normalizeName = (name) => {
  if (name === undefined || name === null) return "";
  if (typeof name !== "string") throw new ApiError(400, "Names must be text.");
  const normalized = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (normalized.length > 24) throw new ApiError(400, "Names must be 24 characters or fewer.");
  return normalized;
};

const validatePhotoHalf = (photos) => {
  if (!Array.isArray(photos) || photos.length !== 4) {
    throw new ApiError(400, "A photo half must contain exactly four JPEG photos.");
  }
  return photos.map((photo) => {
    if (typeof photo !== "string" || photo.length > MAX_PHOTO_LENGTH || !PHOTO_DATA_PATTERN.test(photo)) {
      throw new ApiError(413, "Each photo must be a JPEG data URL under the 400 KB upload limit.");
    }
    const encoded = photo.slice(photo.indexOf(",") + 1);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length === 0 || bytes.length > Math.ceil(MAX_PHOTO_LENGTH * 0.75) + 2) {
      throw new ApiError(413, "Each photo must be a JPEG data URL under the 400 KB upload limit.");
    }
    if (bytes.toString("base64") !== encoded) {
      throw new ApiError(400, "A photo has invalid base64 data.");
    }
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      throw new ApiError(400, "Photos must contain valid JPEG image data.");
    }
    return photo;
  });
};

const uploadPhotos = async (storage, roomId, role, photos) => {
  const uploaded = [];
  try {
    for (let index = 0; index < photos.length; index += 1) {
      const publicId = `other-half/${roomId}/${role}/${index + 1}-${randomUUID()}`;
      await storage.upload(photos[index], publicId);
      uploaded.push(publicId);
    }
    return uploaded;
  } catch (error) {
    await Promise.allSettled(uploaded.map((publicId) => storage.destroy(publicId)));
    throw error;
  }
};

const destroyPhotos = async (storage, publicIds) => {
  if (!Array.isArray(publicIds) || publicIds.length === 0) return;
  const outcomes = await Promise.allSettled(publicIds.map((publicId) => storage.destroy(publicId)));
  const failed = outcomes.filter((outcome) => outcome.status === "rejected");
  if (failed.length) throw failed[0].reason;
};

const roomStatus = (room, role) => ({
  room_id: room._id,
  role,
  first_name: room.firstName,
  second_name: room.secondName,
  has_first_half: room.ownerPhotos.length === 4,
  has_second_half: room.partnerPhotos?.length === 4,
  updated_at: room.updatedAt.toISOString(),
  expires_at: room.expiresAt.toISOString(),
});

const createCloudinaryStorage = (cloudinary, fetchImpl = fetch) => ({
  upload(dataUrl, publicId) {
    const match = dataUrl.match(PHOTO_DATA_PATTERN);
    if (!match) return Promise.reject(new Error("Invalid JPEG image data."));
    const buffer = Buffer.from(match[1], "base64");
    return new Promise((resolve, reject) => {
      const upload = cloudinary.uploader.upload_stream(
        {
          public_id: publicId,
          resource_type: "image",
          type: "private",
          format: "jpg",
          overwrite: false,
          invalidate: true,
        },
        (error, result) => {
          if (error) reject(error);
          else resolve(result);
        },
      );
      Readable.from([buffer]).pipe(upload);
    });
  },

  async download(publicId) {
    const url = cloudinary.url(publicId, {
      secure: true,
      resource_type: "image",
      type: "private",
      sign_url: true,
      format: "jpg",
      force_version: false,
    });
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(15000), redirect: "error" });
    if (!response.ok) throw new Error(`Cloudinary photo fetch failed with status ${response.status}.`);
    const contentType = response.headers.get("content-type") || "";
    const declaredLength = Number(response.headers.get("content-length") || 0);
    if (!contentType.startsWith("image/jpeg") || declaredLength > 1024 * 1024) {
      throw new Error("Cloudinary returned an unexpected photo format or size.");
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 1024 * 1024) throw new Error("Cloudinary photo exceeded the response-size limit.");
    return buffer;
  },

  destroy(publicId) {
    return new Promise((resolve, reject) => {
      cloudinary.uploader.destroy(
        publicId,
        { resource_type: "image", type: "private", invalidate: true },
        (error, result) => {
          if (error) reject(error);
          else if (result?.result === "not found" || result?.result === "ok") resolve(result);
          else reject(new Error("Cloudinary did not confirm photo deletion."));
        },
      );
    });
  },
});

const cleanupExpiredRooms = async ({ rooms, storage, now = new Date() }) => {
  const expired = await rooms.find({ expiresAt: { $lte: now } }).limit(50).toArray();
  let deleted = 0;
  for (const room of expired) {
    try {
      await destroyPhotos(storage, [...room.ownerPhotos, ...(room.partnerPhotos || [])]);
      await rooms.deleteOne({ _id: room._id, expiresAt: { $lte: now } });
      deleted += 1;
    } catch (error) {
      console.error(`Could not clean expired room ${room._id}:`, error.message);
    }
  }
  return deleted;
};

const createApp = ({
  rooms,
  storage,
  origins = [],
  roomTtlDays = 30,
  rateLimitMax = 120,
  logger = console,
}) => {
  if (!rooms || !storage) throw new TypeError("Room collection and photo storage are required.");

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(cors({
    origin(origin, callback) {
      if (!origin || origins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["X-Request-Id"],
    maxAge: 600,
  }));
  app.use((request, response, next) => {
    request.requestId = randomUUID();
    response.set("X-Request-Id", request.requestId);
    response.set("Cache-Control", "no-store");
    next();
  });
  app.use("/api", rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: rateLimitMax,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many requests. Please wait a moment and try again." },
  }));
  app.use(express.json({ limit: "4mb", strict: true, type: "application/json" }));

  const requireRoom = async (request, requestedRoomId = request.params.roomId) => {
    if (!ROOM_ID_PATTERN.test(requestedRoomId || "")) {
      throw new ApiError(400, "Invalid room identifier.");
    }
    const authorization = request.get("authorization") || "";
    const match = authorization.match(/^Bearer ([0-9a-f]{64})$/i);
    if (!match) throw new ApiError(401, "A valid private room token is required.");

    const room = await rooms.findOne({
      _id: requestedRoomId,
      expiresAt: { $gt: new Date() },
    });
    if (!room) throw new ApiError(410, "This private invite is invalid or has expired.");

    const token = match[1].toLowerCase();
    const role = tokenMatches(token, room.ownerTokenHash)
      ? "owner"
      : tokenMatches(token, room.partnerTokenHash)
        ? "partner"
        : null;
    if (!role) throw new ApiError(403, "This private invite is invalid or has expired.");
    return { room, role };
  };

  const deliverError = (error, request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof SyntaxError && "body" in error) {
      return response.status(400).json({ error: "The request body must be valid JSON." });
    }
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) {
      logger.error("API request failed", {
        request_id: request.requestId,
        method: request.method,
        route: request.route?.path || "unmatched",
        error: {
          name: sanitizeErrorMessage(error.name || "Error"),
          code: error.code === undefined ? undefined : sanitizeErrorMessage(error.code),
          status: Number.isInteger(error.statusCode) ? error.statusCode : undefined,
          message: sanitizeErrorMessage(error.message),
        },
      });
    }
    const message = status >= 500 ? GENERIC_SERVER_ERROR : error.message;
    return response.status(status).json({
      error: message,
      ...(status >= 500 ? { request_id: request.requestId } : {}),
    });
  };

  app.get("/api/health", (request, response) => {
    response.json({ status: "ok" });
  });

  app.post("/api/rooms", async (request, response, next) => {
    try {
      const { roomId, ownerToken, inviteToken } = request.body || {};
      if (!ROOM_ID_PATTERN.test(roomId || "")) throw new ApiError(400, "Invalid room identifier.");
      if (!TOKEN_PATTERN.test(ownerToken || "") || !TOKEN_PATTERN.test(inviteToken || "")) {
        throw new ApiError(400, "Room credentials must be random 64-character hexadecimal tokens.");
      }
      if (ownerToken.toLowerCase() === inviteToken.toLowerCase()) {
        throw new ApiError(400, "The owner and invite tokens must be different.");
      }
      const photos = validatePhotoHalf(request.body.photos);
      const name = normalizeName(request.body.name) || "you";
      const createdAt = new Date();
      const room = {
        _id: roomId.toLowerCase(),
        ownerTokenHash: tokenDigest(ownerToken.toLowerCase()),
        partnerTokenHash: tokenDigest(inviteToken.toLowerCase()),
        firstName: name,
        secondName: null,
        ownerPhotos: [],
        partnerPhotos: [],
        createdAt,
        updatedAt: createdAt,
        expiresAt: new Date(createdAt.getTime() + roomTtlDays * 24 * 60 * 60 * 1000),
      };

      room.ownerPhotos = await uploadPhotos(storage, room._id, "owner", photos);
      try {
        await rooms.insertOne(room);
      } catch (error) {
        await destroyPhotos(storage, room.ownerPhotos).catch((cleanupError) => logger.error("Photo rollback failed:", cleanupError));
        if (error.code === 11000) throw new ApiError(409, "That room already exists. Please try creating another.");
        throw error;
      }
      return response.status(201).json(roomStatus(room, "owner"));
    } catch (error) {
      return deliverError(error, request, response, next);
    }
  });

  app.get("/api/rooms/:roomId/status", async (request, response, next) => {
    try {
      const { room, role } = await requireRoom(request);
      return response.json(roomStatus(room, role));
    } catch (error) {
      return deliverError(error, request, response, next);
    }
  });

  app.get("/api/rooms/:roomId", async (request, response, next) => {
    try {
      const { room, role } = await requireRoom(request);
      return response.json(roomStatus(room, role));
    } catch (error) {
      return deliverError(error, request, response, next);
    }
  });

  app.get("/api/rooms/:roomId/photos/:role", async (request, response, next) => {
    try {
      const { room } = await requireRoom(request);
      const publicIds = room[ROLE_TO_FIELD[request.params.role]];
      if (!publicIds) throw new ApiError(404, "That photo half does not exist.");
      const photos = await Promise.all(publicIds.map(async (publicId) => {
        const image = await storage.download(publicId);
        return `data:image/jpeg;base64,${image.toString("base64")}`;
      }));
      return response.json({ photos });
    } catch (error) {
      return deliverError(error, request, response, next);
    }
  });

  app.put("/api/rooms/:roomId/half", async (request, response, next) => {
    let uploaded = [];
    let updateSaved = false;
    try {
      const { room, role } = await requireRoom(request);
      const photos = validatePhotoHalf(request.body?.photos);
      const name = normalizeName(request.body?.name) || (role === "owner" ? "you" : "your person");
      uploaded = await uploadPhotos(storage, room._id, role, photos);
      const now = new Date();
      const result = await rooms.updateOne(
        {
          _id: room._id,
          expiresAt: { $gt: now },
          [ROLE_TO_FIELD[role]]: room[ROLE_TO_FIELD[role]],
          ...(role === "owner"
            ? { ownerTokenHash: room.ownerTokenHash }
            : { partnerTokenHash: room.partnerTokenHash }),
        },
        {
          $set: {
            [ROLE_TO_FIELD[role]]: uploaded,
            [role === "owner" ? "firstName" : "secondName"]: name,
            updatedAt: now,
          },
        },
      );
      if (!result.matchedCount) {
        const stillActive = await rooms.findOne({ _id: room._id, expiresAt: { $gt: now } });
        if (!stillActive) throw new ApiError(410, "This private invite is invalid or has expired.");
        throw new ApiError(409, "This photo half changed in another tab. Refresh the page and try again.");
      }
      updateSaved = true;
      try {
        await destroyPhotos(storage, room[ROLE_TO_FIELD[role]] || []);
      } catch (cleanupError) {
        logger.error("Replaced photo cleanup failed:", cleanupError);
      }
      const updated = await rooms.findOne({ _id: room._id });
      return response.json(roomStatus(updated, role));
    } catch (error) {
      if (uploaded.length && !updateSaved) {
        await destroyPhotos(storage, uploaded).catch((cleanupError) => logger.error("Photo rollback failed:", cleanupError));
      }
      return deliverError(error, request, response, next);
    }
  });

  app.use((request, response) => response.status(404).json({ error: "API endpoint not found." }));
  app.use(deliverError);
  return app;
};

module.exports = {
  MAX_PHOTO_LENGTH,
  createApp,
  createCloudinaryStorage,
  cleanupExpiredRooms,
  tokenDigest,
};
