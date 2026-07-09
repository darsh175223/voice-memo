const { spawn, execSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");

loadEnvFile();

const RIVA_SERVER = process.env.RIVA_SERVER || "grpc.nvcf.nvidia.com:443";
const RIVA_FUNCTION_ID = process.env.RIVA_FUNCTION_ID || "b702f636-f60c-4a3d-a6f4-f3568c13bd7d";
const DEFAULT_LANGUAGE = "en";

function loadEnvFile() {
  const envPaths = [
    path.join(process.cwd(), ".env"),
    path.join(__dirname, "..", "..", ".env"),
  ];

  for (const envPath of envPaths) {
    if (!fs.existsSync(envPath)) continue;
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
    return;
  }
}

function getPythonClientsDir() {
  return path.join(__dirname, "..", "..", "python-clients");
}

function getTranscribeScriptPath() {
  return path.join(getPythonClientsDir(), "scripts", "asr", "transcribe_file_offline.py");
}

function findPython() {
  const candidates = ["python", "python3", "py"];
  for (const cmd of candidates) {
    try {
      const out = execSync(`${cmd} --version`, { encoding: "utf8", timeout: 5000 });
      if (/python\s*3/i.test(out)) return cmd;
    } catch (_) {}
  }
  return "python";
}

function convertToWav(inputPath, ffmpegPath) {
  return new Promise((resolve, reject) => {
    const wavPath = path.join(
      os.tmpdir(),
      `voice-memo-riva-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`
    );

    const args = [
      "-i", inputPath,
      "-ac", "1",
      "-ar", "16000",
      "-sample_fmt", "s16",
      "-y",
      wavPath,
    ];

    const child = spawn(ffmpegPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    child.on("close", (code) => {
      if (code !== 0) {
        if (fs.existsSync(wavPath)) {
          try { fs.unlinkSync(wavPath); } catch (_) {}
        }
        reject(new Error(`ffmpeg WAV conversion failed: ${stderr.trim()}`));
        return;
      }
      if (!fs.existsSync(wavPath)) {
        reject(new Error("ffmpeg WAV conversion produced no output file."));
        return;
      }
      resolve(wavPath);
    });

    child.on("error", (err) => {
      if (fs.existsSync(wavPath)) {
        try { fs.unlinkSync(wavPath); } catch (_) {}
      }
      reject(new Error(`Failed to start ffmpeg: ${err.message}`));
    });
  });
}

async function transcribeWithRiva(filePath, languageCode, ffmpegPath) {
  const lang = languageCode || DEFAULT_LANGUAGE;
  const scriptPath = getTranscribeScriptPath();
  const rivaApiKey = process.env.RIVA_API_KEY;

  if (!rivaApiKey) {
    throw new Error("RIVA_API_KEY is not configured. Add it to an ignored .env file.");
  }

  if (!fs.existsSync(scriptPath)) {
    throw new Error("Riva Python client not found. Run: npm run setup-riva");
  }

  const ffmpeg = ffmpegPath && fs.existsSync(ffmpegPath) ? ffmpegPath : "ffmpeg";

  let wavPath = null;
  let inputFile = filePath;

  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".wav") {
    wavPath = await convertToWav(filePath, ffmpeg);
    inputFile = wavPath;
  }

  try {
    return await new Promise((resolve, reject) => {
      const pythonCmd = findPython();
      const args = [
        scriptPath,
        "--server", RIVA_SERVER,
        "--use-ssl",
        "--metadata", "function-id", RIVA_FUNCTION_ID,
        "--metadata", "authorization", `Bearer ${rivaApiKey}`,
        "--language-code", lang,
        "--input-file", inputFile,
      ];

      const child = spawn(pythonCmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (data) => {
        stdout += data.toString();
      });

      child.stderr.on("data", (data) => {
        stderr += data.toString();
      });

      child.on("close", (code) => {
        if (code !== 0) {
          const errMsg = stderr.trim() || `Riva transcription exited with code ${code}`;
          reject(new Error(errMsg));
          return;
        }

        const stdoutStr = stdout.trim();
        if (!stdoutStr) {
          reject(new Error("Riva returned empty transcription."));
          return;
        }

        const finalTranscriptPrefix = "Final transcript:";
        const parts = stdoutStr.split(finalTranscriptPrefix);
        if (parts.length > 1) {
          const text = parts.slice(1).join(finalTranscriptPrefix).trim();
          if (text) {
            resolve(text);
            return;
          }
        }

        try {
          const jsonPart = parts[0].trim();
          const responseObj = JSON.parse(jsonPart);
          let text = "";
          if (responseObj.results) {
            for (const result of responseObj.results) {
              if (result.alternatives && result.alternatives.length > 0) {
                text += result.alternatives[0].transcript || "";
              }
            }
          }
          if (text.trim()) {
            resolve(text.trim());
            return;
          }
        } catch (e) {}

        resolve(stdoutStr);
      });

      child.on("error", (err) => {
        reject(new Error(`Failed to start Python transcription: ${err.message}`));
      });
    });
  } finally {
    if (wavPath && fs.existsSync(wavPath)) {
      try { fs.unlinkSync(wavPath); } catch (_) {}
    }
  }
}

process.on("message", async (msg) => {
  if (msg.type === "transcribe") {
    const { filePath, filename, languageCode, ffmpegPath } = msg;

    try {
      const text = await transcribeWithRiva(filePath, languageCode, ffmpegPath);
      process.send({ ok: true, text });
    } catch (err) {
      process.send({ ok: false, error: err.message || String(err) });
    }
  }
});
