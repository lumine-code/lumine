const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const DOCUMENT_SECTIONS = new Set(["readmes", "licenses"]);
const DOCUMENT_CACHE_ENTRIES = 50;
const DOCUMENT_INDEX_VERSION = 1;
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BODY_SUFFIX = ".body.json";
const STAGING_SUFFIX = ".next";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBodyId(value) {
  return typeof value === "string" && FILE_ID.test(value);
}

async function readJson(filePath) {
  let serialized;
  try {
    serialized = await fs.promises.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

async function writeIndex(filePath, index, canPublish = () => true) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  if (!canPublish()) return false;
  const temporary = `${filePath}.${randomUUID()}${STAGING_SUFFIX}`;
  await writeNewFile(temporary, JSON.stringify(index));
  let published = false;
  try {
    if (!canPublish()) return false;
    // Publication and the last owner check share one main-process turn.
    fs.renameSync(temporary, filePath);
    published = true;
    return true;
  } finally {
    if (!published) await removeFile(temporary);
  }
}

async function writeNewFile(filePath, data) {
  try {
    await fs.promises.writeFile(filePath, data, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") await removeFile(filePath);
    throw error;
  }
}

function removeFile(filePath) {
  return fs.promises.unlink(filePath).catch(() => {});
}

async function discardUnreferencedFiles(indexPath, discardBody = () => false) {
  const directory = path.dirname(indexPath);
  const prefix = `${path.basename(indexPath)}.`;
  const names = await fs.promises.readdir(directory).catch(() => []);
  await Promise.all(
    names
      .filter((name) => {
        if (name.startsWith(prefix) && name.endsWith(STAGING_SUFFIX)) {
          return FILE_ID.test(name.slice(prefix.length, -STAGING_SUFFIX.length));
        }
        return (
          name.endsWith(BODY_SUFFIX) &&
          FILE_ID.test(name.slice(0, -BODY_SUFFIX.length)) &&
          discardBody(name)
        );
      })
      .map((name) => removeFile(path.join(directory, name))),
  );
}

function limitEntries(entries) {
  const recency = (entry) => (Number.isFinite(entry.accessedAt) ? entry.accessedAt : 0);
  return Object.fromEntries(
    Object.entries(entries)
      .sort(([, left], [, right]) => recency(right) - recency(left))
      .slice(0, DOCUMENT_CACHE_ENTRIES),
  );
}

function normalizeDocuments(cache, imported) {
  const documents = { readmes: {} };
  for (const section of DOCUMENT_SECTIONS) {
    if (!isRecord(cache?.[section])) continue;
    documents[section] = limitEntries(
      Object.fromEntries(
        Object.entries(cache[section]).filter(([, entry]) => {
          if (!isRecord(entry)) return false;
          return imported
            ? typeof entry.body === "string"
            : isBodyId(entry.bodyId) && !Object.hasOwn(entry, "body");
        }),
      ),
    );
  }
  return documents;
}

function bodyFiles(documents) {
  const files = new Set();
  for (const section of DOCUMENT_SECTIONS) {
    for (const entry of Object.values(documents?.[section] ?? {})) {
      if (isBodyId(entry?.bodyId)) files.add(`${entry.bodyId}${BODY_SUFFIX}`);
    }
  }
  return files;
}

class DocumentCache {
  #entries;
  #persistedBodies = new Set();
  #deferImport = false;
  hasSnapshot = false;

  constructor(directory, now) {
    this.directory = directory;
    this.indexPath = path.join(directory, "index-v1.json");
    this.now = now;
  }

  async load(readLegacy) {
    if (this.#entries) return this.#entries;
    const stored = await readJson(this.indexPath);
    let entries;
    if (stored === undefined) {
      const legacy = await readLegacy();
      entries = normalizeDocuments(legacy, true);
      this.hasSnapshot = Boolean(legacy);
      if (legacy) {
        // If the optional copy fails, this operation can still use the old
        // data. A later write retries from disk without retaining the bodies.
        if (!this.#deferImport) {
          await this.#persist(entries, () => true).catch(() => {
            this.#deferImport = true;
          });
        }
      } else {
        this.#entries = entries;
      }
    } else {
      this.hasSnapshot =
        stored?.schemaVersion === DOCUMENT_INDEX_VERSION &&
        isRecord(stored.readmes) &&
        (!Object.hasOwn(stored, "licenses") || isRecord(stored.licenses));
      // Protect everything the disk index still references, including entries
      // rejected from the active view or trimmed to the per-section limit.
      this.#persistedBodies = bodyFiles(stored);
      this.#entries = normalizeDocuments(this.hasSnapshot ? stored : null, false);
    }

    // A malformed index is not evidence that its bodies are unreferenced.
    const canSweep = stored === undefined || this.hasSnapshot;
    await discardUnreferencedFiles(
      this.indexPath,
      (name) => canSweep && !this.#persistedBodies.has(name),
    );
    return this.#entries ?? entries;
  }

  async read(snapshot, section, key) {
    const entries = snapshot[section];
    return entries && Object.hasOwn(entries, key) ? this.#readEntry(entries[key]) : null;
  }

  async readAll(snapshot) {
    const documents = {};
    for (const [section, entries] of Object.entries(snapshot)) {
      const items = await Promise.all(
        Object.entries(entries).map(async ([key, entry]) => [key, await this.#readEntry(entry)]),
      );
      documents[section] = Object.fromEntries(items.filter(([, entry]) => entry !== null));
    }
    return documents;
  }

  async update(snapshot, section, key, entry, touch, canPublish) {
    const entries = { ...snapshot[section] };
    const document = touch ? await this.read(snapshot, section, key) : entry;
    if (!document || !canPublish()) return null;
    const accessedAt = this.now();
    const updated = { ...document, accessedAt };
    entries[key] = { ...(touch ? entries[key] : entry), accessedAt };
    const next = { ...snapshot, [section]: limitEntries(entries) };
    if (touch) {
      if (this.#entries) this.#entries = next;
    } else if (!(await this.#persist(next, canPublish))) {
      return null;
    }
    return updated;
  }

  async #readEntry(entry) {
    if (typeof entry.body === "string") return entry;
    const { bodyId, ...metadata } = entry;
    const location = path.join(this.directory, `${bodyId}${BODY_SUFFIX}`);
    const body = await readJson(location).catch(() => null);
    return typeof body === "string" ? { ...metadata, body } : null;
  }

  async #persist(documents, canPublish) {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const created = [];
    const staging = {};
    let published = false;
    try {
      for (const [section, entries] of Object.entries(documents)) {
        const staged = { ...entries };
        for (const [key, entry] of Object.entries(entries)) {
          if (typeof entry.body !== "string") continue;
          if (!canPublish()) return false;
          const { body, ...metadata } = entry;
          const bodyId = randomUUID();
          const location = path.join(this.directory, `${bodyId}${BODY_SUFFIX}`);
          // A new body is immutable once published. The index rename is the
          // commit point, so a failed update leaves its previous body readable.
          await writeNewFile(location, JSON.stringify(body));
          created.push(location);
          staged[key] = { ...metadata, bodyId };
        }
        staging[section] = staged;
      }
      published = await writeIndex(
        this.indexPath,
        { schemaVersion: DOCUMENT_INDEX_VERSION, ...staging },
        canPublish,
      );
      if (!published) return false;

      const liveBodies = bodyFiles(staging);
      const removed = this.#persistedBodies.difference(liveBodies);
      this.#persistedBodies = liveBodies;
      this.#entries = staging;
      this.hasSnapshot = true;
      await Promise.all([...removed].map((name) => removeFile(path.join(this.directory, name))));
      return true;
    } finally {
      if (!published) await Promise.all(created.map(removeFile));
    }
  }
}

module.exports = {
  DOCUMENT_SECTIONS,
  DocumentCache,
  discardUnreferencedFiles,
  readJson,
  writeIndex,
};
