"use strict";

// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");

const commitRecord = require("../storage/record-transaction");

function writer(reply) {
  let database, insert, recordPath;
  function close() {
    database?.close();
    database = insert = recordPath = null;
  }
  function handle(message) {
    try {
      if (message.type === "records") recordPath = message.databasePath;
      else if (message.type === "record" && recordPath) {
        const result = commitRecord(recordPath, message);
        reply({ id: message.id, result });
        return;
      } else if (message.type === "open") {
        database = new DatabaseSync(message.databasePath);
        database.exec("PRAGMA busy_timeout = 5000");
        insert = database.prepare("INSERT OR IGNORE INTO TextSnapshotNodes1 VALUES (?, ?, ?, ?)");
      } else if (message.type === "write") {
        database.exec("BEGIN IMMEDIATE");
        try {
          for (const row of message.rows) insert.run(...row);
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      } else if (message.type === "close") close();
      else throw new Error("Unknown text snapshot request");
      reply({ id: message.id }, message.type === "close");
    } catch (error) {
      reply({
        id: message.id,
        error: error.message,
        code: error.code,
        errcode: error.errcode,
        errstr: error.errstr,
      });
    }
  }
  return { handle, close };
}

function connect(port) {
  const sink = writer((response) => port.postMessage(response));
  port.onmessage = ({ data }) => sink.handle(data);
}

if (typeof process.send === "function") {
  const sink = writer((response, finished) => {
    if (finished) process.send(response, () => process.disconnect());
    else process.send(response);
  });
  process.on("message", sink.handle);
  process.on("disconnect", sink.close);
}

module.exports = { connect };
