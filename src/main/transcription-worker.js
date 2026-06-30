const path = require("path");
const fs = require("fs");
const os = require("os");
const ffmpeg = require("fluent-ffmpeg");

process.on("message", async (msg) => {
  if (msg.type === "transcribe") {
    const { filePath, filename, modelName, cacheDir, ffmpegPath } = msg;
    
    // Dynamically import @xenova/transformers since it is an ES Module
    const { env, pipeline } = await import("@xenova/transformers");
    
    // Set cache directory
    env.cacheDir = cacheDir;
    
    // Disable downloading local files warning/checks if needed
    env.allowLocalFiles = false;
    
    let tempPcmPath = null;
    try {
      // 1. Decode audio to Float32Array PCM
      if (path.extname(filename).toLowerCase() !== ".mp3") {
        throw new Error("File format is not matching. Only MP3 recordings are supported.");
      }

      tempPcmPath = path.join(
        os.tmpdir(),
        `voice-memo-worker-${Date.now()}-${Math.random().toString(16).slice(2)}.pcm`
      );

      await new Promise((resolve, reject) => {
        const command = ffmpeg(filePath);
        if (fs.existsSync(ffmpegPath)) {
          command.setFfmpegPath(ffmpegPath);
        }
        command
          .audioChannels(1)
          .audioFrequency(16000)
          .format("s16le")
          .save(tempPcmPath)
          .on("end", resolve)
          .on("error", reject);
      });

      const buffer = fs.readFileSync(tempPcmPath);
      const audio = new Float32Array(buffer.length / 2);
      for (let i = 0; i < audio.length; i++) {
        audio[i] = buffer.readInt16LE(i * 2) / 32768;
      }
      
      // Clean up temp PCM file
      if (fs.existsSync(tempPcmPath)) {
        fs.unlinkSync(tempPcmPath);
        tempPcmPath = null;
      }

      // 2. Load pipeline and run transcription
      const transcriber = await pipeline("automatic-speech-recognition", modelName);
      const output = await transcriber(audio, {
        chunk_length_s: 30,
        stride_length_s: 5,
      });

      const text = Array.isArray(output)
        ? output.map((item) => item.text || "").join("\n").trim()
        : (output.text || "").trim();

      process.send({ ok: true, text });
    } catch (err) {
      if (tempPcmPath && fs.existsSync(tempPcmPath)) {
        try { fs.unlinkSync(tempPcmPath); } catch (_) {}
      }
      process.send({ ok: false, error: err.message || String(err) });
    }
  }
});
