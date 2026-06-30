const fs = require("fs");
const path = require("path");
const https = require("https");
const { execSync } = require("child_process");
const os = require("os");
const { pipeline } = require("stream/promises");
const { createReadStream, createWriteStream } = require("fs");

const PLATFORM = os.platform();
const ARCH = os.arch();
const BIN_DIR = path.join(__dirname, "..", "bin");

const FFMPEG_URLS = {
  win32: {
    x64: "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
  },
  darwin: {
    x64: "https://evermeet.cx/ffmpeg/getrelease/zip",
    arm64: "https://evermeet.cx/ffmpeg/getrelease/zip",
  },
  linux: {
    x64: "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz",
    arm64: "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz",
  },
};

if (!fs.existsSync(BIN_DIR)) {
  fs.mkdirSync(BIN_DIR, { recursive: true });
}

const ffmpegExe = PLATFORM === "win32" ? "ffmpeg.exe" : "ffmpeg";
const ffmpegPath = path.join(BIN_DIR, ffmpegExe);

if (fs.existsSync(ffmpegPath)) {
  console.log("ffmpeg already exists at", ffmpegPath);
  process.exit(0);
}

console.log("Downloading ffmpeg...");

const url = FFMPEG_URLS[PLATFORM]?.[ARCH];
if (!url) {
  console.error(`Unsupported platform: ${PLATFORM}-${ARCH}`);
  console.log("Install ffmpeg manually and place in bin/ directory.");
  process.exit(0);
}

const isZip = url.endsWith(".zip");
const archivePath = path.join(BIN_DIR, `ffmpeg-download.${isZip ? "zip" : "tar.xz"}`);

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const follow = (url) => {
      const file = fs.createWriteStream(dest);
      https
        .get(url, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            file.close();
            fs.unlinkSync(dest);
            follow(res.headers.location);
            return;
          }
          if (res.statusCode !== 200) {
            file.close();
            fs.unlinkSync(dest);
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          res.pipe(file);
          file.on("finish", () => {
            file.close();
            resolve();
          });
        })
        .on("error", (err) => {
          file.close();
          if (fs.existsSync(dest)) fs.unlinkSync(dest);
          reject(err);
        });
    };
    follow(url);
  });
}

function extractZipWindows(archivePath, binDir, ffmpegExe) {
  const extractDir = path.join(binDir, "_ffmpeg_extract");
  if (!fs.existsSync(extractDir)) fs.mkdirSync(extractDir, { recursive: true });

  execSync(
    `powershell -Command "Expand-Archive -Path '${archivePath}' -DestinationPath '${extractDir}' -Force"`,
    { stdio: "inherit" }
  );

  function findFile(dir, name) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = findFile(full, name);
        if (found) return found;
      } else if (entry.name === name) {
        return full;
      }
    }
    return null;
  }

  const found = findFile(extractDir, ffmpegExe);
  if (found) {
    fs.copyFileSync(found, path.join(binDir, ffmpegExe));
  }

  fs.rmSync(extractDir, { recursive: true, force: true });
}

function extractZipCrossPlatform(archivePath, binDir, ffmpegExe) {
  if (PLATFORM === "win32") {
    extractZipWindows(archivePath, binDir, ffmpegExe);
  } else {
    const yauzl = require("yauzl");
    yauzl.open(archivePath, { lazyEntries: true }, (err, zipfile) => {
      if (err) throw err;
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (/\/$/.test(entry.fileName)) {
          zipfile.readEntry();
        } else if (entry.fileName.endsWith(ffmpegExe)) {
          zipfile.openReadStream(entry, (err, readStream) => {
            const outPath = path.join(binDir, ffmpegExe);
            const writeStream = createWriteStream(outPath);
            readStream.pipe(writeStream);
            writeStream.on("close", () => {
              fs.chmodSync(outPath, 0o755);
              zipfile.readEntry();
            });
          });
        } else {
          zipfile.readEntry();
        }
      });
    });
  }
}

(async () => {
  try {
    await download(url, archivePath);
    console.log("Download complete. Extracting...");

    if (isZip) {
      if (PLATFORM === "win32") {
        extractZipWindows(archivePath, BIN_DIR, ffmpegExe);
      } else {
        const tmpDir = path.join(BIN_DIR, "_ffmpeg_extract");
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
        execSync(`unzip -o "${archivePath}" -d "${tmpDir}"`, { stdio: "inherit" });

        function findFile(dir, name) {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              const found = findFile(full, name);
              if (found) return found;
            } else if (entry.name === name) {
              return full;
            }
          }
          return null;
        }

        const found = findFile(tmpDir, ffmpegExe);
        if (found) {
          fs.copyFileSync(found, path.join(BIN_DIR, ffmpegExe));
          fs.chmodSync(path.join(BIN_DIR, ffmpegExe), 0o755);
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } else {
      execSync(`tar xf "${archivePath}" -C "${BIN_DIR}" --strip-components=1 --wildcards "*/ffmpeg"`, {
        stdio: "inherit",
      });
      fs.chmodSync(ffmpegPath, 0o755);
    }

    if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);

    if (fs.existsSync(ffmpegPath)) {
      console.log("ffmpeg installed at", ffmpegPath);
    } else {
      console.error("ffmpeg binary not found after extraction.");
      console.log("Install ffmpeg manually and place in bin/ directory.");
    }
  } catch (err) {
    console.error("ffmpeg download failed:", err.message);
    console.log("Install ffmpeg manually and place in bin/ directory.");
    console.log("App will use system ffmpeg if available.");
  }
})();
