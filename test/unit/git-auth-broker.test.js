const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const net = require("net");
const fs = require("fs");

const GitAuthBroker = require("../../src/git-auth-broker");

// Connect to the broker's prompt socket the way a helper script does, send a
// JSON query, and resolve with the JSON reply (or reject if the socket closes
// without one).
async function requestPrompt(broker, query, { session } = {}) {
  const ownedSession = session ? null : await broker.createSession();
  session ||= ownedSession;
  query = { ...query, session: session.env.LUMINE_GIT_AUTH_SESSION };
  const address = broker.getAddress();
  const tcp = /^tcp:(\d+)$/.exec(address);
  const options = tcp
    ? { port: Number(tcp[1]), host: "127.0.0.1", allowHalfOpen: true }
    : { path: /^unix:(.+)$/.exec(address)[1], allowHalfOpen: true };

  try {
    return await new Promise((resolve, reject) => {
      const socket = net.connect(options, () => {
        let payload = "";
        socket.on("data", (chunk) => {
          payload += chunk;
        });
        socket.on("end", () => {
          try {
            resolve(JSON.parse(payload));
          } catch (error) {
            reject(error);
          }
        });
        socket.end(JSON.stringify(query), "utf8");
      });
      socket.setEncoding("utf8");
      socket.on("error", reject);
      socket.on("close", () => reject(new Error("Credential connection closed")));
    });
  } finally {
    ownedSession?.dispose();
  }
}

describe("GitAuthBroker", () => {
  let broker;

  afterEach(async () => {
    if (broker) {
      await broker.terminate();
      broker = null;
    }
  });

  it("materializes askpass-only helper scripts and env, with no credential helper", async () => {
    broker = new GitAuthBroker();
    await broker.ensureStarted();

    for (const name of ["askpass.js", "askpass.sh", "ssh-wrapper.sh", "gpg-wrapper.sh"]) {
      assert.equal(fs.existsSync(require("path").join(broker.tempDirectory, name)), true);
    }

    const { env, config } = broker.getEnvironment({ workingDirectory: "/repo" });
    assert.match(env.GIT_ASKPASS, /askpass\.sh$/);
    assert.equal(env.SSH_ASKPASS, env.GIT_ASKPASS);
    assert.equal(env.LUMINE_GIT_AUTH_SOCK, broker.getAddress());
    // Storage is delegated to git's own helpers: the broker adds none.
    assert.equal(config, undefined);
    assert.match(broker.getGpgConfig()["gpg.program"], /gpg-wrapper\.sh$/);
  });

  it("composes a signing environment that routes the passphrase through askpass", async () => {
    broker = new GitAuthBroker();
    await broker.ensureStarted();

    const { env, config } = broker.getSigningEnvironment({ workingDirectory: "/repo" });
    // The wrapper collects the passphrase with GIT_ASKPASS, so the askpass
    // environment must ride along with the gpg.program override.
    assert.match(env.GIT_ASKPASS, /askpass\.sh$/);
    assert.equal(env.LUMINE_GIT_AUTH_GPG_PROMPT, "1");
    assert.match(config["gpg.program"], /gpg-wrapper\.sh$/);
  });

  it("answers a prompt with the value the handler produces", async () => {
    const prompts = [];
    broker = new GitAuthBroker({
      promptForInput: async (query) => {
        prompts.push(query);
        return { password: "hunter2" };
      },
    });
    await broker.ensureStarted();

    const reply = await requestPrompt(broker, { kind: "askpass", prompt: "Password:", pid: 123 });
    assert.equal(reply.password, "hunter2");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].prompt, "Password:");
  });

  it("emits did-cancel with the helper pid when the handler rejects", async () => {
    broker = new GitAuthBroker({ promptForInput: () => Promise.reject(new Error("cancelled")) });
    await broker.ensureStarted();

    const cancelled = new Promise((resolve) => broker.onDidCancel((info) => resolve(info)));
    requestPrompt(broker, { prompt: "x", pid: 77 }).catch(() => {});

    assert.equal((await cancelled).handlerPid, 77);
  });

  it("removes the helper directory on terminate", async () => {
    broker = new GitAuthBroker();
    await broker.ensureStarted();
    const directory = broker.tempDirectory;
    assert.equal(fs.existsSync(directory), true);

    await broker.terminate();
    assert.equal(fs.existsSync(directory), false);
    broker = null;
  });

  it("rolls back failed startup and allows a clean retry", async (t) => {
    const failure = new Error("Cannot copy helper");
    const filesystem = {
      mkdtemp: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })("virtual-helper-directory"),
      ),
      copyFile: t.mock.fn(
        ((value) => () => {
          return Promise.reject(value);
        })(failure),
      ),
      chmod: t.mock.fn(async () => {}),
      rm: t.mock.fn(async () => {}),
    };
    broker = new GitAuthBroker({ filesystem });
    await assert.rejects(
      broker.ensureStarted(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    assert.deepEqual(
      filesystem.rm.mock.calls.map((call) => call.arguments),
      [
        [
          "virtual-helper-directory",
          {
            recursive: true,
            force: true,
          },
        ],
      ],
    );
    assert.equal(broker.server, null);
    filesystem.copyFile.mock.mockImplementation(async () => {});
    t.mock.method(
      broker,
      "listen",
      ((value) => () => {
        return Promise.resolve(value);
      })({ address: () => ({ port: 1 }), listening: false }),
    );
    await broker.ensureStarted();
    assert.equal(broker.getAddress(), "tcp:1");
  });

  it("terminates a pending startup before publishing a socket", async (t) => {
    let completeDirectory;
    const filesystem = {
      mkdtemp: () =>
        new Promise((resolve) => {
          completeDirectory = resolve;
        }),
      rm: t.mock.fn(async () => {}),
    };
    const createServer = t.mock.fn();
    broker = new GitAuthBroker({ filesystem, createServer });
    const starting = broker.ensureStarted().catch((error) => error);
    const stopped = broker.terminate();
    completeDirectory("provisional-helper-directory");
    assert.equal((await starting).code, "ABORT_ERR");
    await stopped;
    assert.ok(!(createServer.mock.callCount() > 0));
    assert.deepEqual(
      filesystem.rm.mock.calls.map((call) => call.arguments),
      [
        [
          "provisional-helper-directory",
          {
            recursive: true,
            force: true,
          },
        ],
      ],
    );
    await assert.rejects(broker.ensureStarted(), { code: "ABORT_ERR" });
  });

  it("rolls back a socket listen error", async (t) => {
    const failure = new Error("Socket unavailable");
    const server = new (require("events").EventEmitter)();
    server.listen = () => queueMicrotask(() => server.emit("error", failure));
    broker = new GitAuthBroker({ createServer: () => server });
    const remove = t.mock.method(broker.filesystem, "rm");
    await assert.rejects(
      broker.ensureStarted(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    assert.ok(remove.mock.callCount() > 0);
    assert.equal(broker.tempDirectory, null);
  });

  it("aborts the credential prompt when its operation is cancelled", async () => {
    let entered;
    const prompting = new Promise((resolve) => {
      entered = resolve;
    });
    let promptSignal;
    broker = new GitAuthBroker({
      promptForInput: (_query, { signal }) => {
        promptSignal = signal;
        entered();
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    });
    const controller = new AbortController();
    const session = await broker.createSession({ signal: controller.signal });
    const request = requestPrompt(broker, { prompt: "Password:" }, { session }).catch(
      (error) => error,
    );
    await prompting;
    controller.abort();
    assert.equal((await request) instanceof Error, true);
    assert.equal(promptSignal.aborted, true);
    session.dispose();
    assert.equal(broker.sessions.size, 0);
  });

  it("terminates active prompts and rejects unknown sessions", async (t) => {
    let entered;
    const prompting = new Promise((resolve) => {
      entered = resolve;
    });
    const promptForInput = t.mock.fn((_query, { signal }) => {
      entered();
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });
    broker = new GitAuthBroker({ promptForInput });
    const session = await broker.createSession();
    await assert.rejects(
      requestPrompt(
        broker,
        { prompt: "Password:" },
        { session: { env: { LUMINE_GIT_AUTH_SESSION: "unknown" } } },
      ),
    );
    assert.ok(!(promptForInput.mock.callCount() > 0));
    const request = requestPrompt(broker, { prompt: "Password:" }, { session }).catch(
      (error) => error,
    );
    await prompting;
    await broker.terminate();
    assert.equal((await request) instanceof Error, true);
    assert.equal(broker.connections.size, 0);
    assert.equal(broker.sessions.size, 0);
  });
});
