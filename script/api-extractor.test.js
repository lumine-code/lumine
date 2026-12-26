"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const parser = require("@babel/parser");
const { SCHEMA_VERSION, extractApi } = require("./api-extractor");

const fixturePath = path.join(__dirname, "fixtures", "api-extractor", "modern-api.js");
const objectFixturePath = path.join(__dirname, "fixtures", "api-extractor", "object-api.js");

function sourceWithObjects() {
  return `${fs.readFileSync(fixturePath, "utf8")}\n${fs.readFileSync(objectFixturePath, "utf8")}`;
}

function editorFixture(source = fs.readFileSync(fixturePath, "utf8")) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-api-extractor-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "script"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "lumine",
      productName: "Lumine",
      version: "1.0.0",
      repository: "https://github.com/lumine-code/lumine",
    }),
  );
  fs.writeFileSync(
    path.join(root, "script", "api-sources.json"),
    JSON.stringify({ dependencySources: {}, requiredClasses: [] }),
  );
  fs.writeFileSync(path.join(root, "src", "fixture.js"), source);
  return root;
}

function addDependencyApiSource(root, { requiredClasses = ["Disposable"] } = {}) {
  const packageName = "@fixture/event-kit";
  const packageRoot = path.join(root, "node_modules", "@fixture", "event-kit");
  fs.mkdirSync(path.join(packageRoot, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({
      name: packageName,
      repository: {
        type: "git",
        url: "git+https://github.com/lumine-code/event-kit.git",
      },
    }),
  );
  fs.writeFileSync(
    path.join(packageRoot, "lib", "disposable.js"),
    `/**
 * @public
 * @status essential
 *
 * A handle to a resource that can be disposed.
 */
module.exports = class Disposable {
  /**
   * @public
   * @status public
   *
   * Release the resource.
   */
  dispose() {}
};
`,
  );

  fs.writeFileSync(
    path.join(root, "script", "api-sources.json"),
    JSON.stringify({
      dependencySources: {
        [packageName]: ["lib/disposable.js"],
      },
      requiredClasses,
    }),
  );
}

test("extracts structured JSDoc metadata from modern JavaScript", (context) => {
  const root = editorFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });

  assert.equal(api.schemaVersion, SCHEMA_VERSION);
  assert.equal(api.name, "Lumine");
  assert.equal(api.classes.length, 2);
  assert.equal(api.memberCount, 7);
  const environment = api.classes[0];
  assert.equal(environment.name, "Environment");
  assert.equal(environment.visibility, "Essential");
  assert.equal(environment.description, "The public editor surface.");
  assert.equal(environment.members[0].propertyType, "FixtureService");

  const service = api.classes.find(({ name }) => name === "FixtureService");
  assert.equal(service.visibility, "Extended");
  assert.equal(service.members.length, 5);
  const transform = service.members.find(({ name }) => name === "transform");
  assert.equal(transform.visibility, "Experimental");
  assert.equal(transform.category, "Transformation");
  assert.equal(transform.returnType, "Promise<String>");
  assert.equal(transform.returnDescription, "The transformed value.");
  assert.deepEqual(
    transform.parameters.map(({ name, nested, optional, type }) => ({
      name,
      nested: Boolean(nested),
      optional,
      type,
    })),
    [
      { name: "value", nested: false, optional: false, type: "String" },
      { name: "options", nested: false, optional: true, type: "Object" },
      { name: "options.prefix", nested: true, optional: true, type: "String" },
    ],
  );
  assert.equal(service.members.find(({ name }) => name === "create").static, true);
  assert.equal(service.members.find(({ name }) => name === "ready").kind, "get");
  assert.equal(service.members.find(({ name }) => name === "label").kind, "set");
  assert.equal(
    service.members.some(({ name }) => name === "hidden"),
    false,
  );
  assert.equal(
    service.members.some(({ name }) => name === "undocumented"),
    false,
  );
  assert.equal(api.functions[0].name, "normalize");
  assert.equal(api.functions[0].parameters[0].defaultValue, '""');
});

test("normalizes CRLF input", (context) => {
  const source = fs.readFileSync(fixturePath, "utf8").replace(/\n/g, "\r\n");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  assert.equal(api.memberCount, 7);
});

test("extracts typed error contracts for class methods, object methods and functions", (context) => {
  const source = sourceWithObjects()
    .replace(
      "Transform a value.",
      "Transform a value.\n   * @throws {TypeError} When the value cannot be transformed.",
    )
    .replace(
      "Normalize a value using a separately declared implementation.",
      "Normalize a value using a separately declared implementation.\n   * @exception {Error} When normalization fails.",
    )
    .replace(
      "Render a fixture. See",
      "Render a fixture.\n * @throws {Error} When rendering fails.\n *\n * @desc See",
    );
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  assert.deepEqual(
    api.classes
      .find(({ name }) => name === "FixtureService")
      .members.find(({ name }) => name === "transform").throws,
    [{ type: "TypeError", description: "When the value cannot be transformed." }],
  );
  assert.deepEqual(api.objects[0].members.find(({ name }) => name === "normalize").throws, [
    { type: "Error", description: "When normalization fails." },
  ]);
  assert.deepEqual(api.functions.find(({ name }) => name === "render").throws, [
    { type: "Error", description: "When rendering fails." },
  ]);
});

test("rejects untyped error contracts and validates links in error descriptions", (context) => {
  for (const [tag, expected] of [
    ["@throws When transformation fails.", /@throws.*structured type/],
    ["@throws {Error} See {@link FixtureService#missing}.", /Unresolved JSDoc link/],
  ]) {
    const source = fs
      .readFileSync(fixturePath, "utf8")
      .replace("Transform a value.", `Transform a value.\n   * ${tag}`);
    const root = editorFixture(source);
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => extractApi({ editorRoot: root, parser }), expected);
  }
});

test("requires visibility on documentation containing only an error contract", (context) => {
  for (const tag of ["throws", "exception"]) {
    const source =
      fs.readFileSync(fixturePath, "utf8") +
      `\n/** @${tag} {Error} On failure. */\nfunction fail() {}\n`;
    const root = editorFixture(source);
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(
      () => extractApi({ editorRoot: root, parser }),
      /fail must declare @public or @private/,
    );
  }
});

test("member categories override sections without recategorizing following class members", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace(/\r\n/g, "\n")
    .replace(
      "  /**\n   * @public\n   * @status experimental",
      "  /** @category Values */\n  static defaults = {};\n\n  /**\n   * @public\n   * @status experimental",
    )
    .replace(
      "  /**\n   * @public\n   * @status public\n   *\n   * Whether the service is ready.",
      "  /** @category State */\n\n  /**\n   * @public\n   * @status public\n   *\n   * Whether the service is ready.",
    );
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = extractApi({ editorRoot: root, parser }).classes.find(
    ({ name }) => name === "FixtureService",
  );

  assert.deepEqual(
    service.members.map(({ name, category }) => [name, category]),
    [
      ["create", "Methods"],
      ["transform", "Transformation"],
      ["collect", "Values"],
      ["ready", "State"],
      ["label", "State"],
    ],
  );
});

test("member categories override sections without recategorizing following object members", (context) => {
  const source = sourceWithObjects()
    .replace(/\r\n/g, "\n")
    .replace(
      "  /**\n   * @public\n   * @status public\n   *\n   * Normalize a value using a separately declared implementation.",
      "  /** @category Values */\n\n  /**\n   * @public\n   * @status public\n   *\n   * Normalize a value using a separately declared implementation.",
    )
    .replace(
      "   * Normalize a value using a separately declared implementation.\n",
      "   * Normalize a value using a separately declared implementation.\n   *\n   * @category Normalization\n",
    );
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const object = extractApi({ editorRoot: root, parser }).objects.find(
    ({ name }) => name === "fixtureTools",
  );

  assert.deepEqual(
    object.members.map(({ name, category }) => [name, category]),
    [
      ["version", "Methods"],
      ["normalize", "Normalization"],
      ["ready", "Values"],
    ],
  );
});

test("rejects public members grouped under private implementation sections", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace(
      "class FixtureService {",
      "class FixtureService {\n  /** @category Private Utility Methods */",
    );
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.throws(
    () => extractApi({ editorRoot: root, parser }),
    /FixtureService\.create cannot be grouped under "Private Utility Methods"/,
  );
});

test("records a documented class's superclass", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("class FixtureService {", "class FixtureService extends Environment {");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });

  assert.equal(api.classes.find(({ name }) => name === "FixtureService").superClass, "Environment");
  assert.equal(api.classes.find(({ name }) => name === "Environment").superClass, null);
});

test("extracts documented class fields and keeps their categories local", (context) => {
  const source = fs.readFileSync(fixturePath, "utf8").replace(
    "class FixtureService {",
    `class FixtureService {
  /**
   * @public
   * @status public
   *
   * The shared format version.
   * @type {String}
   * @category Constants
   */
  static VERSION = "1";

  /**
   * @public
   * @status public
   *
   * The instance label.
   * @type {String}
   */
  labelValue = "";
`,
  );
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = extractApi({ editorRoot: root, parser }).classes.find(
    ({ name }) => name === "FixtureService",
  );
  assert.deepEqual(
    service.members
      .slice(0, 3)
      .map(({ name, kind, static: isStatic, signature, category, propertyType }) => ({
        name,
        kind,
        isStatic,
        signature,
        category,
        propertyType,
      })),
    [
      {
        name: "VERSION",
        kind: "property",
        isStatic: true,
        signature: ".VERSION",
        category: "Constants",
        propertyType: "String",
      },
      {
        name: "labelValue",
        kind: "property",
        isStatic: false,
        signature: "::labelValue",
        category: "Properties",
        propertyType: "String",
      },
      {
        name: "create",
        kind: "method",
        isStatic: true,
        signature: ".create()",
        category: "Methods",
        propertyType: null,
      },
    ],
  );
});

test("requires the canonical API source registry", (context) => {
  const root = editorFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(path.join(root, "script", "api-sources.json"));

  assert.throws(
    () => extractApi({ editorRoot: root, parser }),
    /editor checkout has no API source registry/,
  );
});

test("extracts required API classes from dependency source files", (context) => {
  const root = editorFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  addDependencyApiSource(root);

  const api = extractApi({ editorRoot: root, parser });
  const disposable = api.classes.find(({ name }) => name === "Disposable");
  assert.ok(disposable);
  assert.equal(disposable.source, "lib/disposable.js");
  assert.equal(disposable.sourcePath, "lib/disposable.js");
  assert.equal(disposable.repository, "https://github.com/lumine-code/event-kit");
  assert.equal(disposable.members[0].name, "dispose");
});

test("rejects missing required dependency classes", (context) => {
  const root = editorFixture();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  addDependencyApiSource(root, { requiredClasses: ["Disposable", "Emitter"] });

  assert.throws(
    () => extractApi({ editorRoot: root, parser }),
    /Required API classes were not extracted: Emitter/,
  );
});

test("preserves property types without synthesizing descriptions", (context) => {
  const fixture = fs.readFileSync(fixturePath, "utf8").replace(/\r\n/g, "\n");
  for (const input of [fixture, fixture.replace(/\n/g, "\r\n")]) {
    for (const type of ["FixtureService", "Object<string, number>"]) {
      const source = input
        .replace(/ {5}\* The fixture service\.\r?\n {5}\*\r?\n/, "")
        .replace("@type {FixtureService}", `@type {${type}}`);
      const root = editorFixture(source);
      context.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const api = extractApi({ editorRoot: root, parser });
      const property = api.classes[0].members[0];
      assert.equal(property.description, "");
      assert.equal(property.summary, "");
      assert.equal(property.propertyType, type);
    }
  }
});

test("rejects invalid API status values", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("@status essential", "@status stable");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /Invalid @status "stable"/);
});

test("rejects legacy API status tag spellings", (context) => {
  for (const legacyTag of ["api-status", "apistatus"]) {
    const source = fs
      .readFileSync(fixturePath, "utf8")
      .replace("@status essential", `@${legacyTag} essential`);
    const root = editorFixture(source);
    context.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => extractApi({ editorRoot: root, parser }), /must declare @status/);
  }
});

test("rejects return tags without a structured type", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("@returns {Promise<String>}", "@returns");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /must declare a type in braces/);
});

test("rejects links used as property types", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("@type {FixtureService}", "@type {@link FixtureService}");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /structured type in braces/);
});

test("rejects documented parameters that are not declared", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("@param {String} value", "@param {String} missing");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(
    () => extractApi({ editorRoot: root, parser }),
    /Documented parameter "missing" is not declared/,
  );
});

test("maps conceptual parameters documented for a rest wrapper", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace('function normalize(input = "")', "function normalize(...args)");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  assert.deepEqual(
    api.functions[0].parameters.map(({ name, rest }) => ({ name, rest })),
    [{ name: "input", rest: false }],
  );
});

test("maps a documented name onto a destructured parameter", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace('@param {String} [input=""] - Input value.', "@param {Object} [options] - Options.")
    .replace('function normalize(input = "")', "function normalize({ trim = true } = {})");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  assert.equal(api.functions[0].parameters[0].name, "options");
  assert.equal(api.functions[0].parameters[0].source, "{ trim = true } = {}");
});

test("rejects unresolved JSDoc links", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("FixtureService#transform", "FixtureService#missing");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /Unresolved JSDoc link/);
});

test("reports modern JavaScript parse errors", (context) => {
  const source = fs.readFileSync(fixturePath, "utf8").replace("return values;", "return (values;");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /Unable to parse/);
});

test("rejects duplicate documented members", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace("@private", "@public\n   * @status public")
    .replace("hidden()", "collect()");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /Duplicate documented member/);
});

test("preserves source defaults when parameter documentation does not repeat them", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace('@param {String} [input=""] - Input value.', "@param {String} input - Input value.")
    .replace("@param {Object} [options={}]", "@param {Object} [options]");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  const input = api.functions[0].parameters[0];
  assert.equal(input.optional, true);
  assert.equal(input.defaultValue, '""');
  const options = api.classes
    .find(({ name }) => name === "FixtureService")
    .members.find(({ name }) => name === "transform").parameters[1];
  assert.equal(options.optional, true);
  assert.equal(options.defaultValue, "{}");
});

test("uses callable aliases and access paths without treating option fields as arguments", (context) => {
  const root = editorFixture(sourceWithObjects());
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  const render = api.functions.find(({ name }) => name === "render");
  assert.equal(render.accessPath, "lumine.tools.markdown.render");
  assert.equal(render.signature, 'lumine.tools.markdown.render(input = "", options = {})');
  assert.equal(render.parameters.length, 3);
  assert.equal(render.parameters[2].nested, true);
  assert.equal(
    api.functions.some(({ name }) => name === "renderFixture"),
    false,
  );
});

test("keeps a rest wrapper's real signature separate from its logical parameter documentation", (context) => {
  const source = fs
    .readFileSync(fixturePath, "utf8")
    .replace('function normalize(input = "")', "function normalize(...args)");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fn = extractApi({ editorRoot: root, parser }).functions[0];
  assert.equal(fn.signature, "normalize(...args)");
  assert.equal(fn.parameters[0].name, "input");
});

test("extracts public object methods, accessors and properties with their access path", (context) => {
  const root = editorFixture(sourceWithObjects());
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  assert.equal(api.objects.length, 1);
  const object = api.objects[0];
  assert.equal(object.name, "fixtureTools");
  assert.equal(object.accessPath, "lumine.tools.fixtureTools");
  assert.deepEqual(
    object.members.map(({ name }) => name),
    ["version", "normalize", "ready"],
  );
  assert.equal(object.members[0].kind, "property");
  assert.equal(object.members[0].signature, ".version");
  assert.equal(object.members[0].propertyType, "String");
  assert.equal(object.members[1].signature, '.normalize(input = "")');
  assert.equal(object.members[1].parameters[0].optional, true);
  assert.equal(object.members[2].kind, "get");
  assert.equal(object.members[2].signature, ".ready");
  assert.ok(object.members.every(({ static: isStatic }) => isStatic));
  assert.equal(api.memberCount, 11);
});

test("validates links within public objects", (context) => {
  const source = sourceWithObjects().replace("{@link .normalize}", "{@link .missing}");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => extractApi({ editorRoot: root, parser }), /Unresolved JSDoc link/);
});

test("rejects duplicate public object members", (context) => {
  const source = sourceWithObjects().replace("normalize: normalize", "ready: normalize");
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(
    () => extractApi({ editorRoot: root, parser }),
    /Duplicate documented member "fixtureTools.ready"/,
  );
});

test("requires registered public objects to remain in the extracted API", (context) => {
  const root = editorFixture(sourceWithObjects());
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "script", "api-sources.json"),
    JSON.stringify({
      dependencySources: {},
      requiredClasses: [],
      requiredObjects: ["fixtureTools", "missing"],
    }),
  );
  assert.throws(
    () => extractApi({ editorRoot: root, parser }),
    /Required API objects were not extracted: missing/,
  );
});

test("finds documented properties in synchronous private constructor phases only", (context) => {
  const source = fs.readFileSync(fixturePath, "utf8").replace(
    "  constructor() {",
    `  constructor() {
    this.#setup();
    this.#setup();
    this.#later();
    this.publicHelper();
    if (this.condition) this.#conditional();
  }

  #setup(){ this.#createServices(); }
  async #later(){
    /** @public */
    this.delayed = 1;
  }
  publicHelper(){
    /** @public */
    this.other = 1;
  }
  #conditional(){
    /** @public */
    this.maybe = 1;
  }
  #createServices(){`,
  );
  const root = editorFixture(source);
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const api = extractApi({ editorRoot: root, parser });
  assert.deepEqual(
    api.classes[0].members.map((m) => m.name),
    ["fixture"],
  );
  const property = api.classes[0].members[0];
  assert.equal(property.propertyType, "FixtureService");
  assert.match(source.split("\n")[property.line - 1], /this\.fixture =/);
});
