const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Writable } = require("node:stream");
const { Binary } = require("mongodb");
const { after, before, test } = require("node:test");
const { v2: cloudinary } = require("cloudinary");
const { createApp, createCloudinaryStorage, cleanupExpiredRooms } = require("../server/server");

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
const createCloudinaryStub = () => {
  const assets = new Map();
  const uploadedOptions = [];
  const cloudinaryStub = {
    url(publicId, options) {
      assert.equal(options.resource_type, "image");
      assert.equal(options.type, "private");
      assert.equal(options.sign_url, true);
      assert.equal(options.force_version, false);
      return `https://res.cloudinary.test/private/${encodeURIComponent(publicId)}.jpg?signature=stub`;
    },
    uploader: {
      upload_stream(options, callback) {
        const chunks = [];
        uploadedOptions.push({ ...options });
        return new Writable({
          write(chunk, encoding, done) {
            chunks.push(Buffer.from(chunk));
            done();
          },
          final(done) {
            const bytes = Buffer.concat(chunks);
            assets.set(options.public_id, bytes);
            callback(null, { public_id: options.public_id, bytes: bytes.length });
            done();
          },
        });
      },
      destroy(publicId, options, callback) {
        assets.delete(publicId);
        callback(null, { result: "ok" });
      },
    },
  };
  const fetchImpl = async (url) => {
    const encodedId = new URL(url).pathname.split("/").at(-1).slice(0, -4);
    const photo = assets.get(decodeURIComponent(encodedId));
    if (!photo) return new Response("Not found", { status: 404 });
    return new Response(photo, {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(photo.length),
      },
    });
  };
  return {
    assets,
    uploadedOptions,
    storage: createCloudinaryStorage(cloudinaryStub, fetchImpl),
  };
};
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

test("owner and invitee can poll and download the same complete strip through private Cloudinary storage", async (context) => {
  const cloudinaryStub = createCloudinaryStub();
  const testRooms = new MemoryRooms();
  const app = createApp({
    rooms: testRooms,
    storage: cloudinaryStub.storage,
    origins: ["https://photo.example"],
    rateLimitMax: 500,
    logger: { error() {}, info() {} },
  });
  const testServer = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve) => testServer.close(resolve)));
  await new Promise((resolve) => testServer.once("listening", resolve));
  const apiUrl = `http://127.0.0.1:${testServer.address().port}/api`;
  const roomId = randomUUID();
  const ownerPhotos = makePhotos(7);
  const partnerPhotos = makePhotos(8);
  const createResponse = await jsonRequest(`${apiUrl}/rooms`, {
    method: "POST",
    body: {
      roomId,
      ownerToken: tokens.owner,
      inviteToken: tokens.partner,
      photos: ownerPhotos,
      name: "Riley",
    },
  });
  assert.equal(createResponse.status, 201);

  const ownerInitialStatus = await jsonRequest(`${apiUrl}/rooms/${roomId}/status`, { token: tokens.owner });
  const initialStatus = await ownerInitialStatus.json();
  assert.equal(initialStatus.role, "owner");
  assert.equal(initialStatus.has_first_half, true);
  assert.equal(initialStatus.has_second_half, false);

  const partnerJoin = await jsonRequest(`${apiUrl}/rooms/${roomId}/status`, { token: tokens.partner });
  assert.equal(partnerJoin.status, 200);
  assert.equal((await partnerJoin.json()).role, "partner");
  const partnerInitialRoom = await jsonRequest(`${apiUrl}/rooms/${roomId}`, { token: tokens.partner });
  assert.equal((await partnerInitialRoom.json()).has_second_half, false);

  await new Promise((resolve) => setTimeout(resolve, 2));
  const partnerSave = await jsonRequest(`${apiUrl}/rooms/${roomId}/half`, {
    method: "PUT",
    token: tokens.partner,
    body: { photos: partnerPhotos, name: "Jamie" },
  });
  assert.equal(partnerSave.status, 200);
  const ownerPolledStatus = await jsonRequest(`${apiUrl}/rooms/${roomId}/status`, { token: tokens.owner });
  const polledStatus = await ownerPolledStatus.json();
  assert.notEqual(polledStatus.updated_at, initialStatus.updated_at);
  assert.equal(polledStatus.has_second_half, true);

  const loadCompleteStrip = async (token) => {
    const roomResponse = await jsonRequest(`${apiUrl}/rooms/${roomId}`, { token });
    const room = await roomResponse.json();
    const [first, second] = await Promise.all([
      jsonRequest(`${apiUrl}/rooms/${roomId}/photos/owner`, { token }),
      jsonRequest(`${apiUrl}/rooms/${roomId}/photos/partner`, { token }),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const [firstData, secondData] = await Promise.all([first.json(), second.json()]);
    return { room, photos: [...firstData.photos, ...secondData.photos] };
  };
  const [ownerStrip, partnerStrip] = await Promise.all([
    loadCompleteStrip(tokens.owner),
    loadCompleteStrip(tokens.partner),
  ]);
  assert.equal(ownerStrip.room.has_first_half, true);
  assert.equal(ownerStrip.room.has_second_half, true);
  assert.equal(partnerStrip.room.first_name, "Riley");
  assert.equal(partnerStrip.room.second_name, "Jamie");
  assert.equal(ownerStrip.photos.length, 8);
  assert.deepEqual(ownerStrip.photos, [...ownerPhotos, ...partnerPhotos]);
  assert.deepEqual(partnerStrip.photos, ownerStrip.photos);
  assert.equal(cloudinaryStub.assets.size, 8);
  assert.equal(cloudinaryStub.uploadedOptions.length, 8);
  assert.ok(cloudinaryStub.uploadedOptions.every((options) =>
    options.type === "private" && options.resource_type === "image" && options.overwrite === false
  ));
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

test("private Cloudinary photo URLs do not contain a false version segment", async () => {
  const expectedPhoto = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 0xff, 0xd9]);
  const requests = [];
  cloudinary.config({
    cloud_name: "test-cloud",
    api_key: "test-key",
    api_secret: "test-secret",
  });
  const storage = createCloudinaryStorage(cloudinary, async (url, options) => {
    requests.push({ url: new URL(url), options });
    return new Response(expectedPhoto, {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(expectedPhoto.length),
      },
    });
  });

  const photo = await storage.download("other-half/test-room/owner/1-test-photo");
  assert.deepEqual(photo, expectedPhoto);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url.pathname, /\/image\/private\/s--[^/]+--\/other-half\/test-room\/owner\/1-test-photo\.jpg$/);
  assert.doesNotMatch(requests[0].url.pathname, /\/vfalse\//);
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(requests[0].options.signal.aborted, false);
});

test("server errors are logged with a safe route and redacted request reference", async (context) => {
  const logs = [];
  const failingStorage = new MemoryPhotoStorage();
  const errorMessage = `Cloudinary request failed at https://api.cloudinary.example/image?api_key=secret token=${tokens.owner}`;
  const rooms = new MemoryRooms();
  const app = createApp({
    rooms,
    storage: failingStorage,
    origins: ["https://photo.example"],
    logger: { error: (...args) => logs.push(args), info() {} },
  });
  const errorServer = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve) => errorServer.close(resolve)));
  await new Promise((resolve) => errorServer.once("listening", resolve));
  const roomId = randomUUID();
  const created = await jsonRequest(`http://127.0.0.1:${errorServer.address().port}/api/rooms`, {
    method: "POST",
    body: {
      roomId,
      ownerToken: tokens.owner,
      inviteToken: tokens.partner,
      photos: makePhotos(6),
      name: "Riley",
    },
  });
  assert.equal(created.status, 201);
  failingStorage.download = async () => {
    throw new Error(errorMessage);
  };
  const photoResponse = await fetch(
    `http://127.0.0.1:${errorServer.address().port}/api/rooms/${roomId}/photos/owner`,
    {
      headers: {
        Authorization: `Bearer ${tokens.owner}`,
        Origin: "https://photo.example",
      },
    },
  );
  const body = await photoResponse.json();
  const requestId = photoResponse.headers.get("X-Request-Id");

  assert.equal(photoResponse.status, 500);
  assert.match(requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(photoResponse.headers.get("access-control-expose-headers"), "X-Request-Id");
  assert.equal(body.request_id, requestId);
  assert.equal(body.error, "The sharing service is having trouble right now. Please try again.");
  assert.equal(JSON.stringify(body).includes(tokens.owner), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "API request failed");
  assert.equal(logs[0][1].request_id, requestId);
  assert.equal(logs[0][1].method, "GET");
  assert.equal(logs[0][1].route, "/api/rooms/:roomId/photos/:role");
  const serializedLog = JSON.stringify(logs[0][1]);
  assert.equal(serializedLog.includes(roomId), false);
  assert.equal(serializedLog.includes(tokens.owner), false);
  assert.equal(serializedLog.includes("api.cloudinary.example"), false);
  assert.match(serializedLog, /Cloudinary request failed/);
});
