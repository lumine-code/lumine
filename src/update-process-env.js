const childProcess = require("child_process");

const ENVIRONMENT_VARIABLES_TO_PRESERVE = new Set([
  "NODE_ENV",
  "NODE_PATH",
  "CHROME_CRASHPAD_PIPE_NAME",
  "LUMINE_HOME",
  "LUMINE_CHANNEL",
  "LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT",
]);

const PLATFORMS_KNOWN_TO_WORK = new Set(["darwin", "linux"]);
const SHELL_TIMEOUT_MS = 5000;
const SHELL_CLOSE_GRACE_MS = 250;

// Shell command that returns env var=value lines separated by \0s so that
// newlines are handled properly. Note: need to use %c to inject the \0s
// to work with some non GNU awks.
const ENV_COMMAND = "command awk 'BEGIN{for(v in ENVIRON) printf(\"%s=%s%c\", v, ENVIRON[v], 0)}'";

async function updateProcessEnv(launchEnv, platform = process.platform) {
  let envToAssign;
  if (launchEnv) {
    if (shouldGetEnvFromShell(launchEnv, platform)) {
      envToAssign = await getEnvFromShell(launchEnv);
    } else if (launchEnv.PWD || launchEnv.PROMPT || launchEnv.PSModulePath) {
      envToAssign = launchEnv;
    }
  }

  if (envToAssign) {
    for (let key in process.env) {
      if (!ENVIRONMENT_VARIABLES_TO_PRESERVE.has(platform === "win32" ? key.toUpperCase() : key)) {
        delete process.env[key];
      }
    }

    for (let key in envToAssign) {
      const canonicalKey = platform === "win32" ? key.toUpperCase() : key;
      if (
        !ENVIRONMENT_VARIABLES_TO_PRESERVE.has(canonicalKey) ||
        (!process.env[canonicalKey] && envToAssign[key])
      ) {
        process.env[key] = envToAssign[key];
      }
    }
  }
}

function shouldGetEnvFromShell(env, platform = process.platform) {
  if (!PLATFORMS_KNOWN_TO_WORK.has(platform)) {
    return false;
  }

  if (!env || !env.SHELL || env.SHELL.trim() === "") {
    return false;
  }

  const disableSellingOut =
    env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT ||
    process.env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT;

  if (disableSellingOut === "true") {
    return false;
  }

  return true;
}

async function getEnvFromShell(env) {
  const { stdout, error, timedOut } = await new Promise((resolve) => {
    const child = childProcess.spawn(env.SHELL, ["-ilc", ENV_COMMAND], {
      encoding: "utf8",
      detached: true,
      stdio: ["ignore", "pipe", process.stderr],
    });
    const buffers = [];
    let error;
    let timedOut = false;
    let done = false;
    let closeTimer;
    const terminate = () => {
      if (Number.isSafeInteger(child.pid) && child.pid > 0) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch (error) {
          if (error.code === "ESRCH") return;
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // The shell can exit while being signalled.
      }
    };
    const collect = (data) => buffers.push(data);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      process.removeListener("exit", terminate);
      child.removeListener("close", finish);
      child.stdout?.removeListener("data", collect);
      const output = Buffer.concat(buffers);
      const complete = timedOut ? output.subarray(0, output.lastIndexOf(0) + 1) : output;
      resolve({ stdout: complete.toString("utf8"), error, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // A child outside the shell's process group may still hold stdout open.
      closeTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.unref();
        finish();
      }, SHELL_CLOSE_GRACE_MS);
      terminate();
    }, SHELL_TIMEOUT_MS);
    process.once("exit", terminate);
    child.on("error", (spawnError) => {
      error = spawnError;
    });
    child.stdout?.on("data", collect);
    child.once("close", finish);
  });

  if (error) {
    if (error.handle) {
      error.handle();
    }
    console.log(
      "warning: " +
        env.SHELL +
        ' -ilc "' +
        ENV_COMMAND +
        '" failed with signal (' +
        error.signal +
        ")",
    );
    console.log(error);
  }

  if (!stdout || stdout.trim() === "") {
    return null;
  }

  let result = {};
  for (let line of stdout.split("\0")) {
    if (line.includes("=")) {
      let components = line.split("=");
      let key = components.shift();
      let value = components.join("=");
      result[key] = value;
    }
  }
  return timedOut && Object.keys(result).length === 0 ? null : result;
}

module.exports = { updateProcessEnv, shouldGetEnvFromShell };
