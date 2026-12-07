const poses = [
  { name: "Heart hands", tip: "First up: make a heart with your hands. Your person can mirror you!" },
  { name: "Send an air kiss", tip: "Now send a little kiss across the miles. Extra points for dramatic flair." },
  { name: "Cheek squish", tip: "Squish those cheeks. It’s scientifically impossible not to smile." },
  { name: "See you soon", tip: "One last wave, peace sign, or your very best see-you-soon face." },
];

const MAX_PHOTO_LENGTH = 400000;
const ROOM_STORAGE_PREFIX = "other-half:room:";
const LAST_ROOM_STORAGE_KEY = "other-half:last-room";
const video = document.querySelector("#camera-video");
const placeholder = document.querySelector("#camera-placeholder");
const captureButton = document.querySelector("#capture-button");
const uploadButton = document.querySelector("#upload-button");
const photoInput = document.querySelector("#photo-input");
const cameraSwitch = document.querySelector("#camera-switch");
const cameraStatus = document.querySelector("#camera-status");
const poseProgress = document.querySelector("#pose-progress");
const progressCount = document.querySelector("#progress-count");
const countdownDisplay = document.querySelector("#countdown");
const resultSection = document.querySelector("#result-section");
const roomNotice = document.querySelector("#room-notice");
const roomNoticeText = document.querySelector("#room-notice-text");
const roomNoticeAction = document.querySelector("#room-notice-action");
const backendStatus = document.querySelector("#backend-status");
const backendRetryButton = document.querySelector("#backend-retry-button");
const createSharedButton = document.querySelector("#create-shared-button");
const inviteButton = document.querySelector("#invite-button");
const retrySyncButton = document.querySelector("#retry-sync-button");
const downloadButton = document.querySelector("#download-button");
const shareStatus = document.querySelector("#share-status");
const photos = [];

let stream = null;
let facingMode = "user";
let currentPose = 0;
let countdownTimer = null;
let sharedSession = null;
let roomData = null;
let pollingTimer = null;
let pollInFlight = false;
let syncPending = false;
let isJoiningRoom = false;
let backendReady = false;
let backendWakePromise = null;
let pendingRoomActivation = false;
let pendingRoomIsInvite = false;
let savedRoomForRecovery = null;

const backendConfig = window.OTHER_HALF_BACKEND || {};
const configuredApiBaseUrl = String(backendConfig.apiBaseUrl || "").replace(/\/+$/, "");
const isLocalApi =
  /^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/api$/i.test(configuredApiBaseUrl) &&
  ["localhost", "127.0.0.1"].includes(window.location.hostname);
const backendConfigured =
  (/^https:\/\//i.test(configuredApiBaseUrl) || isLocalApi) &&
  !configuredApiBaseUrl.includes("YOUR-API");

const setStatus = (message) => {
  cameraStatus.textContent = message;
};

const setShareStatus = (message) => {
  shareStatus.textContent = message;
};

const setRoomNotice = (message) => {
  roomNoticeText.textContent = message;
  roomNotice.hidden = !message;
  roomNoticeAction.hidden = !message || !savedRoomForRecovery;
};

const setBackendStatus = (message, { canRetry = false, isReady = false } = {}) => {
  backendStatus.textContent = message;
  backendStatus.classList.toggle("is-ready", isReady);
  backendStatus.hidden = !message;
  backendRetryButton.hidden = !canRetry;
};

const requestBackendHealth = async () => {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 90000);
  try {
    const response = await fetch(`${configuredApiBaseUrl}/health`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Health check returned ${response.status}.`);
    const result = await response.json();
    if (result.status !== "ok") throw new Error("The sharing service is still starting.");
  } finally {
    window.clearTimeout(timeout);
  }
};

const wakeSharingService = async ({ force = false } = {}) => {
  if (!backendConfigured) {
    throw new Error("Online sharing needs a deployed Express API. Follow SHARING_SETUP.md and set backend-config.js first.");
  }
  if (backendReady) return;
  if (backendWakePromise) return backendWakePromise;

  const retryDelays = force ? [0] : [0, 4000];
  const attempt = (async () => {
    setBackendStatus(
      "Waking the sharing service. After a quiet spell, the first response can take a couple of minutes; your photos stay on this device while it starts.",
    );
    for (let index = 0; index < retryDelays.length; index += 1) {
      if (retryDelays[index]) {
        await new Promise((resolve) => window.setTimeout(resolve, retryDelays[index]));
      }
      try {
        await requestBackendHealth();
        backendReady = true;
        setBackendStatus("Sharing service is awake and ready.", {
          isReady: true,
        });
        return;
      } catch {
        if (index === retryDelays.length - 1) {
          setBackendStatus(
            "The sharing service hasn’t woken yet. It may still be starting—retry in a moment. Your photos remain on this device.",
            { canRetry: true },
          );
        }
      }
    }
    const error = new Error("The sharing service is still waking. Tap “retry connection” in a moment.");
    error.code = "BACKEND_WAKE_FAILED";
    throw error;
  })();
  backendWakePromise = attempt;
  try {
    await attempt;
  } finally {
    if (backendWakePromise === attempt) backendWakePromise = null;
  }
};

const readStoredRoom = (roomId, preferredRole = null) => {
  try {
    const roles = preferredRole ? [preferredRole] : ["owner", "partner"];
    for (const role of roles) {
      const stored = localStorage.getItem(`${ROOM_STORAGE_PREFIX}${roomId}:${role}`);
      if (stored) return JSON.parse(stored);
    }
    return null;
  } catch {
    return null;
  }
};

const clearStoredRoom = (roomId) => {
  try {
    ["owner", "partner"].forEach((role) => localStorage.removeItem(`${ROOM_STORAGE_PREFIX}${roomId}:${role}`));
    const storedLastRoom = localStorage.getItem(LAST_ROOM_STORAGE_KEY);
    let lastRoom = null;
    try {
      lastRoom = JSON.parse(storedLastRoom || "null");
    } catch {
      lastRoom = { roomId: storedLastRoom };
    }
    if (lastRoom?.roomId === roomId) localStorage.removeItem(LAST_ROOM_STORAGE_KEY);
  } catch {
    return;
  }
};

const storeRoomSession = () => {
  if (!sharedSession) return false;
  try {
    localStorage.setItem(
      `${ROOM_STORAGE_PREFIX}${sharedSession.roomId}:${sharedSession.role}`,
      JSON.stringify({
        roomId: sharedSession.roomId,
        token: sharedSession.token,
        role: sharedSession.role,
        inviteToken: sharedSession.inviteToken || null,
      }),
    );
    localStorage.setItem(
      LAST_ROOM_STORAGE_KEY,
      JSON.stringify({ roomId: sharedSession.roomId, role: sharedSession.role }),
    );
    return true;
  } catch {
    return false;
  }
};

const backendErrorMessage = (message, statusCode, requestId = "") => {
  if (message.includes("invalid or has expired")) {
    return "This invite is invalid or has expired. Ask your person to send a fresh one.";
  }
  if (message.includes("exactly four JPEG")) {
    return "One of those photos is too large to share. Try another image or retake that pose.";
  }
  if (message.includes("characters or fewer")) {
    return "Please shorten your name to 24 characters or fewer.";
  }
  if (statusCode === 404) {
    return "The sharing API endpoint was not found. Check the API URL in backend-config.js and follow SHARING_SETUP.md.";
  }
  if (statusCode === 401 || statusCode === 403 || statusCode === 429) {
    return statusCode === 429
      ? "There have been too many requests. Please wait a moment and try again."
      : "This private invite could not be verified. Ask your person to send a fresh link.";
  }
  if (statusCode >= 500) {
    const reference = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)
      ? ` Reference: ${requestId}.`
      : "";
    return `The sharing service is having trouble right now. Your photos are still on this device; please try again.${reference}`;
  }
  return "Couldn’t reach the shared strip. Check your connection and try again.";
};

const backendRequest = async (path, { method = "GET", token, body } = {}) => {
  if (!backendConfigured) {
    throw new Error("Online sharing needs a deployed Express API. Follow SHARING_SETUP.md and set backend-config.js first.");
  }
  await wakeSharingService();
  let response;
  try {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    response = await fetch(`${configuredApiBaseUrl}${path}`, {
      method,
      headers: {
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new Error("Couldn’t reach the sharing service. Check your connection and try again.");
  }

  const responseText = await response.text();
  let responseBody = null;
  if (responseText) {
    try {
      responseBody = JSON.parse(responseText);
    } catch {
      responseBody = null;
    }
  }
  if (!response.ok) {
    const message = String(responseBody?.error || responseBody?.message || "");
    const requestId = response.headers.get("X-Request-Id") || responseBody?.request_id || "";
    const error = new Error(backendErrorMessage(message, response.status, requestId));
    error.statusCode = response.status;
    throw error;
  }
  if (!responseBody || typeof responseBody !== "object") {
    throw new Error("The sharing service returned an unexpected response. Please try again.");
  }
  return responseBody;
};

const stopCamera = () => {
  if (!stream) return;
  stream.getTracks().forEach((track) => track.stop());
  stream = null;
  video.srcObject = null;
  video.classList.remove("is-mirrored");
  document.querySelector("#camera-label").textContent = "YOUR CAMERA";
};

const startCamera = async () => {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus("Camera access needs a secure connection. You can still choose photos from your device.");
    return false;
  }

  stopCamera();
  setStatus("Asking your camera to join…");
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 960 } },
    });
    video.srcObject = stream;
    await video.play();
    video.classList.toggle("is-mirrored", facingMode === "user");
    placeholder.hidden = true;
    captureButton.disabled = false;
    document.querySelector("#camera-label").textContent = "CAMERA READY";
    setStatus("Looking good. Take your time, or choose a photo instead.");
    return true;
  } catch (error) {
    captureButton.disabled = true;
    placeholder.hidden = false;
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      setStatus("Camera permission was declined. You can allow it in your browser settings or choose photos instead.");
    } else if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      setStatus("No camera found on this device. Choose photos from your device to make your strip.");
    } else {
      setStatus("Couldn’t open the camera. You can choose photos from your device instead.");
    }
    return false;
  }
};

const loadImage = (source) =>
  new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("That image could not be opened."));
    image.src = source;
  });

const compressImage = (image) => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  let scale = Math.min(800 / image.width, 600 / image.height, 1);
  const qualities = [0.76, 0.66, 0.56, 0.48];

  for (let attempt = 0; attempt < 5; attempt += 1) {
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of qualities) {
      const photo = canvas.toDataURL("image/jpeg", quality);
      if (photo.length <= MAX_PHOTO_LENGTH) return photo;
    }
    scale *= 0.78;
  }

  throw new Error("That image is too large to fit in the shared strip. Please choose another one.");
};

const updateProgress = () => {
  progressCount.textContent = `${photos.length} / ${poses.length}`;
  poseProgress.replaceChildren();
  const isShared = Boolean(sharedSession && roomData);
  const otherHalf = isShared
    ? sharedSession.role === "owner" ? roomData.second_half : roomData.first_half
    : null;
  const progressHeading = document.querySelector("#progress-heading");
  if (progressHeading) {
    progressHeading.textContent = isShared ? "ME + YOU" : "YOUR PHOTO STRIP";
  }

  poses.forEach((pose, index) => {
    const ownPhoto = photos[index];
    const otherPhoto = otherHalf?.[index];
    const shot = document.createElement("div");
    shot.className = `pose-progress-item${ownPhoto ? " is-done" : ""}${index === currentPose && photos.length < poses.length ? " is-current" : ""}${isShared ? " is-paired" : ""}`;
    if (isShared) {
      const poseLabel = document.createElement("span");
      poseLabel.className = "pose-progress-pose-label";
      poseLabel.textContent = `${String(index + 1).padStart(2, "0")} · ${pose.name}`;
      shot.append(poseLabel);
      const pair = document.createElement("div");
      pair.className = "pose-progress-pair";
      [
        { source: ownPhoto, name: "Me", isOwn: true },
        { source: otherPhoto, name: "You", isOwn: false },
      ].forEach(({ source, name, isOwn }) => {
        const frame = document.createElement("div");
        frame.className = `pose-progress-frame${source ? " has-photo" : " is-waiting"}`;
        if (source) {
          const thumbnail = document.createElement("img");
          thumbnail.src = source;
          thumbnail.alt = `${name}, ${pose.name.toLowerCase()} photo`;
          frame.append(thumbnail);
        } else {
          const waiting = document.createElement("span");
          waiting.textContent = isOwn ? "your pose" : "waiting";
          frame.append(waiting);
        }
        const nameTag = document.createElement("span");
        nameTag.className = "pose-progress-name";
        nameTag.textContent = name;
        frame.append(nameTag);
        pair.append(frame);
      });
      shot.append(pair);
    } else if (ownPhoto) {
      const thumbnail = document.createElement("img");
      thumbnail.src = ownPhoto;
      thumbnail.alt = `Your ${pose.name.toLowerCase()} photo`;
      shot.append(thumbnail);
    } else {
      const number = document.createElement("span");
      number.className = "progress-number";
      number.textContent = String(index + 1).padStart(2, "0");
      const label = document.createElement("span");
      label.className = "progress-label";
      label.textContent = pose.name;
      shot.append(number, label);
    }
    if (ownPhoto) {
      const retake = document.createElement("button");
      retake.type = "button";
      retake.className = "retake-shot";
      retake.textContent = "retake";
      retake.setAttribute("aria-label", `Retake ${pose.name.toLowerCase()} photo`);
      retake.addEventListener("click", () => retakeFrom(index));
      shot.append(retake);
    }
    poseProgress.append(shot);
  });

  document.querySelector("#pose-number").textContent = `POSE ${String(Math.min(currentPose + 1, poses.length)).padStart(2, "0")} / 04`;
  document.querySelector("#pose-name").textContent = poses[Math.min(currentPose, poses.length - 1)].name;
  document.querySelector("#pose-tip").textContent =
    photos.length === poses.length ? "Your little strip is all ready. Go on, have a look!" : poses[currentPose].tip;
};

const drawCameraPhoto = async () => {
  if (!video.videoWidth || !video.videoHeight) {
    setStatus("Camera is still getting ready. Try again in a moment.");
    return;
  }
  const canvas = document.createElement("canvas");
  const width = Math.min(video.videoWidth, 960);
  const scale = width / video.videoWidth;
  canvas.width = width;
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext("2d");
  if (facingMode === "user") {
    context.translate(canvas.width, 0);
    context.scale(-1, 1);
  }
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  await savePose(compressImage(canvas));
};

const savePose = async (image) => {
  photos[currentPose] = image;
  currentPose += 1;
  updateProgress();
  if (currentPose === poses.length) {
    stopCamera();
    setStatus(sharedSession ? "Saving your four poses to your shared strip…" : "Your four poses are ready!");
    await finishHalf();
    return;
  }
  setStatus(`Lovely! Pose ${currentPose} of ${poses.length} is in the strip.`);
};

const updateStripCaption = () => {
  const caption = document.querySelector("#strip-caption");
  const isShared = Boolean(sharedSession && roomData);
  const partnerName = isShared
    ? sharedSession.role === "owner"
      ? roomData.second_name || "YOUR PERSON"
      : roomData.first_name || "YOUR PERSON"
    : "YOUR OTHER HALF";
  caption.replaceChildren();
  caption.append(document.createTextNode(isShared ? "TWO CITIES, ONE STRIP " : "YOUR HALF, FROM HERE "));
  const heart = document.createElement("span");
  heart.textContent = "♡";
  caption.append(heart);
  document.querySelector("#strip-legend").hidden = !isShared;
  document.querySelector("#result-description").textContent = isShared
    ? roomData.second_half
      ? `${roomData.first_name || "Your person"} + ${roomData.second_name || "you"} — both halves, together.`
      : `${roomData.first_name || "Your half"} is ready. Your person’s photos will join as soon as they finish.`
    : isJoiningRoom
      ? "You’ve been invited to add your photos. Finish four poses to complete your shared strip."
      : "Make a private invite so your person can add their photos to your shared strip.";
  document.querySelector("#share-footnote").textContent = isShared
    ? `Your shared strip is private to the invite. It expires in 30 days. ${partnerName} can download the same paired photos.`
    : "Your photos stay on this device until you create a shared strip. Then only people with the private invite can view it.";
  downloadButton.firstChild.textContent = isShared ? "download our strip " : "download my strip ";
  document.querySelector("#result-note").textContent = isShared
    ? roomData.second_half
      ? "Your four poses, their four poses. One little keepsake."
      : "Your half is safe. The shared strip is ready when they are."
    : "Four poses. One tiny reminder that you’re close.";
  createSharedButton.hidden = isJoiningRoom || Boolean(sharedSession);
  inviteButton.hidden = sharedSession?.role !== "owner" || !sharedSession.inviteUrl;
  retrySyncButton.hidden = !syncPending;
};

const renderStrip = () => {
  const strip = document.querySelector("#strip-photos");
  strip.replaceChildren();

  const isShared = Boolean(sharedSession && roomData);
  const firstHalf = isShared
    ? roomData.first_half
    : photos.length === poses.length
      ? photos
      : null;
  const secondHalf = isShared ? roomData.second_half : null;

  poses.forEach((pose, index) => {
    const row = document.createElement("div");
    row.className = `strip-photo-pair${isShared ? "" : " strip-photo-pair--solo"}`;
    const sides = isShared ? [firstHalf, secondHalf] : [firstHalf];
    sides.forEach((half, sideIndex) => {
      const cell = document.createElement("div");
      cell.className = "strip-person-frame";
      const source = half?.[index];
      if (source) {
        const image = document.createElement("img");
        image.src = source;
        image.alt = `Pose ${index + 1}, ${pose.name}${sideIndex ? `, ${roomData.second_name || "your person"}` : `, ${roomData?.first_name || "you"}`}`;
        cell.append(image);
      } else {
        cell.classList.add("strip-person-frame--waiting");
        const waiting = document.createElement("span");
        waiting.textContent = isShared ? "your person is still posing ♡" : "your pose goes here";
        cell.append(waiting);
      }
      row.append(cell);
    });
    const number = document.createElement("span");
    number.className = "strip-photo-number";
    number.textContent = `0${index + 1}`;
    row.append(number);
    strip.append(row);
  });

  if (isShared) {
    const names = document.querySelector("#strip-legend");
    names.replaceChildren();
    const first = document.createElement("span");
    first.textContent = roomData.first_name || "YOU";
    const second = document.createElement("span");
    second.textContent = roomData.second_name || "YOUR PERSON";
    names.append(first, second);
  }
  updateStripCaption();
  resultSection.hidden = false;
  updateSharingControls();
};

const updateSharingControls = () => {
  const isSharedOwner = sharedSession?.role === "owner";
  createSharedButton.hidden = isJoiningRoom || Boolean(sharedSession);
  inviteButton.hidden = !isSharedOwner || !sharedSession.inviteUrl;
  retrySyncButton.hidden = !syncPending;
};

const showResults = () => {
  renderStrip();
  resultSection.scrollIntoView({ behavior: "smooth", block: "start" });
};

const updateRoomData = (data) => {
  if (data.room_id !== sharedSession.roomId || data.role !== sharedSession.role) {
    throw new Error("This private invite could not be verified. Ask your person for a fresh link.");
  }
  roomData = data;
  if (resultSection && !resultSection.hidden) renderStrip();
};

const fetchRoomHalf = async (role) => {
  const result = await backendRequest(
    `/rooms/${encodeURIComponent(sharedSession.roomId)}/photos/${role}`,
    { token: sharedSession.token },
  );
  return result.photos;
};

const loadRoomData = async () => {
  const data = await backendRequest(`/rooms/${encodeURIComponent(sharedSession.roomId)}`, {
    token: sharedSession.token,
  });
  const [firstHalf, secondHalf] = await Promise.all([
    data.has_first_half ? fetchRoomHalf("owner") : null,
    data.has_second_half ? fetchRoomHalf("partner") : null,
  ]);
  data.first_half = firstHalf;
  data.second_half = secondHalf;
  updateRoomData(data);
  updateProgress();
  return data;
};

const startRoomPolling = () => {
  if (pollingTimer) window.clearInterval(pollingTimer);
  pollingTimer = window.setInterval(async () => {
    if (pollInFlight || document.visibilityState === "hidden" || !sharedSession) return;
    pollInFlight = true;
    try {
      const status = await backendRequest(`/rooms/${encodeURIComponent(sharedSession.roomId)}/status`, {
        token: sharedSession.token,
      });
      if (!roomData || status.updated_at !== roomData.updated_at) {
        const data = await loadRoomData();
        if (resultSection && !resultSection.hidden) renderStrip();
        if (data.second_half) {
          setShareStatus("Both halves are together. You can download the same strip from either device.");
        }
      }
    } catch (error) {
      setShareStatus(error.message);
      if (error.message.includes("expired")) {
        window.clearInterval(pollingTimer);
        pollingTimer = null;
      }
    } finally {
      pollInFlight = false;
    }
  }, 60000);
};

const createRandomToken = () => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const inviteUrlFor = (roomId, token) => {
  const url = new URL(window.location.href);
  url.search = "";
  url.searchParams.set("room", roomId);
  url.hash = `key=${encodeURIComponent(token)}`;
  return url.toString();
};

const applyNameAndRole = () => {
  const participantName =
    sharedSession.role === "owner" ? roomData.first_name : roomData.second_name;
  document.querySelector("#your-name").value =
    participantName && !["you", "your person"].includes(participantName.toLowerCase())
      ? participantName
      : "";
};

const activateRoom = async ({ isInvite }) => {
  const status = await backendRequest(`/rooms/${encodeURIComponent(sharedSession.roomId)}/status`, {
    token: sharedSession.token,
  });
  sharedSession.role = status.role;
  if (!["owner", "partner"].includes(sharedSession.role)) {
    throw new Error("This private invite could not be verified. Ask your person for a fresh link.");
  }
  if (sharedSession.role === "owner" && sharedSession.inviteToken) {
    sharedSession.inviteUrl = inviteUrlFor(sharedSession.roomId, sharedSession.inviteToken);
  }
  if (!storeRoomSession()) {
    throw new Error("This browser could not save the private invite. Check its storage settings and reopen the invite.");
  }

  const data = await loadRoomData();
  photos.splice(0, photos.length, ...(sharedSession.role === "owner" ? data.first_half : data.second_half || []));
  currentPose = photos.length;
  isJoiningRoom = sharedSession.role === "partner";
  applyNameAndRole();
  updateProgress();
  if (window.location.search || window.location.hash) {
    window.history.replaceState(null, "", window.location.pathname);
  }

  if (photos.length === poses.length) {
    showResults();
    setStatus("Your half is saved in the shared strip.");
  } else {
    setStatus(isInvite ? "Your person made their half. Add four poses to finish your shared strip." : "Continue your four poses whenever you’re ready.");
  }
  if (isInvite && sharedSession.role === "partner") {
    document.querySelector("#hero-title").innerHTML = "Your half<br />is waiting<span class=\"period\">.</span>";
    document.querySelector(".hero-intro").textContent =
      "Someone made their half and thought of you. Follow the same four little poses, make yours from wherever you are, and see your shared strip come together.";
    document.querySelector("#start-button").innerHTML = 'make my half <span aria-hidden="true">♡</span>';
    document.querySelector("#booth-title").innerHTML = "Add your<br />four poses.";
  }
  startRoomPolling();
  pendingRoomActivation = false;
  savedRoomForRecovery = null;
  setBackendStatus("Sharing service is awake and ready.", { isReady: true });
};

const initializeRoom = async () => {
  const url = new URL(window.location.href);
  const urlRoomId = url.searchParams.get("room");
  isJoiningRoom = Boolean(urlRoomId);
  updateSharingControls();
  const keyMatch = url.hash.match(/(?:^#|&)key=([0-9a-f]{64})(?:&|$)/i);
  const lastSession = (() => {
    try {
      const stored = localStorage.getItem(LAST_ROOM_STORAGE_KEY);
      if (!stored) return null;
      try {
        return JSON.parse(stored);
      } catch {
        return { roomId: stored, role: null };
      }
    } catch {
      return null;
    }
  })();
  const roomId = urlRoomId || lastSession?.roomId;
  if (!roomId) return;
  if (!/^[0-9a-f-]{36}$/i.test(roomId)) {
    if (urlRoomId) {
      setRoomNotice("This invite link doesn’t look right. Ask your person to send it again.");
    } else {
      clearStoredRoom(roomId);
      setRoomNotice("Your saved shared strip couldn’t be restored. You can start a fresh strip whenever you’re ready.");
    }
    return;
  }
  if (!backendConfigured) {
    setRoomNotice("This private invite needs the sharing API set up first. Follow SHARING_SETUP.md, then open the invite again.");
    return;
  }

  const storedSession = readStoredRoom(roomId, urlRoomId ? null : lastSession?.role);
  const token = keyMatch?.[1] || storedSession?.token;
  if (!token || !/^[0-9a-f]{64}$/i.test(token)) {
    if (urlRoomId) {
      setRoomNotice("This private invite is missing its key. Ask your person to send the invite link again.");
    } else {
      clearStoredRoom(roomId);
      setRoomNotice("Your saved shared strip couldn’t be restored. You can start a fresh strip whenever you’re ready.");
    }
    return;
  }

  sharedSession = {
    roomId,
    token: token.toLowerCase(),
    role: storedSession?.role || null,
    inviteToken: storedSession?.inviteToken || null,
  };
  pendingRoomActivation = true;
  pendingRoomIsInvite = Boolean(urlRoomId);
  try {
    await activateRoom({ isInvite: Boolean(urlRoomId) });
    setRoomNotice("");
  } catch (error) {
    if (urlRoomId) {
      setShareStatus(error.message);
      setRoomNotice(error.message);
    } else if (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 410) {
      clearStoredRoom(roomId);
      setRoomNotice("Your saved shared strip has expired or is no longer available. You can start a fresh strip whenever you’re ready.");
    } else {
      savedRoomForRecovery = { roomId, role: storedSession?.role };
      setRoomNotice(`We couldn’t reconnect to your saved shared strip. You can still start a fresh strip. ${error.message}`);
    }
    if (error.code !== "BACKEND_WAKE_FAILED") {
      pendingRoomActivation = false;
      sharedSession = null;
      if (urlRoomId && (url.hash || url.search)) {
        window.history.replaceState(null, "", window.location.pathname);
      }
    }
  }
};

const forgetSavedRoom = () => {
  if (!savedRoomForRecovery) return;
  clearStoredRoom(savedRoomForRecovery.roomId);
  savedRoomForRecovery = null;
  pendingRoomActivation = false;
  sharedSession = null;
  roomData = null;
  isJoiningRoom = false;
  if (pollingTimer) window.clearInterval(pollingTimer);
  pollingTimer = null;
  setRoomNotice("");
  setShareStatus("");
  updateSharingControls();
};

const retryBackendConnection = async () => {
  backendRetryButton.disabled = true;
  try {
    await wakeSharingService({ force: true });
    if (pendingRoomActivation && sharedSession) {
      await activateRoom({ isInvite: pendingRoomIsInvite });
      setRoomNotice("");
      setShareStatus("");
    }
  } catch (error) {
    setShareStatus(error.message);
    if (pendingRoomActivation) setRoomNotice(error.message);
  } finally {
    backendRetryButton.disabled = false;
  }
};

const createSharedRoom = async () => {
  if (photos.length !== poses.length) {
    setShareStatus("Finish all four poses before creating your shared strip.");
    return;
  }
  if (!backendConfigured) {
    setShareStatus("Online sharing needs a deployed Express API. Follow SHARING_SETUP.md and set backend-config.js first.");
    return;
  }
  if (!window.isSecureContext || !crypto?.getRandomValues) {
    setShareStatus("Private invite links need this site to run on HTTPS.");
    return;
  }

  createSharedButton.disabled = true;
  setShareStatus("Creating your private room and saving your half…");
  const roomId = crypto.randomUUID();
  const ownerToken = createRandomToken();
  const inviteToken = createRandomToken();
  const name = document.querySelector("#your-name").value.trim();
  try {
    const status = await backendRequest("/rooms", {
      method: "POST",
      body: {
        roomId,
        ownerToken,
        inviteToken,
        photos,
        name,
      },
    });
    sharedSession = {
      roomId,
      token: ownerToken,
      inviteToken,
      role: "owner",
      inviteUrl: inviteUrlFor(roomId, inviteToken),
    };
    roomData = {
      ...status,
      first_half: [...photos],
      second_half: null,
    };
    if (!storeRoomSession()) {
      setShareStatus("Your room was created, but this browser cannot save your owner key. Copy your invite now and keep this page open.");
    } else {
      setShareStatus("Your private shared strip is ready. Copy the invite for your person.");
    }
    renderStrip();
    startRoomPolling();
  } catch (error) {
    setShareStatus(error.message);
  } finally {
    createSharedButton.disabled = false;
    updateSharingControls();
  }
};

const finishHalf = async () => {
  if (!sharedSession) {
    syncPending = false;
    showResults();
    return;
  }

  syncPending = true;
  showResults();
  await retrySharedSync();
};

const retrySharedSync = async () => {
  if (!sharedSession || photos.length !== poses.length) {
    setShareStatus("Finish all four poses before syncing this half.");
    return;
  }
  retrySyncButton.disabled = true;
  setShareStatus("Saving your four poses to the shared strip…");
  try {
    const status = await backendRequest(`/rooms/${encodeURIComponent(sharedSession.roomId)}/half`, {
      method: "PUT",
      token: sharedSession.token,
      body: {
        photos,
        name: document.querySelector("#your-name").value.trim(),
      },
    });
    updateRoomData(await loadRoomData());
    syncPending = false;
    storeRoomSession();
    renderStrip();
    setShareStatus(
      status.has_second_half
        ? "Both halves are together. You can download the same strip from either device."
        : "Your half is saved. The strip will join both halves when your person finishes.",
    );
  } catch (error) {
    syncPending = true;
    setShareStatus(error.message);
  } finally {
    retrySyncButton.disabled = false;
    updateSharingControls();
  }
};

const retakeFrom = async (index) => {
  photos.splice(index);
  currentPose = index;
  syncPending = Boolean(sharedSession);
  resultSection.hidden = true;
  updateProgress();
  document.querySelector("#booth-section").scrollIntoView({ behavior: "smooth", block: "start" });
  await startCamera();
};

const resetBooth = async () => {
  photos.splice(0, photos.length);
  currentPose = 0;
  syncPending = Boolean(sharedSession);
  resultSection.hidden = true;
  updateProgress();
  setStatus("Starting a fresh strip. You’ve got this!");
  document.querySelector("#booth-section").scrollIntoView({ behavior: "smooth", block: "start" });
  await startCamera();
};

const drawCover = (context, image, x, y, width, height) => {
  const imageRatio = image.width / image.height;
  const frameRatio = width / height;
  let cropX = 0;
  let cropY = 0;
  let cropWidth = image.width;
  let cropHeight = image.height;
  if (imageRatio > frameRatio) {
    cropWidth = image.height * frameRatio;
    cropX = (image.width - cropWidth) / 2;
  } else {
    cropHeight = image.width / frameRatio;
    cropY = (image.height - cropHeight) / 2;
  }
  context.drawImage(image, cropX, cropY, cropWidth, cropHeight, x, y, width, height);
};

const createStripImage = async () => {
  const width = 1000;
  const margin = 52;
  const frameWidth = width - margin * 2;
  const frameHeight = 340;
  const gap = 16;
  const columnGap = 8;
  const captionHeight = 120;
  const isShared = Boolean(sharedSession && roomData);
  const firstHalf = isShared ? roomData.first_half : photos;
  const secondHalf = isShared ? roomData.second_half : null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = margin + poses.length * frameHeight + (poses.length - 1) * gap + captionHeight + margin;
  const context = canvas.getContext("2d");
  context.fillStyle = "#fffdf8";
  context.fillRect(0, 0, canvas.width, canvas.height);

  if (isShared) {
    context.fillStyle = "#625b51";
    context.font = "700 20px 'DM Sans', sans-serif";
    context.fillText(roomData.first_name || "YOU", margin, 37);
    context.fillText(roomData.second_name || "YOUR PERSON", margin + frameWidth / 2 + columnGap, 37);
  }

  for (let index = 0; index < poses.length; index += 1) {
    const y = margin + index * (frameHeight + gap);
    const firstImage = firstHalf?.[index] ? await loadImage(firstHalf[index]) : null;
    const secondImage = secondHalf?.[index] ? await loadImage(secondHalf[index]) : null;
    const columnWidth = isShared ? (frameWidth - columnGap) / 2 : frameWidth;
    const sides = isShared
      ? [
          { image: firstImage, x: margin },
          { image: secondImage, x: margin + columnWidth + columnGap },
        ]
      : [{ image: firstImage, x: margin }];

    sides.forEach(({ image, x }, sideIndex) => {
      if (image) {
        drawCover(context, image, x, y, columnWidth, frameHeight);
      } else {
        context.fillStyle = "#ece6da";
        context.fillRect(x, y, columnWidth, frameHeight);
        context.fillStyle = "#817c72";
        context.font = "600 21px 'DM Sans', sans-serif";
        const text = isShared ? "their half is still on its way" : "add this pose to finish your strip";
        const textWidth = context.measureText(text).width;
        context.fillText(text, x + Math.max(16, (columnWidth - textWidth) / 2), y + frameHeight / 2);
      }
      context.fillStyle = "rgba(35, 33, 30, 0.75)";
      context.fillRect(x + 12, y + 12, 48, 34);
      context.fillStyle = "#fffdf8";
      context.font = "600 18px 'DM Sans', sans-serif";
      context.fillText(`0${index + 1}`, x + 23, y + 35);
      if (isShared && sideIndex === 0) {
        context.fillStyle = "rgba(35, 33, 30, 0.5)";
        context.fillRect(x + columnWidth - 68, y + 12, 56, 24);
        context.fillStyle = "#fffdf8";
        context.font = "600 12px 'DM Sans', sans-serif";
        context.fillText("POSE", x + columnWidth - 56, y + 29);
      }
    });
  }

  context.fillStyle = "#24221f";
  context.font = "700 32px 'Space Grotesk', sans-serif";
  context.fillText(isShared ? "TWO CITIES, ONE STRIP" : "YOUR HALF, FROM HERE", margin, canvas.height - 65);
  context.fillStyle = "#c86c66";
  context.font = "700 38px sans-serif";
  context.fillText("♡", width - margin - 36, canvas.height - 61);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
};

const downloadStrip = async () => {
  downloadButton.disabled = true;
  setShareStatus("Putting your strip together…");
  try {
    if (sharedSession) updateRoomData(await loadRoomData());
    const blob = await createStripImage();
    if (!blob) throw new Error("The photo strip could not be created.");
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = sharedSession ? "our-other-half-photo-strip.png" : "other-half-photo-strip.png";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setShareStatus("Your photo strip is downloaded. Keep it somewhere sweet.");
  } catch (error) {
    setShareStatus(error.message || "Couldn’t create your strip. Please try again.");
  } finally {
    downloadButton.disabled = false;
  }
};

const copyInvite = async () => {
  if (!sharedSession?.inviteUrl) {
    setShareStatus("Create your shared strip first to make a private invite.");
    return;
  }
  const message = `I made my half of a little photo strip for us. Make yours too, wherever you are: ${sharedSession.inviteUrl}`;
  try {
    if (navigator.share) {
      await navigator.share({ title: "Make your half", text: message, url: sharedSession.inviteUrl });
      setShareStatus("Invite shared. Your person can add their four photos from anywhere.");
      return;
    }
    await navigator.clipboard.writeText(message);
    setShareStatus("Invite copied. Send it to your person when you’re ready.");
  } catch (error) {
    if (error.name === "AbortError") return;
    try {
      const input = document.createElement("textarea");
      input.value = message;
      input.setAttribute("readonly", "");
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.append(input);
      input.select();
      const copied = document.execCommand("copy");
      input.remove();
      setShareStatus(copied
        ? "Invite copied. Send it to your person when you’re ready."
        : "Couldn’t copy the invite. Please copy the invite link from the browser address bar.");
    } catch {
      setShareStatus("Couldn’t copy the invite. Please copy the invite link from the browser address bar.");
    }
  }
};

document.querySelector("#start-button").addEventListener("click", async () => {
  document.querySelector("#booth-section").scrollIntoView({ behavior: "smooth", block: "start" });
  await startCamera();
});

captureButton.addEventListener("click", async () => {
  if (!stream) {
    setStatus("Start your camera first, or choose a photo from your device.");
    return;
  }
  captureButton.disabled = true;
  const seconds = Number(document.querySelector("#timer-select").value);
  for (let second = seconds; second > 0; second -= 1) {
    countdownDisplay.textContent = String(second);
    await new Promise((resolve) => {
      countdownTimer = window.setTimeout(resolve, 1000);
    });
  }
  countdownDisplay.textContent = "";
  countdownTimer = null;
  await drawCameraPhoto();
  if (stream) captureButton.disabled = false;
});

uploadButton.addEventListener("click", () => photoInput.click());
photoInput.addEventListener("change", async () => {
  const file = photoInput.files?.[0];
  photoInput.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    setStatus("Please choose an image file for your photo strip.");
    return;
  }
  try {
    const imageUrl = URL.createObjectURL(file);
    try {
      const image = await loadImage(imageUrl);
      await savePose(compressImage(image));
    } finally {
      URL.revokeObjectURL(imageUrl);
    }
  } catch (error) {
    setStatus(error.message || "That photo could not be opened. Please choose another one.");
  }
});

cameraSwitch.addEventListener("click", async () => {
  facingMode = facingMode === "user" ? "environment" : "user";
  if (stream) await startCamera();
});

document.querySelector("#your-name").addEventListener("input", () => {
  if (roomData && !resultSection.hidden) renderStrip();
});
downloadButton.addEventListener("click", downloadStrip);
inviteButton.addEventListener("click", copyInvite);
backendRetryButton.addEventListener("click", retryBackendConnection);
roomNoticeAction.addEventListener("click", forgetSavedRoom);
createSharedButton.addEventListener("click", createSharedRoom);
retrySyncButton.addEventListener("click", retrySharedSync);
document.querySelector("#retake-button").addEventListener("click", resetBooth);

document.querySelector("#timer-select").addEventListener("change", () => {
  const timer = document.querySelector("#timer-select").value;
  setStatus(timer === "0" ? "Timer off. Take your time." : `${timer}-second timer set. Pose when you’re ready!`);
});

document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !sharedSession || pendingRoomActivation || pollInFlight) return;
  pollInFlight = true;
  try {
    const status = await backendRequest(`/rooms/${encodeURIComponent(sharedSession.roomId)}/status`, {
      token: sharedSession.token,
    });
    if (!roomData || status.updated_at !== roomData.updated_at) updateRoomData(await loadRoomData());
  } catch (error) {
    setShareStatus(error.message);
  } finally {
    pollInFlight = false;
  }
});

updateProgress();
updateSharingControls();
void wakeSharingService().catch(() => {});
initializeRoom();
