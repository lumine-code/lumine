const { spawn } = require("node:child_process");
const fs = require("fs");
const { terminateOwnedProcess } = require("../../platform/process/process-tree");

// Runs the system git binary via child_process for GitRunner. The exec contract
// keeps the rest of the git stack unchanged: `exec(args, workingDirectory,
// options)` resolves to `{exitCode, stdout, stderr}` and rejects with an
// `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`-coded error when stdout exceeds `maxBuffer`
// (GitRepository.getDiff maps that to ERR_GIT_DIFF_TOO_LARGE). Supported options:
// env, unsetEnv, stdin, encoding ("buffer" for a Buffer stdout), maxBuffer,
// signal, and killSignal.

const MAX_BUFFER_EXCEEDED_CODE = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

function abortError() {
  const error = new Error("The Git operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function terminationOptions(killSignal) {
  if (process.platform === "win32") return { scope: "tree" };
  if (killSignal === "SIGKILL") return { scope: "group" };
  return { scope: "group", initialSignal: killSignal || "SIGTERM", graceMs: 1000 };
}

async function pathIsMissing(filePath, { directory = false } = {}) {
  if (!filePath) return false;
  try {
    const stat = await fs.promises.stat(filePath);
    return directory && !stat.isDirectory();
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR";
  }
}

async function classifySpawnError(error, gitPath, workingDirectory) {
  if (error?.code !== "ENOENT") return error;

  if (await pathIsMissing(workingDirectory, { directory: true })) {
    error.code = "ERR_GIT_WORKING_DIRECTORY_NOT_FOUND";
    error.workingDirectory = workingDirectory;
    error.message = `Git working directory no longer exists: ${workingDirectory}`;
    return error;
  }

  // Node reports ENOENT for an absent command, a missing shebang interpreter,
  // and other failures to load the executable. Once cwd is known to exist,
  // all of them are actionable as an unusable Git executable; stat(gitPath)
  // cannot distinguish those cases.
  error.code = "ERR_GIT_EXECUTABLE_NOT_FOUND";
  error.gitPath = gitPath;
  error.message = `Git executable could not be started: ${gitPath || "git"}`;
  return error;
}

function childEnvironment(options) {
  if (!options.env && !options.unsetEnv) return process.env;

  const environment = { ...process.env };
  if (options.unsetEnv) {
    const canonicalName =
      process.platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
    const namesToUnset = new Set(options.unsetEnv.map(canonicalName));
    for (const name of Object.keys(environment)) {
      if (namesToUnset.has(canonicalName(name))) delete environment[name];
    }
  }
  Object.assign(environment, options.env);
  return environment;
}

function createGitExec(gitPath, spawnGit = spawn) {
  return function exec(args, workingDirectory, options = {}) {
    return new Promise((resolve, reject) => {
      const { signal, killSignal } = options;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const encoding = options.encoding === "buffer" ? "buffer" : "utf8";
      const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;

      let child;
      try {
        child = spawnGit(gitPath, args, {
          cwd: workingDirectory,
          env: childEnvironment(options),
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } catch (error) {
        classifySpawnError(error, gitPath, workingDirectory).then(reject, reject);
        return;
      }

      let finishing = false;
      let streamsClosed = false;
      const terminateTree = async () => {
        if (finishing) return;
        finishing = true;
        const { verified, error: cause } = await terminateOwnedProcess(
          child,
          terminationOptions(killSignal),
        );
        // Git may finish successfully before taskkill can find it. Require
        // both its own exit and closed pipes before treating 128 as that race.
        const completedBeforeSweep =
          cause?.helperExitCode === 128 &&
          cause.exitedBeforeFallback &&
          child.exitCode === 0 &&
          streamsClosed;
        // A failed sweep may leave an inherited pipe open indefinitely. Once
        // the helper gives up, release our handles and fail the pending writes.
        const unverified = !verified && cause != null && !completedBeforeSweep;
        if (unverified) {
          stdoutChunks.length = 0;
          stderrChunks.length = 0;
          child.stdin?.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
        } else if (!streamsClosed) {
          // A descendant can outlive Git without holding its pipes open. Wait
          // for both the sweep and the streams before releasing the write turn.
          await new Promise((resolve) => child.once("close", resolve));
        }
        signal?.removeEventListener("abort", terminateTree);
        const error = signal?.aborted
          ? abortError()
          : Object.assign(new Error(`git output exceeded the maxBuffer of ${maxBuffer} bytes`), {
              code: MAX_BUFFER_EXCEEDED_CODE,
            });
        if (cause && !completedBeforeSweep) error.cause = cause;
        if (unverified) {
          error.terminationUnverified = true;
          error.message += `. ${cause.message}`;
        }
        reject(error);
      };

      const capture = (stream) => {
        const chunks = [];
        let length = 0;
        stream.on("data", (chunk) => {
          if (finishing) return;
          length += chunk.length;
          if (length > maxBuffer) terminateTree();
          else chunks.push(chunk);
        });
        return chunks;
      };
      const stdoutChunks = capture(child.stdout);
      const stderrChunks = capture(child.stderr);

      child.on("error", (error) => {
        if (finishing) return;
        finishing = true;
        signal?.removeEventListener("abort", terminateTree);
        classifySpawnError(error, gitPath, workingDirectory).then(reject, reject);
      });

      child.once("close", (code) => {
        streamsClosed = true;
        if (finishing) return;
        finishing = true;
        signal?.removeEventListener("abort", terminateTree);
        const stdoutBuffer = Buffer.concat(stdoutChunks);
        resolve({
          exitCode: code == null ? 1 : code,
          stdout: encoding === "buffer" ? stdoutBuffer : stdoutBuffer.toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });

      if (signal?.aborted) terminateTree();
      else signal?.addEventListener("abort", terminateTree, { once: true });

      // Feed stdin (commit messages, patches, `update-index --index-info`) then
      // close it. Ignore EPIPE if git exits before reading all of it.
      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(options.stdin != null ? options.stdin : undefined);
      }
    });
  };
}

module.exports = { createGitExec };
