const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Binary } = require("mongodb");
const { after, before, test } = require("node:test");
const { createApp, cleanupExpiredRooms } = require("../server/server");

const clone = (value) => {
  if (Buffer.isBuffer(value)) return new Binary(Buffer.from(value));
  if (value?._bsontype === "Binary") return new Binary(Buffer.from(value.value()), value.sub_type);
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
  }
  return value;
};

class MemoryRooms {
  constructor() {
    this.records = new Map();
  }

  async findOne(query) {
    const room = this.records.get(query._id);
    if (!room) return null;
    if (query.expiresAt?.$gt && room.expiresAt <= query.expiresAt.$gt) return null;
    return clone(room);
  }

  async insertOne(room) {
    if (this.records.has(room._id)) {
      const error = new Error("duplicate key");
      error.code = 11000;
      throw error;
    }
    this.records.set(room._id, clone(room));
    return { acknowledged: true };
  }

  async updateOne(query, update) {
    const room = this.records.get(query._id);
    if (!room || (query.expiresAt?.$gt && room.expiresAt <= query.expiresAt.$gt)) {
      return { matchedCount: 0 };
    }
    if (query.ownerPhotos && JSON.stringify(room.ownerPhotos) !== JSON.stringify(query.ownerPhotos)) {
      return { matchedCount: 0 };
    }
    if (query.partnerPhotos && JSON.stringify(room.partnerPhotos) !== JSON.stringify(query.partnerPhotos)) {
      return { matchedCount: 0 };
    }
    Object.assign(room, clone(update.$set));
    return { matchedCount: 1 };
  }

  find(query) {
    return {
      limit: () => ({
        toArray: async () => [...this.records.values()]
          .filter((room) => room.expiresAt <= query.expiresAt.$lte)
          .slice(0, 50)
          .map(clone),
      }),
    };
  }

  async deleteOne(query) {
    const room = this.records.get(query._id);
    if (room && room.expiresAt <= query.expiresAt.$lte) this.records.delete(query._id);
    return { acknowledged: true };
  }
}

class MemoryPhotoStorage {
  constructor() {
    this.assets = new Map();
    this.uploads = 0;
  }

  async upload(dataUrl, publicId) {
    const buffer = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    this.assets.set(publicId, buffer);
    this.uploads += 1;
    return { public_id: publicId };
  }

  async download(publicId) {
    const photo = this.assets.get(publicId);
    if (!photo) throw new Error("Photo is missing.");
    return Buffer.from(photo);
  }

  async destroy(publicId) {
    this.assets.delete(publicId);
    return { result: "ok" };
  }
}

const tokens = {
  owner: "a".repeat(64),
  partner: "b".repeat(64),
};
const makePhotos = (seed) => Array.from({ length: 4 }, (_, index) => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, seed, index, 0xff, 0xd9]);
  return `data:image/jpeg;base64,${bytes.toString("base64")}`;
});
const jsonRequest = (url, { method = "GET", token, body } = {}) => fetch(url, {
  method,
  headers: {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

let server;
let baseUrl;
let rooms;
let storage;

before(async () => {
  rooms = new MemoryRooms();
  storage = new MemoryPhotoStorage();
  const app = createApp({
    rooms,
    storage,
    origins: ["https://photo.example"],
    roomTtlDays: 30,
    rateLimitMax: 500,
    logger: { error() {}, info() {} },
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("owner and invitee can make, retrieve, update, and download the paired halves", async () => {
  const roomId = randomUUID();
  const ownerPhotos = makePhotos(1);
  const partnerPhotos = makePhotos(2);
  const created = await jsonRequest(`${baseUrl}/rooms`, {
    method: "POST",
    body: {
      roomId,
      ownerToken: tokens.owner,
      inviteToken: tokens.partner,
      photos: ownerPhotos,
      name: "Riley",
    },
  });
  assert.equal(created.status, 201);
  const ownerMetadata = await created.json();
  assert.equal(ownerMetadata.role, "owner");
  assert.equal(ownerMetadata.first_name, "Riley");
  assert.equal(ownerMetadata.has_first_half, true);
  assert.equal(ownerMetadata.has_second_half, false);

  const stored = rooms.records.get(roomId);
  assert.equal(stored.ownerTokenHash?._bsontype, "Binary");
  assert.equal(stored.partnerTokenHash?._bsontype, "Binary");
  assert.equal(stored.ownerTokenHash.value().toString("hex").includes(tokens.owner), false);
  assert.equal(JSON.stringify(ownerMetadata).includes(tokens.owner), false);
  assert.equal(JSON.stringify(ownerMetadata).includes("cloudinary"), false);

  const unauthenticated = await jsonRequest(`${baseUrl}/rooms/${roomId}`);
  assert.equal(unauthenticated.status, 401);
  const wrongToken = await jsonRequest(`${baseUrl}/rooms/${roomId}`, { token: "c".repeat(64) });
  assert.equal(wrongToken.status, 403);

  const ownerPhotosResponse = await jsonRequest(`${baseUrl}/rooms/${roomId}/photos/owner`, { token: tokens.owner });
  assert.equal(ownerPhotosResponse.status, 200);
  assert.deepEqual((await ownerPhotosResponse.json()).photos, ownerPhotos);

  const joined = await jsonRequest(`${baseUrl}/rooms/${roomId}/status`, { token: tokens.partner });
  assert.equal(joined.status, 200);
  assert.equal((await joined.json()).role, "partner");

  const saved = await jsonRequest(`${baseUrl}/rooms/${roomId}/half`, {
    method: "PUT",
    token: tokens.partner,
    body: { photos: partnerPhotos, name: "Jamie" },
  });
  assert.equal(saved.status, 200);
  const partnerStatus = await saved.json();
  assert.equal(partnerStatus.first_name, "Riley");
  assert.equal(partnerStatus.second_name, "Jamie");
  assert.equal(partnerStatus.has_second_half, true);

  const partnerImages = await jsonRequest(`${baseUrl}/rooms/${roomId}/photos/partner`, { token: tokens.owner });
  assert.deepEqual((await partnerImages.json()).photos, partnerPhotos);
  const ownerCanAlsoReadShared = await jsonRequest(`${baseUrl}/rooms/${roomId}`, { token: tokens.owner });
  assert.equal((await ownerCanAlsoReadShared.json()).has_second_half, true);
  assert.equal(storage.assets.size, 8);

  const replacementPhotos = makePhotos(5);
  const replaced = await jsonRequest(`${baseUrl}/rooms/${roomId}/half`, {
    method: "PUT",
    token: tokens.owner,
    body: { photos: replacementPhotos, name: "Riley" },
  });
  assert.equal(replaced.status, 200);
  const replacedOwnerImages = await jsonRequest(`${baseUrl}/rooms/${roomId}/photos/owner`, { token: tokens.partner });
  assert.deepEqual((await replacedOwnerImages.json()).photos, replacementPhotos);
  assert.equal(storage.assets.size, 8);
});

test("creation rejects invalid room tokens, non-JPEG data, wrong photo counts, and oversized names", async () => {
  const create = (body) => jsonRequest(`${baseUrl}/rooms`, { method: "POST", body });
  const valid = {
    roomId: randomUUID(),
    ownerToken: tokens.owner,
    inviteToken: tokens.partner,
    photos: makePhotos(3),
    name: "Casey",
  };
  assert.equal((await create({ ...valid, photos: valid.photos.slice(0, 3) })).status, 400);
  assert.equal((await create({ ...valid, photos: ["data:image/jpeg;base64,YmFk", ...valid.photos.slice(1)] })).status, 400);
  assert.equal((await create({ ...valid, ownerToken: "short" })).status, 400);
  assert.equal((await create({ ...valid, name: "x".repeat(25) })).status, 400);
  assert.equal((await create({ ...valid, photos: [`data:image/jpeg;base64,${"A".repeat(400001)}`, ...valid.photos.slice(1)] })).status, 413);
});

test("expired rooms reject access and cleanup removes both remote photos and room metadata", async () => {
  const roomId = randomUUID();
  const created = await jsonRequest(`${baseUrl}/rooms`, {
    method: "POST",
    body: {
      roomId,
      ownerToken: tokens.owner,
      inviteToken: tokens.partner,
      photos: makePhotos(4),
      name: "",
    },
  });
  assert.equal(created.status, 201);
  rooms.records.get(roomId).expiresAt = new Date(Date.now() - 1000);
  const expired = await jsonRequest(`${baseUrl}/rooms/${roomId}`, { token: tokens.owner });
  assert.equal(expired.status, 410);

  const deleted = await cleanupExpiredRooms({ rooms, storage });
  assert.equal(deleted, 1);
  assert.equal(rooms.records.has(roomId), false);
  assert.equal(storage.assets.size, 8);
});

test("CORS only allows configured frontend origins", async () => {
  const allowed = await fetch(`${baseUrl}/health`, { headers: { Origin: "https://photo.example" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://photo.example");
  const denied = await fetch(`${baseUrl}/health`, { headers: { Origin: "https://untrusted.example" } });
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("rate limiting safely uses the client IP forwarded by Render's single proxy", async (context) => {
  const app = createApp({
    rooms: new MemoryRooms(),
    storage: new MemoryPhotoStorage(),
    rateLimitMax: 1,
    logger: { error() {}, info() {} },
  });
  const proxyServer = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve) => proxyServer.close(resolve)));
  await new Promise((resolve) => proxyServer.once("listening", resolve));
  const proxyBaseUrl = `http://127.0.0.1:${proxyServer.address().port}/api/health`;
  const requestFrom = (ip) => fetch(proxyBaseUrl, {
    headers: { "X-Forwarded-For": ip },
  });

  assert.equal((await requestFrom("198.51.100.10")).status, 200);
  assert.equal((await requestFrom("198.51.100.11")).status, 200);
  assert.equal((await requestFrom("198.51.100.10")).status, 429);
});
