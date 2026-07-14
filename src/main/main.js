const { app, BrowserWindow, desktopCapturer, ipcMain, protocol, session } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const ffmpeg = require("fluent-ffmpeg");
const { fork } = require("child_process");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "memo",
    privileges: { stream: true, supportFetchAPI: false, standard: false, secure: true },
  },
]);

let mainWindow;
let recordingsDir;
let transcriptionDir;
let recordingRecoveryDir;
let transcriptionStatePath;
let transcriptionState = {};
let transcriptionWorkerRunning = false;
let transcriptionWorkerScheduled = false;
let recordingActive = false;
const sessionTranscriptionQueues = new Map();
const TRANSCRIPTION_TIMEOUT_MS = 5 * 60 * 1000;

function getRecordingsDir() {
  return path.join(app.getPath("userData"), "VoiceMemos");
}

function getTranscriptionDir() {
  return path.join(app.getPath("userData"), "Transcriptions");
}

function getRecordingRecoveryDir() {
  return path.join(app.getPath("userData"), "RecordingRecovery");
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sanitizeFilenamePart(value) {
  return String(value || "")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "")
    .slice(0, 80);
}

function buildRecordingFilename(dt, customName, prefix = "") {
  const safeName = sanitizeFilenamePart(customName);
  const namePrefix = safeName ? `${safeName}-` : prefix;
  return `${namePrefix}${dt}.mp3`;
}

function getFfmpegPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "ffmpeg", "ffmpeg.exe");
  }
  const isWin = process.platform === "win32";
  const ffmpegName = isWin ? "ffmpeg.exe" : "ffmpeg";
  return path.join(__dirname, "..", "..", "bin", ffmpegName);
}

function getSafeRecordingPath(filename) {
  const targetPath = path.resolve(recordingsDir, filename);
  const rootPath = path.resolve(recordingsDir);
  if (targetPath !== rootPath && targetPath.startsWith(rootPath + path.sep)) {
    return targetPath;
  }
  throw new Error("Recording path is outside the recordings folder.");
}

function getSessionDir(sessionId) {
  const safeSessionId = sanitizeFilenamePart(sessionId);
  if (!safeSessionId || safeSessionId !== sessionId) {
    throw new Error("Recording session id is invalid.");
  }
  return path.join(recordingRecoveryDir, safeSessionId);
}

function getManifestPath(sessionDir) {
  return path.join(sessionDir, "manifest.json");
}

function getChunkPath(sessionDir, prefix, chunkIndex) {
  const index = Number(chunkIndex);
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("Recording chunk index is invalid.");
  }
  const filename = `${prefix}-${index}.webm`;
  const targetPath = path.resolve(sessionDir, filename);
  const rootPath = path.resolve(sessionDir);
  if (targetPath !== rootPath && targetPath.startsWith(rootPath + path.sep)) {
    return { index, filename, targetPath };
  }
  throw new Error("Recording chunk path is invalid.");
}

function readSessionManifest(sessionDir) {
  return JSON.parse(fs.readFileSync(getManifestPath(sessionDir), "utf8"));
}

function writeSessionManifest(sessionDir, manifest) {
  // Atomic write: crash mid-write must not corrupt the manifest, or recovery
  // would delete the whole session.
  const manifestPath = getManifestPath(sessionDir);
  const tmpPath = manifestPath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmpPath, manifestPath);
}

function removeDirSafe(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function loadTranscriptionState() {
  try {
    if (fs.existsSync(transcriptionStatePath)) {
      transcriptionState = JSON.parse(fs.readFileSync(transcriptionStatePath, "utf8"));
    }
  } catch (err) {
    console.error("Failed to load transcription state:", err);
    transcriptionState = {};
  }
}

function saveTranscriptionState() {
  ensureDir(transcriptionDir);
  fs.writeFileSync(transcriptionStatePath, JSON.stringify(transcriptionState, null, 2));
}

function getDefaultTranscriptionEntry(filename) {
  return {
    filename,
    status: "none",
    text: "",
    error: "",
    updatedAt: null,
  };
}

function getTranscriptionEntry(filename) {
  if (!transcriptionState[filename]) {
    transcriptionState[filename] = getDefaultTranscriptionEntry(filename);
  }
  return transcriptionState[filename];
}

function updateTranscriptionStatus(filename, patch) {
  const entry = getTranscriptionEntry(filename);
  Object.assign(entry, patch);
  entry.updatedAt = new Date().toISOString();
  saveTranscriptionState();
}

function notifyTranscriptionUpdated() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("transcriptions-updated");
  }
}

function getSessionTranscriptionText(manifest) {
  return [...(manifest.transcriptionChunks || [])]
    .sort((a, b) => a.index - b.index)
    .map((chunk) => (chunk.text || "").trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}

async function transcribeSessionChunk(sessionId, chunkPath, chunkIndex) {
  const sessionDir = getSessionDir(sessionId);
  const text = await runTranscriptionChild({
    filePath: chunkPath,
    filename: path.basename(chunkPath),
    languageCode: "en",
  });

  const manifest = readSessionManifest(sessionDir);
  manifest.transcriptionChunks = manifest.transcriptionChunks || [];
  const existingIdx = manifest.transcriptionChunks.findIndex((chunk) => chunk.index === chunkIndex);
  const chunkEntry = { index: chunkIndex, text, error: "" };
  if (existingIdx > -1) {
    manifest.transcriptionChunks[existingIdx] = chunkEntry;
  } else {
    manifest.transcriptionChunks.push(chunkEntry);
  }
  manifest.transcriptionText = getSessionTranscriptionText(manifest);
  writeSessionManifest(sessionDir, manifest);
}

function enqueueSessionTranscription(sessionId, chunkPath, chunkIndex) {
  const previous = sessionTranscriptionQueues.get(sessionId) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => transcribeSessionChunk(sessionId, chunkPath, chunkIndex))
    .catch((err) => {
      console.error(`Session transcription chunk ${chunkIndex} failed:`, err);
      try {
        const sessionDir = getSessionDir(sessionId);
        const manifest = readSessionManifest(sessionDir);
        manifest.transcriptionChunks = manifest.transcriptionChunks || [];
        const existingIdx = manifest.transcriptionChunks.findIndex((chunk) => chunk.index === chunkIndex);
        const chunkEntry = {
          index: chunkIndex,
          text: "",
          error: normalizeErrorMessage(err),
        };
        if (existingIdx > -1) {
          manifest.transcriptionChunks[existingIdx] = chunkEntry;
        } else {
          manifest.transcriptionChunks.push(chunkEntry);
        }
        manifest.transcriptionError = normalizeErrorMessage(err);
        writeSessionManifest(sessionDir, manifest);
      } catch (manifestErr) {
        console.error("Failed to save session transcription error:", manifestErr);
      }
    })
    .finally(() => {
      if (sessionTranscriptionQueues.get(sessionId) === next) {
        sessionTranscriptionQueues.delete(sessionId);
      }
    });

  sessionTranscriptionQueues.set(sessionId, next);
  return next;
}

function waitForSessionTranscriptions(sessionId) {
  return sessionTranscriptionQueues.get(sessionId) || Promise.resolve();
}

function normalizeErrorMessage(err) {
  const message = err && err.message ? err.message : String(err);
  if (/ffmpeg|Invalid data|could not find codec|moov atom|format/i.test(message)) {
    return "File format is not supported or the audio file is damaged.";
  }
  if (/RIVA_API_KEY/i.test(message)) {
    return "RIVA_API_KEY is missing. Add it to a local .env file in the project root.";
  }
  if (/riva|grpc|python|not found|setup-riva/i.test(message)) {
    return "Riva transcription service error. Ensure npm run setup-riva has been run and Python is available.";
  }
  if (/network|ENOTFOUND|ECONN|HTTP|download|timeout/i.test(message)) {
    return "Could not reach the Riva transcription service. Check your connection.";
  }
  if (/recordings folder|outside/i.test(message)) {
    return "Recording path is invalid.";
  }
  return message || "Transcription failed.";
}

function runTranscriptionChild({ filePath, filename, languageCode }) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, "transcription-worker.js"), [], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let settled = false;

    // A hung Riva/Python call must not block the transcription queue forever.
    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error("Transcription timed out."));
    }, TRANSCRIPTION_TIMEOUT_MS);

    child.stderr.on("data", (data) => {
      console.error(`Transcription worker: ${data}`);
    });

    child.on("message", (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (message.ok) {
        resolve(message.text || "");
      } else {
        reject(new Error(message.error || "Transcription worker failed."));
      }
      child.kill();
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      reject(err);
    });

    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      reject(new Error(`Transcription worker exited with code ${code}.`));
    });

    child.send({
      type: "transcribe",
      filePath,
      filename,
      languageCode: languageCode || "en",
      ffmpegPath: getFfmpegPath(),
    });
  });
}

function convertWebmToMp3(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const ffmpegPath = getFfmpegPath();
    const command = ffmpeg(inputPath);
    if (fs.existsSync(ffmpegPath)) {
      command.setFfmpegPath(ffmpegPath);
    }
    command
      .audioCodec("libmp3lame")
      .audioBitrate("128k")
      .save(outputPath)
      .on("end", resolve)
      .on("error", reject);
  });
}

function combineSessionChunks(sessionDir, manifest) {
  const chunks = [...manifest.chunks].sort((a, b) => a.index - b.index);
  if (chunks.length === 0) {
    throw new Error("No saved audio chunks found for this recording.");
  }

  const combinedPath = path.join(sessionDir, "combined.webm");
  const out = fs.openSync(combinedPath, "w");
  try {
    for (const chunk of chunks) {
      const chunkPath = path.join(sessionDir, chunk.file);
      if (!fs.existsSync(chunkPath)) continue;
      const data = fs.readFileSync(chunkPath);
      fs.writeSync(out, data);
    }
  } finally {
    fs.closeSync(out);
  }
  return combinedPath;
}

// Combine chunks and write the final mp3. Marks the session "complete" only
// AFTER the mp3 exists on disk, so recovery never deletes unsaved audio.
async function finalizeSessionAudio(sessionId, { recovered = false } = {}) {
  const sessionDir = getSessionDir(sessionId);
  const manifest = readSessionManifest(sessionDir);

  if (manifest.finalFilename) {
    const existingPath = getSafeRecordingPath(manifest.finalFilename);
    if (fs.existsSync(existingPath) && fs.statSync(existingPath).size > 0) {
      return manifest.finalFilename;
    }
  }

  const combinedPath = combineSessionChunks(sessionDir, manifest);
  const filename = buildRecordingFilename(
    manifest.dt,
    manifest.customName,
    recovered ? "Recovered recording-" : ""
  );
  const filePath = getSafeRecordingPath(filename);

  await convertWebmToMp3(combinedPath, filePath);

  manifest.finalFilename = filename;
  manifest.status = "complete";
  writeSessionManifest(sessionDir, manifest);
  return filename;
}

// Count transcription chunk files on disk and check each has transcribed text
// in the manifest. Used on recovery to detect a partial transcript.
function sessionTranscriptionComplete(sessionDir, manifest) {
  const chunkFiles = fs.readdirSync(sessionDir)
    .map((f) => {
      const match = f.match(/^transcription-chunk-(\d+)\.webm$/);
      return match ? Number(match[1]) : null;
    })
    .filter((idx) => idx !== null);
  if (chunkFiles.length === 0) return false;
  const transcribed = new Set(
    (manifest.transcriptionChunks || [])
      .filter((chunk) => (chunk.text || "").trim())
      .map((chunk) => chunk.index)
  );
  return chunkFiles.every((idx) => transcribed.has(idx));
}

// Apply accumulated chunk transcriptions to the saved recording, then clean up
// the session directory. `trustPartial` is false on recovery: queued chunk
// transcriptions were lost with the crash, so a partial transcript must not be
// marked "done" — retranscribe the whole file instead.
function applySessionTranscription(sessionId, filename, { trustPartial = true } = {}) {
  const sessionDir = getSessionDir(sessionId);
  const manifest = readSessionManifest(sessionDir);
  const transcriptionText = getSessionTranscriptionText(manifest);
  const complete = trustPartial || sessionTranscriptionComplete(sessionDir, manifest);

  if (transcriptionText && complete) {
    updateTranscriptionStatus(filename, {
      status: "done",
      text: transcriptionText,
      error: "",
    });
  } else if (manifest.transcriptionError && trustPartial) {
    updateTranscriptionStatus(filename, {
      status: "failed",
      text: "",
      error: manifest.transcriptionError,
    });
  } else {
    // No usable per-chunk transcript: let the worker transcribe the mp3.
    updateTranscriptionStatus(filename, { status: "none", text: "", error: "" });
    scheduleTranscriptionWorker();
  }
  notifyTranscriptionUpdated();

  removeDirSafe(sessionDir);
}

async function recoverRecordingSessions() {
  try {
    ensureDir(recordingRecoveryDir);
    const sessions = fs.readdirSync(recordingRecoveryDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    for (const sessionId of sessions) {
      const sessionDir = getSessionDir(sessionId);
      try {
        const manifestPath = getManifestPath(sessionDir);
        if (!fs.existsSync(manifestPath)) {
          removeDirSafe(sessionDir);
          continue;
        }
        let manifest;
        try {
          manifest = readSessionManifest(sessionDir);
        } catch (e) {
          console.error(`Corrupted manifest for session ${sessionId}, removing:`, e);
          removeDirSafe(sessionDir);
          continue;
        }
        if (!manifest.chunks || manifest.chunks.length === 0) {
          removeDirSafe(sessionDir);
          continue;
        }
        // "complete" means the mp3 was written but transcription cleanup was
        // interrupted; finalizeSessionAudio reuses the existing mp3. Any other
        // status means the recording itself was interrupted.
        const recovered = manifest.status !== "complete";
        const filename = await finalizeSessionAudio(sessionId, { recovered });
        applySessionTranscription(sessionId, filename, { trustPartial: false });
        console.log("Recovered interrupted recording:", sessionId);
      } catch (err) {
        console.error("Recording recovery failed for session:", sessionId, err);
        try {
          removeDirSafe(sessionDir);
        } catch (cleanErr) {
          console.error("Failed to clean up corrupted session directory:", cleanErr);
        }
      }
    }
  } catch (err) {
    console.error("Error listing recovery sessions:", err);
  }
}

function getTranscriptionSnapshot(filename) {
  const entry = getTranscriptionEntry(filename);
  return { ...entry };
}

function getSortedRecordingEntries() {
  ensureDir(recordingsDir);
  const files = fs.readdirSync(recordingsDir).filter((f) => f.endsWith(".mp3"));
  const parsed = [];
  for (const f of files) {
    const filePath = path.join(recordingsDir, f);
    try {
      const stats = fs.statSync(filePath);
      if (stats.size > 0) {
        const record = parseFilename(f);
        if (record.datetime !== null) {
          parsed.push(record);
        }
      }
    } catch (err) {
      console.error(`Failed to stat file ${f}:`, err);
    }
  }
  return parsed.sort((a, b) => b.datetime.localeCompare(a.datetime));
}

async function transcribeRecording(recording, languageCode) {
  const filename = recording.filename;
  const entry = getTranscriptionEntry(filename);
  if (entry.status === "done" || entry.status === "in-progress" || entry.status === "skipped") {
    return;
  }

  updateTranscriptionStatus(filename, { status: "in-progress", error: "" });
  notifyTranscriptionUpdated();

  try {
    const filePath = getSafeRecordingPath(filename);
    const text = await runTranscriptionChild({ filePath, filename, languageCode });
    updateTranscriptionStatus(filename, {
      status: "done",
      text,
      error: "",
    });
  } catch (err) {
    updateTranscriptionStatus(filename, {
      status: "failed",
      error: normalizeErrorMessage(err),
    });
  }

  notifyTranscriptionUpdated();
}

function scheduleTranscriptionWorker() {
  if (transcriptionWorkerScheduled) return;
  transcriptionWorkerScheduled = true;
  setTimeout(() => {
    transcriptionWorkerScheduled = false;
    runTranscriptionWorker();
  }, 1500);
}

async function runTranscriptionWorker() {
  if (transcriptionWorkerRunning) return;
  transcriptionWorkerRunning = true;

  try {
    const recordings = getSortedRecordingEntries();
    if (recordings.length === 0) {
      return;
    }

    for (const recording of recordings) {
      const entry = getTranscriptionEntry(recording.filename);
      if (entry.status === "none" || entry.status === "failed") {
        await transcribeRecording(recording, "en");
      }
    }
  } catch (err) {
    console.error("Transcription worker failed:", err);
  } finally {
    transcriptionWorkerRunning = false;
  }
}

function createWindow() {
  recordingsDir = getRecordingsDir();
  transcriptionDir = getTranscriptionDir();
  recordingRecoveryDir = getRecordingRecoveryDir();
  transcriptionStatePath = path.join(transcriptionDir, "transcriptions.json");
  ensureDir(recordingsDir);
  ensureDir(transcriptionDir);
  ensureDir(recordingRecoveryDir);
  loadTranscriptionState();

  mainWindow = new BrowserWindow({
    width: 400,
    height: 700,
    minWidth: 350,
    maxWidth: 500,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    titleBarStyle: "default",
    title: "Voice Memo",
    resizable: true,
  });

  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  recoverRecordingSessions().catch((err) => {
    console.error("Startup recovery failed:", err);
  });
  scheduleTranscriptionWorker();
}

app.whenReady().then(() => {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        if (sources.length === 0) {
          callback({});
          return;
        }
        callback({
          video: sources[0],
          audio: "loopback",
        });
      })
      .catch((error) => {
        console.error("Display media request failed:", error);
        callback({});
      });
  });

  protocol.handle("memo", (request) => {
    const url = new URL(request.url);
    let filePath = url.pathname.replace(/^\/([A-Za-z]:)/, "$1");
    filePath = decodeURIComponent(filePath);
    filePath = filePath.replace(/\//g, path.sep);
    const stats = fs.statSync(filePath);
    const rangeHeader = request.headers.get("range");

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2] ? Number.parseInt(match[2], 10) : stats.size - 1;
        const safeStart = Math.max(0, Math.min(start, stats.size - 1));
        const safeEnd = Math.max(safeStart, Math.min(end, stats.size - 1));
        const chunkSize = safeEnd - safeStart + 1;
        const stream = fs.createReadStream(filePath, { start: safeStart, end: safeEnd });

        return new Response(stream, {
          status: 206,
          headers: {
            "accept-ranges": "bytes",
            "content-length": String(chunkSize),
            "content-range": `bytes ${safeStart}-${safeEnd}/${stats.size}`,
            "content-type": "audio/mpeg",
          },
        });
      }
    }

    return new Response(fs.createReadStream(filePath), {
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(stats.size),
        "content-type": "audio/mpeg",
      },
    });
  });
  createWindow();
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

const DATETIME_REGEX = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})\.mp3$/;
const CUSTOM_DATETIME_REGEX = /^(.+)-(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})\.mp3$/;

function parseFilename(filename) {
  const datetimeMatch = filename.match(DATETIME_REGEX);
  if (datetimeMatch) {
    return {
      displayName: formatDatetimeDisplay(datetimeMatch[1]),
      datetime: datetimeMatch[1],
      isCustom: false,
      filename,
    };
  }

  const customMatch = filename.match(CUSTOM_DATETIME_REGEX);
  if (customMatch) {
    return {
      displayName: customMatch[1],
      datetime: customMatch[2],
      isCustom: true,
      filename,
    };
  }

  return {
    displayName: filename.replace(/\.mp3$/, ""),
    datetime: null,
    isCustom: false,
    filename,
  };
}

function formatDatetimeDisplay(dt) {
  const [date, time] = dt.split("_");
  const [year, month, day] = date.split("-");
  const [hour, minute, second] = time.split("-");
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function generateDatetime() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

ipcMain.handle("get-recordings", async () => {
  ensureDir(recordingsDir);
  const files = fs.readdirSync(recordingsDir).filter((f) => f.endsWith(".mp3"));
  const parsed = [];
  for (const f of files) {
    const filePath = path.join(recordingsDir, f);
    try {
      const stats = fs.statSync(filePath);
      if (stats.size === 0) {
        fs.unlinkSync(filePath);
        continue;
      }
      const record = parseFilename(f);
      if (record.datetime !== null) {
        parsed.push(record);
      }
    } catch (err) {
      console.error(`Failed to process recording file ${f}:`, err);
    }
  }
  parsed.sort((a, b) => b.datetime.localeCompare(a.datetime));
  return parsed;
});

ipcMain.handle("start-recording-session", async (event, { sessionId, customName }) => {
  ensureDir(recordingRecoveryDir);
  const sessionDir = getSessionDir(sessionId);
  ensureDir(sessionDir);

  const manifest = {
    sessionId,
    customName: customName || "",
    dt: generateDatetime(),
    status: "recording",
    chunks: [],
    transcriptionChunks: [],
    transcriptionText: "",
    transcriptionError: "",
  };

  writeSessionManifest(sessionDir, manifest);
  return { success: true };
});

ipcMain.handle("add-recording-chunk", async (event, { sessionId, chunkData, chunkIndex }) => {
  const sessionDir = getSessionDir(sessionId);
  const { index, filename: chunkFilename, targetPath: chunkPath } = getChunkPath(sessionDir, "chunk", chunkIndex);

  const buffer = Buffer.from(chunkData);
  fs.writeFileSync(chunkPath, buffer);

  const manifest = readSessionManifest(sessionDir);
  const existingIdx = manifest.chunks.findIndex((c) => c.index === index);
  const newChunk = { index, file: chunkFilename };
  if (existingIdx > -1) {
    manifest.chunks[existingIdx] = newChunk;
  } else {
    manifest.chunks.push(newChunk);
  }

  writeSessionManifest(sessionDir, manifest);
  return { success: true };
});

ipcMain.handle("add-transcription-chunk", async (event, { sessionId, chunkData, chunkIndex }) => {
  const sessionDir = getSessionDir(sessionId);
  const { index, targetPath: chunkPath } = getChunkPath(sessionDir, "transcription-chunk", chunkIndex);

  const buffer = Buffer.from(chunkData);
  fs.writeFileSync(chunkPath, buffer);
  enqueueSessionTranscription(sessionId, chunkPath, index);
  return { success: true };
});

ipcMain.handle("finish-recording-session", async (event, { sessionId }) => {
  // Save the mp3 FIRST — audio must never wait on the transcription backlog.
  const filename = await finalizeSessionAudio(sessionId);

  updateTranscriptionStatus(filename, { status: "in-progress", error: "" });
  notifyTranscriptionUpdated();

  // Finish transcription in the background; UI updates when it drains.
  waitForSessionTranscriptions(sessionId)
    .then(() => applySessionTranscription(sessionId, filename))
    .catch((err) => {
      console.error("Failed to apply session transcription:", err);
      updateTranscriptionStatus(filename, {
        status: "failed",
        error: normalizeErrorMessage(err),
      });
      notifyTranscriptionUpdated();
    });

  return parseFilename(filename);
});

ipcMain.handle("save-recording", async (event, { audioData, customName }) => {
  ensureDir(recordingsDir);
  const dt = generateDatetime();
  const filename = customName && customName.trim()
    ? `${customName.trim()}-${dt}.mp3`
    : `${dt}.mp3`;
  const filePath = path.join(recordingsDir, filename);

  const tempWebmPath = path.join(os.tmpdir(), `voice-memo-${dt}.webm`);
  const buffer = Buffer.from(audioData);
  fs.writeFileSync(tempWebmPath, buffer);

  return new Promise((resolve, reject) => {
    const ffmpegPath = getFfmpegPath();
    const command = ffmpeg(tempWebmPath);
    if (fs.existsSync(ffmpegPath)) {
      command.setFfmpegPath(ffmpegPath);
    }
    command
      .audioCodec("libmp3lame")
      .audioBitrate("128k")
      .save(filePath)
      .on("end", () => {
        fs.unlinkSync(tempWebmPath);
        const recording = parseFilename(filename);
        scheduleTranscriptionWorker();
        resolve(recording);
      })
      .on("error", (err) => {
        if (fs.existsSync(tempWebmPath)) fs.unlinkSync(tempWebmPath);
        reject(err);
      });
  });
});

ipcMain.handle("delete-recording", async (event, { filename }) => {
  const filePath = getSafeRecordingPath(filename);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  delete transcriptionState[filename];
  saveTranscriptionState();
  notifyTranscriptionUpdated();
  return true;
});

ipcMain.handle("get-recording-path", async (event, { filename }) => {
  return getSafeRecordingPath(filename);
});

ipcMain.handle("get-transcription-statuses", async () => {
  const recordings = getSortedRecordingEntries();
  const statuses = {};
  recordings.forEach((recording) => {
    statuses[recording.filename] = getTranscriptionSnapshot(recording.filename);
  });
  scheduleTranscriptionWorker();
  return statuses;
});

ipcMain.handle("get-transcription", async (event, { filename }) => {
  return getTranscriptionSnapshot(filename);
});

ipcMain.handle("copy-transcription", async (event, { filename }) => {
  const entry = getTranscriptionEntry(filename);
  return entry.text || "";
});

ipcMain.handle("retry-transcription", async (event, { filename }) => {
  const entry = getTranscriptionEntry(filename);
  if (entry.status === "failed" || entry.status === "skipped") {
    updateTranscriptionStatus(filename, { status: "none", error: "" });
    scheduleTranscriptionWorker();
  }
  return getTranscriptionSnapshot(filename);
});

ipcMain.handle("skip-transcription", async (event, { filename }) => {
  const entry = getTranscriptionEntry(filename);
  if (entry.status !== "done") {
    updateTranscriptionStatus(filename, { status: "skipped", error: "", text: "" });
  }
  return getTranscriptionSnapshot(filename);
});

ipcMain.handle("transcribe-all", async () => {
  const recordings = getSortedRecordingEntries();
  for (const recording of recordings) {
    const entry = getTranscriptionEntry(recording.filename);
    if (entry.status !== "done" && entry.status !== "in-progress") {
      updateTranscriptionStatus(recording.filename, { status: "none", error: "" });
    }
  }
  scheduleTranscriptionWorker();
  return true;
});
