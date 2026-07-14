const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const PYTHON_CLIENTS_DIR = path.join(__dirname, "..", "python-clients");

function findPython() {
  const candidates = ["python", "python3", "py"];
  for (const cmd of candidates) {
    try {
      const out = execSync(`${cmd} --version`, { encoding: "utf8", stderr: "ignore" });
      if (/python\s*3/i.test(out)) return cmd;
    } catch (_) {}
  }
  return null;
}

async function setup() {
  console.log("Setting up Riva Python client...");

  const pythonCmd = findPython();
  if (!pythonCmd) {
    console.error("Error: Python 3 is not installed or not in PATH.");
    process.exit(1);
  }

  console.log(`Using Python command: ${pythonCmd}`);

  try {
    console.log("Installing nvidia-riva-client package...");
    execSync(`${pythonCmd} -m pip install nvidia-riva-client`, { stdio: "inherit" });
  } catch (err) {
    console.error("Failed to install nvidia-riva-client. Trying without '-m pip'...");
    try {
      execSync("pip install nvidia-riva-client", { stdio: "inherit" });
    } catch (err2) {
      console.error("Failed to install nvidia-riva-client. Please install it manually: pip install nvidia-riva-client");
      process.exit(1);
    }
  }

  if (fs.existsSync(PYTHON_CLIENTS_DIR)) {
    console.log("python-clients repository already exists. Skipping clone.");
  } else {
    try {
      console.log("Cloning Riva python-clients repository...");
      execSync(`git clone https://github.com/nvidia-riva/python-clients.git "${PYTHON_CLIENTS_DIR}"`, { stdio: "inherit" });
    } catch (err) {
      console.error("Failed to clone python-clients repository. Please clone it manually: git clone https://github.com/nvidia-riva/python-clients.git");
      process.exit(1);
    }
  }

  console.log("Riva setup complete!");
}

setup().catch((err) => {
  console.error("Riva setup failed:", err);
  process.exit(1);
});
