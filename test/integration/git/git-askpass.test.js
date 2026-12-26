const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { fromUserAskpass } = require("../../../src/git/auth/askpass");
const GitAuthBroker = require("../../../src/git/auth/auth-broker");

describe("Git askpass delegation", () => {
  it("passes prompt and program punctuation as literal arguments", async () => {
    const directory = globalThis.createTempDirectory("git-askpass-delegation");
    const program = path.join(directory, "helper's script.sh");
    fs.writeFileSync(program, '#!/bin/sh\nprintf "%s" "$1"\n');
    fs.chmodSync(program, 0o700);
    const message = "Password for 'https://user@host': $(printf injected); ' and \\ quotes";
    const broker = new GitAuthBroker();
    try {
      await broker.ensureStarted();
      const shell = broker.getEnvironment({}).env.LUMINE_GIT_AUTH_SHELL;
      assert.equal(
        await fromUserAskpass({
          program: program.replace(/\\/g, "/"),
          message,
          cwd: directory,
          shell,
        }),
        message,
      );
    } finally {
      await broker.terminate();
    }
  });
});
