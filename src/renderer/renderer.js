const recordBtn = document.getElementById("record-btn");
const memoNameInput = document.getElementById("memo-name");
const timerDisplay = document.getElementById("timer");
const captureStatus = document.getElementById("capture-status");
const recordingsList = document.getElementById("recordings-list");
const audioPlayer = document.getElementById("audio-player");
const deleteDialog = document.getElementById("delete-dialog");
const dialogCancel = document.getElementById("dialog-cancel");
const dialogConfirm = document.getElementById("dialog-confirm");
const transcriptPage = document.getElementById("transcript-page");
const transcriptClose = document.getElementById("transcript-close");
const transcriptCopy = document.getElementById("transcript-copy");
const transcribeAllBtn = document.getElementById("transcribe-all-btn");
const transcriptTitle = document.getElementById("transcript-title");
const transcriptModel = document.getElementById("transcript-model");
const transcriptText = document.getElementById("transcript-text");

let mediaRecorder = null;
let audioChunks = [];
let timerInterval = null;
let recordingSeconds = 0;
let currentlyPlayingFilename = null;
let pendingDeleteFilename = null;
let progressInterval = null;
let hoverSeekFilename = null;
let transcriptionStatuses = {};
let currentTranscriptFilename = null;
const recordingDurations = {};
const metadataAudio = new Audio();

let currentSessionId = null;
let chunkIndex = 0;
let transcriptionChunkIndex = 0;
let pendingChunkPromises = [];
let pendingTranscriptionChunkPromises = [];
let transcriptionRecorders = [];
let transcriptionStopPromise = null;
let transcriptionChunkTimer = null;

const RECORDING_CHUNK_MS = 60000;
const TRANSCRIPTION_CHUNK_MS = 60000;
const TRANSCRIPTION_OVERLAP_MS = 3000;
const TRANSCRIPTION_START_INTERVAL_MS = TRANSCRIPTION_CHUNK_MS - TRANSCRIPTION_OVERLAP_MS;

const PLAY_SVG = `<svg viewBox="0 0 24 24"><polygon points="8,4 20,12 8,20" /></svg>`;
const PAUSE_SVG = `<svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`;
const CHEVRON_SVG = `<svg viewBox="0 0 24 24"><polyline points="9,6 17,12 9,18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const DELETE_SVG = `<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
const MIC_SVG = `<svg viewBox="0 0 24 24" width="48" height="48" fill="#333"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm-1-9c0-.55.45-1 1-1s1 .45 1 1v6c0 .55-.45 1-1 1s-1-.45-1-1V5z"/><path d="M17 11c0 2.76-2.24 5-5 5s-5-2.24-5-5H5c0 3.53 2.61 6.43 6 6.92V21h2v-3.08c3.39-.49 6-3.39 6-6.92h-2z"/></svg>`;

function setCaptureStatus(message, type = "") {
  captureStatus.textContent = message;
  captureStatus.className = type;
}

function stopStream(stream) {
  if (!stream) return;
  stream.getTracks().forEach((track) => track.stop());
}

async function getSpeakerStream() {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: true,
      systemAudio: "include",
    });

    if (stream.getAudioTracks().length === 0) {
      stopStream(stream);
      throw new Error("System audio stream has no audio track.");
    }

    return stream;
  } catch (error) {
    console.warn("Speaker capture unavailable:", error);
    return null;
  }
}

function createMixedRecordingStream(micStream, speakerStream) {
  const audioContext = new AudioContext();
  const destination = audioContext.createMediaStreamDestination();

  const micSource = audioContext.createMediaStreamSource(micStream);
  micSource.connect(destination);

  if (speakerStream && speakerStream.getAudioTracks().length > 0) {
    const speakerAudioStream = new MediaStream(speakerStream.getAudioTracks());
    const speakerSource = audioContext.createMediaStreamSource(speakerAudioStream);
    speakerSource.connect(destination);
  }

  return {
    stream: destination.stream,
    cleanup: async () => {
      if (speakerStream) {
        speakerStream.getTracks().forEach((track) => track.stop());
      }
      micStream.getTracks().forEach((track) => track.stop());
      await audioContext.close();
    },
  };
}
function saveBlobChunk(blob, index, saveFn, logPrefix) {
  const sessionId = currentSessionId;
  if (!sessionId || !blob || blob.size === 0) return Promise.resolve();

  return (async () => {
    const arrayBuffer = await blob.arrayBuffer();
    // Send the typed array directly — structured clone handles it; a plain
    // number array is ~8x the memory and far slower over IPC.
    const chunkData = new Uint8Array(arrayBuffer);
    await saveFn(sessionId, chunkData, index);
    console.log(`${logPrefix} ${index} for session ${sessionId}`);
  })();
}

function startTranscriptionChunkRecorder(stream) {
  if (!currentSessionId) return;

  const recorder = new MediaRecorder(stream, { mimeType: "audio/webm" });
  const index = transcriptionChunkIndex++;
  let stopTimer = null;
  let resolveStopped;
  const stoppedPromise = new Promise((resolve) => {
    resolveStopped = resolve;
  });

  recorder.ondataavailable = (e) => {
    if (!e.data || e.data.size === 0) return;
    const promise = saveBlobChunk(
      e.data,
      index,
      window.voiceMemo.addTranscriptionChunk,
      "Saved transcription chunk"
    );
    pendingTranscriptionChunkPromises.push(promise);
  };

  recorder.onerror = (e) => {
    console.error("Transcription MediaRecorder error:", e.error);
  };

  recorder.onstop = () => {
    if (stopTimer) clearTimeout(stopTimer);
    transcriptionRecorders = transcriptionRecorders.filter((item) => item.recorder !== recorder);
    resolveStopped();
  };

  recorder.start();
  stopTimer = setTimeout(() => {
    if (recorder.state !== "inactive") {
      recorder.stop();
    }
  }, TRANSCRIPTION_CHUNK_MS);

  transcriptionRecorders.push({ recorder, stopTimer, stoppedPromise });
}

function startRollingTranscriptionChunks(stream) {
  startTranscriptionChunkRecorder(stream);
  transcriptionChunkTimer = setInterval(() => {
    startTranscriptionChunkRecorder(stream);
  }, TRANSCRIPTION_START_INTERVAL_MS);
}

function stopRollingTranscriptionChunks() {
  if (transcriptionChunkTimer) {
    clearInterval(transcriptionChunkTimer);
    transcriptionChunkTimer = null;
  }

  const stopPromises = transcriptionRecorders.map((item) => item.stoppedPromise);
  transcriptionRecorders.forEach(({ recorder, stopTimer }) => {
    if (stopTimer) clearTimeout(stopTimer);
    if (recorder.state !== "inactive") {
      recorder.stop();
    }
  });
  return Promise.all(stopPromises);
}

async function startRecording() {
  let micStream = null;
  let speakerStream = null;

  try {
    recordBtn.disabled = true;
    setCaptureStatus("Preparing mic and system audio...", "info");

    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    speakerStream = await getSpeakerStream();

    if (!speakerStream) {
      throw new Error("System audio capture is required.");
    }

    const { stream, cleanup } = createMixedRecordingStream(micStream, speakerStream);

    currentSessionId = "session_" + Date.now();
    chunkIndex = 0;
    transcriptionChunkIndex = 0;
    pendingChunkPromises = [];
    pendingTranscriptionChunkPromises = [];
    transcriptionRecorders = [];

    const customName = memoNameInput.value.trim();
    await window.voiceMemo.startRecordingSession(currentSessionId, customName);

    mediaRecorder = new MediaRecorder(stream, { mimeType: "audio/webm" });

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        const currentChunkIndex = chunkIndex++;
        const promise = saveBlobChunk(
          e.data,
          currentChunkIndex,
          window.voiceMemo.addRecordingChunk,
          "Saved recording chunk"
        );
        pendingChunkPromises.push(promise);
      }
    };

    mediaRecorder.onerror = (e) => {
      console.error("MediaRecorder error:", e.error);
      setCaptureStatus("Recording error occurred.", "error");
      stopRecording();
    };

    mediaRecorder.onstop = async () => {
      try {
        setCaptureStatus("Saving recording...", "info");
        recordBtn.disabled = true;

        // Wait for all recorders to emit final blobs, then wait for IPC writes.
        if (transcriptionStopPromise) {
          await transcriptionStopPromise;
        }
        await Promise.all([...pendingChunkPromises, ...pendingTranscriptionChunkPromises]);

        // Finalize session on main process
        const result = await window.voiceMemo.finishRecordingSession(currentSessionId);
        
        memoNameInput.value = "";
        setCaptureStatus("Saved mic + system audio.", "success");
        loadRecordings();
      } catch (err) {
        console.error("Save failed:", err);
        setCaptureStatus("Save failed. Recording was not stored.", "error");
      } finally {
        recordBtn.disabled = false;
        await cleanup();
        pendingChunkPromises = [];
        pendingTranscriptionChunkPromises = [];
        transcriptionRecorders = [];
        transcriptionStopPromise = null;
        currentSessionId = null;
      }
    };

    mediaRecorder.start(RECORDING_CHUNK_MS);
    startRollingTranscriptionChunks(stream);
    recordBtn.disabled = false;
    recordBtn.classList.add("recording");
    setCaptureStatus("Recording mic + system audio.", "success");
    recordingSeconds = 0;
    updateTimer();
    timerDisplay.classList.add("active");
    timerInterval = setInterval(() => {
      recordingSeconds++;
      updateTimer();
    }, 1000);
  } catch (err) {
    stopStream(speakerStream);
    stopStream(micStream);
    recordBtn.disabled = false;
    console.error("Recording setup failed:", err);
    setCaptureStatus("Recording needs microphone and system audio access.", "error");
  }
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    transcriptionStopPromise = stopRollingTranscriptionChunks();
    mediaRecorder.stop();
    recordBtn.classList.remove("recording");
    clearInterval(timerInterval);
    timerDisplay.classList.remove("active");
    timerDisplay.textContent = "00:00";
  }
}

function updateTimer() {
  const mins = String(Math.floor(recordingSeconds / 60)).padStart(2, "0");
  const secs = String(recordingSeconds % 60).padStart(2, "0");
  timerDisplay.textContent = `${mins}:${secs}`;
}

recordBtn.addEventListener("click", () => {
  if (recordBtn.classList.contains("recording")) {
    stopRecording();
  } else {
    startRecording();
  }
});

async function loadRecordings() {
  try {
    const recordings = await window.voiceMemo.getRecordings();
    renderRecordings(recordings);
  } catch (err) {
    console.error("Load failed:", err);
  }
}

function renderRecordings(recordings) {
  if (recordings.length === 0) {
    recordingsList.innerHTML = `<div class="empty-state">${MIC_SVG}<p>No recordings yet</p></div>`;
    return;
  }

  recordingsList.innerHTML = recordings
    .map(
      (r) => {
        const status = transcriptionStatuses[r.filename];
        const statusText = getTranscriptionStatusText(status);
        const statusClass = getTranscriptionStatusClass(status);
        const hasTranscript = Boolean(getTranscriptText(status));
        const isDone = status?.status === "done";
        const isFailed = status?.status === "failed";
        const isSkipped = status?.status === "skipped";
        const filenameAttr = escapeAttr(r.filename);
        return `
    <div class="recording-item" data-filename="${filenameAttr}">
      <div class="recording-header">
        <button class="chevron-btn">${CHEVRON_SVG}</button>
        <div class="recording-info">
          <div class="recording-name">${escapeHtml(r.displayName)}</div>
          <div class="recording-date">${r.isCustom ? formatDatetimeDisplay(r.datetime) : ""}</div>
          <div class="transcription-status ${statusClass}">${escapeHtml(statusText)}</div>
        </div>
      </div>
      <div class="recording-player">
        <div class="player-controls">
          <button class="player-play-btn" data-filename="${filenameAttr}">${PLAY_SVG}</button>
          <span class="player-time player-current">0:00</span>
          <span class="player-time">/</span>
          <span class="player-time player-duration">0:00</span>
          <button class="player-delete-btn" data-filename="${filenameAttr}" title="Delete">${DELETE_SVG}</button>
        </div>
        <div class="progress-bar-container" data-filename="${filenameAttr}">
          <div class="progress-bar-fill"></div>
          <div class="progress-bar-tooltip">0:00</div>
        </div>
        <div class="transcription-actions">
          <button class="view-transcription-btn" data-filename="${filenameAttr}">View</button>
          <button class="copy-transcription-btn" data-filename="${filenameAttr}" ${hasTranscript ? "" : "disabled"}>Copy</button>
          ${!isDone ? `<button class="retry-transcription-btn" data-filename="${filenameAttr}">Transcribe</button>` : ""}
          ${!isDone ? `<button class="skip-transcription-btn" data-filename="${filenameAttr}">Skip</button>` : ""}
        </div>
      </div>
    </div>
  `;
      }
    )
    .join("");
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

function escapeAttr(text) {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

function getTranscriptionStatusText(status) {
  if (!status) return "No transcription yet";
  if (status.status === "done") return "Ready";
  if (status.status === "in-progress") return "Transcribing...";
  if (status.status === "skipped") return "Skipped";
  if (status.status === "failed") return status.error || "Transcription failed";
  return "No transcription yet";
}

function getTranscriptionStatusClass(status) {
  if (!status) return "none";
  if (status.status === "done") return "done";
  if (status.status === "in-progress") return "working";
  if (status.status === "skipped") return "skipped";
  if (status.status === "failed") return "failed";
  return "none";
}

function getTranscriptText(status) {
  return status?.text || "";
}

async function copyText(text, button) {
  if (!text) return;
  await navigator.clipboard.writeText(text);
  if (!button) return;
  const original = button.textContent;
  button.textContent = "Copied";
  setTimeout(() => {
    button.textContent = original;
  }, 1200);
}

function formatDatetimeDisplay(dt) {
  if (!dt) return "";
  const [date, time] = dt.split("_");
  const [year, month, day] = date.split("-");
  const [hour, minute] = time.split("-");
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

function formatTime(seconds) {
  if (!seconds || !isFinite(seconds)) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

recordingsList.addEventListener("click", async (e) => {
  const chevronBtn = e.target.closest(".chevron-btn");
  const header = e.target.closest(".recording-header");
  const playBtn = e.target.closest(".player-play-btn");
  const deleteBtn = e.target.closest(".player-delete-btn");
  const viewTranscriptBtn = e.target.closest(".view-transcription-btn");
  const copyTranscriptBtn = e.target.closest(".copy-transcription-btn");
  const retryTranscriptBtn = e.target.closest(".retry-transcription-btn");
  const skipTranscriptBtn = e.target.closest(".skip-transcription-btn");
  const progressBar = e.target.closest(".progress-bar-container");

  if (chevronBtn || header) {
    const item = (chevronBtn || header).closest(".recording-item");
    toggleExpand(item);
  } else if (playBtn) {
    const filename = playBtn.dataset.filename;
    togglePlayback(filename, playBtn);
  } else if (deleteBtn) {
    const filename = deleteBtn.dataset.filename;
    showDeleteDialog(filename);
  } else if (viewTranscriptBtn) {
    const filename = viewTranscriptBtn.dataset.filename;
    showTranscriptPage(filename);
  } else if (copyTranscriptBtn) {
    const filename = copyTranscriptBtn.dataset.filename;
    const text = getTranscriptText(transcriptionStatuses[filename]);
    copyText(text, copyTranscriptBtn);
  } else if (retryTranscriptBtn) {
    const filename = retryTranscriptBtn.dataset.filename;
    retryTranscriptBtn.disabled = true;
    retryTranscriptBtn.textContent = "Retrying...";
    await window.voiceMemo.retryTranscription(filename);
    loadTranscriptionStatuses();
  } else if (skipTranscriptBtn) {
    const filename = skipTranscriptBtn.dataset.filename;
    skipTranscriptBtn.disabled = true;
    skipTranscriptBtn.textContent = "Skipping...";
    await window.voiceMemo.skipTranscription(filename);
    loadTranscriptionStatuses();
  } else if (progressBar) {
    const filename = progressBar.dataset.filename;
    seekAudio(progressBar, e);
  }
});

function toggleExpand(item) {
  const wasExpanded = item.classList.contains("expanded");
  document.querySelectorAll(".recording-item.expanded").forEach((el) => {
    el.classList.remove("expanded");
  });
  if (!wasExpanded) {
    item.classList.add("expanded");
  }
}

async function togglePlayback(filename, btn) {
  if (currentlyPlayingFilename === filename && !audioPlayer.paused) {
    audioPlayer.pause();
    btn.innerHTML = PLAY_SVG;
    clearInterval(progressInterval);
    return;
  }

  if (currentlyPlayingFilename && currentlyPlayingFilename !== filename) {
    stopCurrentPlayback();
  }

  if (currentlyPlayingFilename === filename && audioPlayer.paused) {
    audioPlayer.play();
    btn.innerHTML = PAUSE_SVG;
    startProgressUpdates(filename);
    return;
  }

  await loadTrack(filename);
  audioPlayer.play();
  btn.innerHTML = PAUSE_SVG;
  startProgressUpdates(filename);
}

function stopCurrentPlayback() {
  audioPlayer.pause();
  audioPlayer.src = "";
  clearInterval(progressInterval);
  if (currentlyPlayingFilename) {
    const item = document.querySelector(`.recording-item[data-filename="${CSS.escape(currentlyPlayingFilename)}"]`);
    if (item) {
      const playBtn = item.querySelector(".player-play-btn");
      if (playBtn) playBtn.innerHTML = PLAY_SVG;
      const fill = item.querySelector(".progress-bar-fill");
      if (fill) fill.style.width = "0%";
      const currentEl = item.querySelector(".player-current");
      if (currentEl) currentEl.textContent = "0:00";
    }
  }
  currentlyPlayingFilename = null;
}

function updateDurationDisplay(filename, duration) {
  if (!isFinite(duration)) return;
  recordingDurations[filename] = duration;
  const item = document.querySelector(`.recording-item[data-filename="${CSS.escape(filename)}"]`);
  if (!item) return;
  const durationEl = item.querySelector(".player-duration");
  if (durationEl) {
    durationEl.textContent = formatTime(duration);
  }
}

function attachAudioHandlers(filename) {
  audioPlayer.onloadedmetadata = () => {
    updateDurationDisplay(filename, audioPlayer.duration);
  };

  audioPlayer.onended = () => {
    const item = document.querySelector(`.recording-item[data-filename="${CSS.escape(filename)}"]`);
    if (item) {
      const playBtn = item.querySelector(".player-play-btn");
      if (playBtn) playBtn.innerHTML = PLAY_SVG;
      const fill = item.querySelector(".progress-bar-fill");
      if (fill) fill.style.width = "0%";
      const currentEl = item.querySelector(".player-current");
      if (currentEl) currentEl.textContent = "0:00";
    }
    currentlyPlayingFilename = null;
    clearInterval(progressInterval);
  };
}

async function loadTrack(filename) {
  if (currentlyPlayingFilename === filename && audioPlayer.src) {
    return;
  }

  const filePath = await window.voiceMemo.getRecordingPath(filename);
  audioPlayer.src = `memo:///${filePath.replace(/\\/g, "/")}`;
  currentlyPlayingFilename = filename;
  attachAudioHandlers(filename);
}

async function ensureTrackDuration(filename) {
  if (recordingDurations[filename]) {
    return recordingDurations[filename];
  }

  const filePath = await window.voiceMemo.getRecordingPath(filename);
  metadataAudio.src = `memo:///${filePath.replace(/\\/g, "/")}`;

  await new Promise((resolve) => {
    metadataAudio.onloadedmetadata = () => {
      updateDurationDisplay(filename, metadataAudio.duration);
      resolve();
    };
  });

  return recordingDurations[filename] || 0;
}

function startProgressUpdates(filename) {
  clearInterval(progressInterval);
  progressInterval = setInterval(() => {
    if (!audioPlayer.duration || !isFinite(audioPlayer.duration)) return;
    const item = document.querySelector(`.recording-item[data-filename="${CSS.escape(filename)}"]`);
    if (!item) return;
    const pct = (audioPlayer.currentTime / audioPlayer.duration) * 100;
    const fill = item.querySelector(".progress-bar-fill");
    if (fill) fill.style.width = `${pct}%`;
    const currentEl = item.querySelector(".player-current");
    if (currentEl) currentEl.textContent = formatTime(audioPlayer.currentTime);
  }, 100);
}

async function seekAudio(progressBar, event) {
  const filename = progressBar.dataset.filename;
  const rect = progressBar.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const pct = Math.max(0, Math.min(1, x / rect.width));
  const shouldResumePlayback =
    currentlyPlayingFilename === filename ? !audioPlayer.paused : currentlyPlayingFilename === null || !audioPlayer.paused;

  if (currentlyPlayingFilename && currentlyPlayingFilename !== filename) {
    stopCurrentPlayback();
  }

  await loadTrack(filename);

  if (audioPlayer.readyState < 1 || !isFinite(audioPlayer.duration)) {
    await new Promise((resolve) => {
      audioPlayer.onloadedmetadata = () => {
        updateDurationDisplay(filename, audioPlayer.duration);
        resolve();
      };
    });
  }

  attachAudioHandlers(filename);

  if (!audioPlayer.duration || !isFinite(audioPlayer.duration)) return;

  audioPlayer.currentTime = pct * audioPlayer.duration;
  const item = document.querySelector(`.recording-item[data-filename="${CSS.escape(filename)}"]`);
  if (item) {
    const fill = item.querySelector(".progress-bar-fill");
    if (fill) fill.style.width = `${pct * 100}%`;
    const currentEl = item.querySelector(".player-current");
    if (currentEl) currentEl.textContent = formatTime(audioPlayer.currentTime);
    const playBtn = item.querySelector(".player-play-btn");
    if (playBtn) {
      playBtn.innerHTML = shouldResumePlayback ? PAUSE_SVG : PLAY_SVG;
    }
  }

  if (shouldResumePlayback) {
    audioPlayer.play();
    startProgressUpdates(filename);
  } else {
    audioPlayer.pause();
    clearInterval(progressInterval);
  }
}

function updateSeekTooltip(progressBar, event) {
  const filename = progressBar.dataset.filename;
  const duration = recordingDurations[filename];
  const tooltip = progressBar.querySelector(".progress-bar-tooltip");
  if (!tooltip || !duration || !isFinite(duration)) return;

  const rect = progressBar.getBoundingClientRect();
  const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
  const pct = rect.width > 0 ? x / rect.width : 0;
  const hoverTime = pct * duration;

  tooltip.textContent = formatTime(hoverTime);
  tooltip.style.left = `${x}px`;
  progressBar.classList.add("show-tooltip");
}

recordingsList.addEventListener("mousemove", async (e) => {
  const progressBar = e.target.closest(".progress-bar-container");
  if (!progressBar) return;

  const filename = progressBar.dataset.filename;
  if (hoverSeekFilename !== filename) {
    hoverSeekFilename = filename;
    await ensureTrackDuration(filename);
  }

  updateSeekTooltip(progressBar, e);
});

recordingsList.addEventListener("mouseleave", (e) => {
  const progressBar = e.target.closest(".progress-bar-container");
  if (!progressBar) return;
  progressBar.classList.remove("show-tooltip");
});

recordingsList.addEventListener("mouseout", (e) => {
  const progressBar = e.target.closest(".progress-bar-container");
  if (!progressBar) return;

  const relatedBar = e.relatedTarget && e.relatedTarget.closest
    ? e.relatedTarget.closest(".progress-bar-container")
    : null;
  if (relatedBar === progressBar) return;

  progressBar.classList.remove("show-tooltip");
  if (hoverSeekFilename === progressBar.dataset.filename) {
    hoverSeekFilename = null;
  }
});

function showDeleteDialog(filename) {
  pendingDeleteFilename = filename;
  deleteDialog.style.display = "flex";
}

dialogCancel.addEventListener("click", () => {
  deleteDialog.style.display = "none";
  pendingDeleteFilename = null;
});

dialogConfirm.addEventListener("click", async () => {
  if (pendingDeleteFilename) {
    if (currentlyPlayingFilename === pendingDeleteFilename) {
      stopCurrentPlayback();
    }
    await window.voiceMemo.deleteRecording(pendingDeleteFilename);
    deleteDialog.style.display = "none";
    pendingDeleteFilename = null;
    loadRecordings();
  }
});

async function loadTranscriptionStatuses() {
  try {
    transcriptionStatuses = await window.voiceMemo.getTranscriptionStatuses();
    const expandedFilename = document.querySelector(".recording-item.expanded")?.dataset.filename;
    const recordings = await window.voiceMemo.getRecordings();
    renderRecordings(recordings);
    if (expandedFilename) {
      const expanded = document.querySelector(`.recording-item[data-filename="${CSS.escape(expandedFilename)}"]`);
      if (expanded) expanded.classList.add("expanded");
    }
    if (currentTranscriptFilename) {
      await refreshTranscriptPage(currentTranscriptFilename);
    }
  } catch (err) {
    console.error("Transcription status load failed:", err);
  }
}

async function showTranscriptPage(filename) {
  currentTranscriptFilename = filename;
  transcriptPage.style.display = "flex";
  transcriptPage.setAttribute("aria-hidden", "false");
  await refreshTranscriptPage(filename);
}

async function refreshTranscriptPage(filename) {
  try {
    const status = await window.voiceMemo.getTranscription(filename);
    transcriptionStatuses[filename] = status;
    const titleItem = document.querySelector(`.recording-item[data-filename="${CSS.escape(filename)}"] .recording-name`);
    transcriptTitle.textContent = titleItem ? titleItem.textContent : "Transcription";
    transcriptModel.textContent = getTranscriptionStatusText(status);
    const text = getTranscriptText(status);
    transcriptText.textContent = text || status.error || "No transcription yet.";
    transcriptCopy.disabled = !text;
  } catch (err) {
    transcriptModel.textContent = "Transcription unavailable";
    transcriptText.textContent = "Could not load transcription.";
    transcriptCopy.disabled = true;
  }
}

function closeTranscriptPage() {
  currentTranscriptFilename = null;
  transcriptPage.style.display = "none";
  transcriptPage.setAttribute("aria-hidden", "true");
}

transcriptClose.addEventListener("click", closeTranscriptPage);

transcriptCopy.addEventListener("click", () => {
  if (!currentTranscriptFilename) return;
  const text = getTranscriptText(transcriptionStatuses[currentTranscriptFilename]);
  copyText(text, transcriptCopy);
});

window.voiceMemo.onTranscriptionsUpdated(() => {
  loadTranscriptionStatuses();
});

transcribeAllBtn.addEventListener("click", async () => {
  transcribeAllBtn.disabled = true;
  transcribeAllBtn.textContent = "Transcribing all...";
  try {
    await window.voiceMemo.transcribeAll();
  } finally {
    loadTranscriptionStatuses();
    setTimeout(() => {
      transcribeAllBtn.disabled = false;
      transcribeAllBtn.textContent = "Transcribe All";
    }, 2000);
  }
});

deleteDialog.addEventListener("click", (e) => {
  if (e.target === deleteDialog) {
    deleteDialog.style.display = "none";
    pendingDeleteFilename = null;
  }
});

loadRecordings();
loadTranscriptionStatuses();
setInterval(loadTranscriptionStatuses, 5000);
