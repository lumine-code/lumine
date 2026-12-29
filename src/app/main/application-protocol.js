"use strict";

const path = require("node:path");

const scheme = "lumine-app";
const host = "editor";
// Node's URL.origin is "null" for custom schemes. Compare Electron's native
// initiator against the exact origin, never against an opaque frame's "null".
const origin = `${scheme}://${host}`;
const entry = `${origin}/static/index.html`;

const schemes = [
  { scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
  {
    scheme: "lumine-media",
    privileges: { standard: true, secure: true, corsEnabled: true, stream: true },
  },
  ...["lumine", "lumine-assets"].map((scheme) => ({
    scheme,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  })),
];

function applicationSource(resourcePath) {
  // Only immutable editor resources belong to the Node-enabled document's
  // origin. Package code, user files and previews have separate origins.
  return {
    routes: ["static", "resources/app-icons"].map((directory) => ({
      match: { host, path: `/${directory}/` },
      source: {
        type: "directory",
        root: path.join(resourcePath, directory),
        index: "",
        headers: {
          "Document-Isolation-Policy": "isolate-and-credentialless",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Content-Security-Policy": "frame-ancestors 'none'",
        },
      },
    })),
  };
}

module.exports = { scheme, origin, entry, schemes, applicationSource };
