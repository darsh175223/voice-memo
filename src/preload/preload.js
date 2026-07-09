const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("voiceMemo", {
  getRecordings: () => ipcRenderer.invoke("get-recordings"),
  saveRecording: (audioData, customName) =>
    ipcRenderer.invoke("save-recording", { audioData, customName }),
  deleteRecording: (filename) =>
    ipcRenderer.invoke("delete-recording", { filename }),
  getRecordingPath: (filename) =>
    ipcRenderer.invoke("get-recording-path", { filename }),
  getTranscriptionStatuses: () => ipcRenderer.invoke("get-transcription-statuses"),
  getTranscription: (filename) =>
    ipcRenderer.invoke("get-transcription", { filename }),
  retryTranscription: (filename) =>
    ipcRenderer.invoke("retry-transcription", { filename }),
  skipTranscription: (filename) =>
    ipcRenderer.invoke("skip-transcription", { filename }),
  transcribeAll: () =>
    ipcRenderer.invoke("transcribe-all"),
  onTranscriptionsUpdated: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("transcriptions-updated", listener);
    return () => ipcRenderer.removeListener("transcriptions-updated", listener);
  },
  startRecordingSession: (sessionId, customName) =>
    ipcRenderer.invoke("start-recording-session", { sessionId, customName }),
  addRecordingChunk: (sessionId, chunkData, chunkIndex) =>
    ipcRenderer.invoke("add-recording-chunk", { sessionId, chunkData, chunkIndex }),
  addTranscriptionChunk: (sessionId, chunkData, chunkIndex) =>
    ipcRenderer.invoke("add-transcription-chunk", { sessionId, chunkData, chunkIndex }),
  finishRecordingSession: (sessionId) =>
    ipcRenderer.invoke("finish-recording-session", { sessionId }),
});
