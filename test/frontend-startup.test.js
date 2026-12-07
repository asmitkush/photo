const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const script = readFile(join(__dirname, "..", "script.js"), "utf8");
const jsonResponse = (body) => ({
  ok: true,
  status: 200,
  async json() {
    return body;
  },
  async text() {
    return JSON.stringify(body);
  },
});

class FakeElement {
  constructor() {
    this.hidden = false;
    this.listeners = new Map();
    this.children = [];
    this.firstChild = { textContent: "" };
    this.classList = { toggle() {}, add() {}, remove() {} };
  }

  addEventListener(name, callback) {
    this.listeners.set(name, callback);
  }

  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  setAttribute() {}
  scrollIntoView() {}
}

const startFrontend = async ({ stored = [], roomStatusCode = null, sharedRoomFlow = null } = {}) => {
  const elements = new Map();
  const storage = new Map(stored);
  const intervals = [];
  const document = {
    visibilityState: "visible",
    body: new FakeElement(),
    querySelector(selector) {
      if (!elements.has(selector)) {
        const element = new FakeElement();
        element.hidden = ["#room-notice", "#room-notice-action", "#backend-retry-button", "#result-section"].includes(selector);
        elements.set(selector, element);
      }
      return elements.get(selector);
    },
    createElement() {
      return new FakeElement();
    },
    createTextNode(text) {
      return { textContent: text };
    },
    addEventListener() {},
  };
  const fetch = async (url) => {
    if (url.endsWith("/health")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { status: "ok" };
        },
      };
    }
    if (sharedRoomFlow) {
      const requestUrl = new URL(url);
      if (requestUrl.pathname.endsWith("/status")) {
        sharedRoomFlow.statusRequests += 1;
        const hasPartner = sharedRoomFlow.statusRequests > 1;
        return jsonResponse({
          room_id: sharedRoomFlow.roomId,
          role: sharedRoomFlow.role,
          first_name: "Riley",
          second_name: hasPartner ? "Jamie" : null,
          has_first_half: true,
          has_second_half: hasPartner,
          updated_at: hasPartner ? "2026-12-07T10:01:00.000Z" : "2026-12-07T10:00:00.000Z",
          expires_at: "2027-01-06T10:00:00.000Z",
        });
      }
      if (requestUrl.pathname.endsWith(`/rooms/${sharedRoomFlow.roomId}`)) {
        const hasPartner = sharedRoomFlow.statusRequests > 1;
        return jsonResponse({
          room_id: sharedRoomFlow.roomId,
          role: sharedRoomFlow.role,
          first_name: "Riley",
          second_name: hasPartner ? "Jamie" : null,
          has_first_half: true,
          has_second_half: hasPartner,
          updated_at: hasPartner ? "2026-12-07T10:01:00.000Z" : "2026-12-07T10:00:00.000Z",
          expires_at: "2027-01-06T10:00:00.000Z",
        });
      }
      if (requestUrl.pathname.endsWith("/photos/owner")) {
        return jsonResponse({ photos: sharedRoomFlow.ownerPhotos });
      }
      if (requestUrl.pathname.endsWith("/photos/partner")) {
        return jsonResponse({ photos: sharedRoomFlow.partnerPhotos });
      }
    }
    if (roomStatusCode) {
      return {
        ok: false,
        status: roomStatusCode,
        headers: {
          get(name) {
            return name === "X-Request-Id" ? "123e4567-e89b-42d3-a456-426614174000" : null;
          },
        },
        async text() {
          return JSON.stringify({ error: "The sharing service is having trouble right now. Please try again." });
        },
      };
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const window = {
    OTHER_HALF_BACKEND: { apiBaseUrl: "https://api.example/api" },
    location: {
      href: "https://photo.example/",
      pathname: "/",
      search: "",
      hash: "",
      hostname: "photo.example",
    },
    history: { replaceState() {} },
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
    setInterval(callback) {
      intervals.push(callback);
      return intervals.length;
    },
    clearInterval() {},
    isSecureContext: true,
  };
  const localStorage = {
    getItem(key) {
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
      storage.set(key, String(value));
    },
    removeItem(key) {
      storage.delete(key);
    },
  };
  const context = {
    window,
    document,
    localStorage,
    fetch,
    URL,
    AbortController,
    crypto: { getRandomValues() {}, randomUUID() { return "test-room"; } },
    navigator: {},
    console,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(await script, context, { filename: "script.js" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { elements, storage, intervals };
};

test("first-time homepage startup without a saved room shows no room error", async () => {
  const { elements } = await startFrontend();

  assert.equal(elements.get("#room-notice").hidden, true);
  assert.equal(elements.get("#create-shared-button").hidden, false);
});

test("a failed saved-room restore on homepage is recoverable without blocking a fresh strip", async () => {
  const roomId = "123e4567-e89b-42d3-a456-426614174000";
  const { elements, storage } = await startFrontend({
    stored: [
      ["other-half:last-room", JSON.stringify({ roomId, role: "owner" })],
      [`other-half:room:${roomId}:owner`, JSON.stringify({ roomId, token: "a".repeat(64), role: "owner" })],
    ],
    roomStatusCode: 500,
  });

  assert.equal(elements.get("#room-notice").hidden, false);
  assert.match(elements.get("#room-notice-text").textContent, /You can still start a fresh strip/);
  assert.match(elements.get("#room-notice-text").textContent, /123e4567-e89b-42d3-a456-426614174000/);
  assert.equal(elements.get("#room-notice-action").hidden, false);
  assert.equal(elements.get("#create-shared-button").hidden, false);
  elements.get("#room-notice-action").listeners.get("click")();

  assert.equal(elements.get("#room-notice").hidden, true);
  assert.equal(elements.get("#create-shared-button").hidden, false);
  assert.equal(storage.has("other-half:last-room"), false);
  assert.equal(storage.has(`other-half:room:${roomId}:owner`), false);
});

test("an expired saved room is cleared automatically and leaves the fresh-strip action available", async () => {
  const roomId = "123e4567-e89b-42d3-a456-426614174000";
  const { elements, storage } = await startFrontend({
    stored: [
      ["other-half:last-room", JSON.stringify({ roomId, role: "owner" })],
      [`other-half:room:${roomId}:owner`, JSON.stringify({ roomId, token: "a".repeat(64), role: "owner" })],
    ],
    roomStatusCode: 410,
  });

  assert.match(elements.get("#room-notice-text").textContent, /expired or is no longer available/);
  assert.equal(elements.get("#room-notice-action").hidden, true);
  assert.equal(elements.get("#create-shared-button").hidden, false);
  assert.equal(storage.has("other-half:last-room"), false);
  assert.equal(storage.has(`other-half:room:${roomId}:owner`), false);
});

test("the pose-taking preview shows the other person's matching photos when the shared room updates", async () => {
  const roomId = "123e4567-e89b-42d3-a456-426614174000";
  const ownerPhotos = Array.from({ length: 4 }, (_, index) => `data:image/jpeg;base64,owner-${index}`);
  const partnerPhotos = Array.from({ length: 4 }, (_, index) => `data:image/jpeg;base64,partner-${index}`);
  const { elements, intervals } = await startFrontend({
    stored: [
      ["other-half:last-room", JSON.stringify({ roomId, role: "owner" })],
      [`other-half:room:${roomId}:owner`, JSON.stringify({
        roomId,
        token: "a".repeat(64),
        role: "owner",
        inviteToken: "b".repeat(64),
      })],
    ],
    sharedRoomFlow: {
      roomId,
      role: "owner",
      ownerPhotos,
      partnerPhotos,
      statusRequests: 0,
    },
  });

  const progress = elements.get("#pose-progress");
  assert.equal(
    elements.get("#progress-heading").textContent,
    "ME + YOU",
    `startup notice: ${elements.get("#room-notice-text").textContent}`,
  );
  assert.equal(progress.children.length, 4);
  assert.equal(progress.children[0].children[0].textContent, "01 · Heart hands");
  const firstPosePair = progress.children[0].children[1];
  assert.equal(firstPosePair.children[0].children[0].src, ownerPhotos[0]);
  assert.equal(firstPosePair.children[0].children[1].textContent, "Me");
  assert.equal(firstPosePair.children[1].children[0].textContent, "waiting");
  assert.equal(firstPosePair.children[1].children[1].textContent, "You");
  assert.equal(progress.children[0].children[2].className, "retake-shot");

  assert.equal(intervals.length, 1, `startup notice: ${elements.get("#room-notice-text").textContent}`);
  await intervals[0]();

  const updatedFirstPosePair = progress.children[0].children[1];
  assert.equal(updatedFirstPosePair.children[0].children[0].src, ownerPhotos[0]);
  assert.equal(updatedFirstPosePair.children[1].children[0].src, partnerPhotos[0]);
  assert.equal(updatedFirstPosePair.children[1].children[1].textContent, "You");
  assert.equal(progress.children[0].children[2].className, "retake-shot");
});

test("the invited partner sees the owner's matching poses beside their own capture slots", async () => {
  const roomId = "123e4567-e89b-42d3-a456-426614174000";
  const ownerPhotos = Array.from({ length: 4 }, (_, index) => `data:image/jpeg;base64,owner-${index}`);
  const partnerPhotos = Array.from({ length: 4 }, (_, index) => `data:image/jpeg;base64,partner-${index}`);
  const { elements } = await startFrontend({
    stored: [
      ["other-half:last-room", JSON.stringify({ roomId, role: "partner" })],
      [`other-half:room:${roomId}:partner`, JSON.stringify({
        roomId,
        token: "b".repeat(64),
        role: "partner",
      })],
    ],
    sharedRoomFlow: {
      roomId,
      role: "partner",
      ownerPhotos,
      partnerPhotos,
      statusRequests: 0,
    },
  });

  assert.equal(elements.get("#progress-heading").textContent, "ME + YOU");
  const firstPosePair = elements.get("#pose-progress").children[0].children[1];
  assert.equal(firstPosePair.children[0].children[0].textContent, "your pose");
  assert.equal(firstPosePair.children[0].children[1].textContent, "Me");
  assert.equal(firstPosePair.children[1].children[0].src, ownerPhotos[0]);
  assert.equal(firstPosePair.children[1].children[1].textContent, "You");
});
