"use strict";

const { createHmac, timingSafeEqual } = require("node:crypto");
const { isAbsolute } = require("node:path");

// Grant access to one path for this renderer generation. A path in an img
// attribute is not authority to read a neighbouring file. Avoid a synchronous
// IPC round trip per image or an ever-growing main-process URL registry.
function signature(key, resource) {
  return createHmac("sha256", key).update(resource).digest();
}

function mediaURL(filePath, key) {
  if (!isAbsolute(filePath) || filePath.includes("\0"))
    throw new TypeError("Expected an absolute local media path");
  const resource = Buffer.from(filePath).toString("base64url");
  const token = signature(key, resource).toString("base64url");
  return `lumine-media://local/${token}/${resource}`;
}

function mediaPath(url, key) {
  if (
    !key ||
    url.protocol !== "lumine-media:" ||
    url.host !== "local" ||
    url.username ||
    url.password
  )
    return null;
  const match = /^\/([\w-]{43})\/([\w-]+)$/.exec(url.pathname);
  if (!match) return null;
  const [, token, resource] = match;
  const expected = signature(key, resource).toString("base64url");
  if (!timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return null;
  return Buffer.from(resource, "base64url").toString();
}

module.exports = { mediaURL, mediaPath };
