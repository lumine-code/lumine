const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const StyleManager = require("../../src/style-manager");

describe("StyleManager", () => {
  let [styleManager, addEvents, removeEvents, updateEvents] = [];

  beforeEach(() => {
    styleManager = new StyleManager({
      configDirPath: temp.mkdirSync("lumine-config"),
    });
    addEvents = [];
    removeEvents = [];
    updateEvents = [];
    styleManager.onDidAddStyleElement((event) => {
      addEvents.push(event);
    });
    styleManager.onDidRemoveStyleElement((event) => {
      removeEvents.push(event);
    });
    styleManager.onDidUpdateStyleElement((event) => {
      updateEvents.push(event);
    });
  });

  afterEach(() => {
    try {
      temp.cleanupSync();
    } catch {
      // Do nothing
    }
  });

  describe("::getUserStyleSheetPath()", () => {
    let configDirPath;

    beforeEach(() => {
      configDirPath = temp.mkdirSync("lumine-config-styles");
      styleManager.initialize({ configDirPath });
    });

    it("uses styles.css for a new user stylesheet", () => {
      assert.equal(styleManager.getUserStyleSheetPath(), path.join(configDirPath, "styles.css"));
    });

    it("uses an existing styles.css", () => {
      const cssStylesheetPath = path.join(configDirPath, "styles.css");
      fs.writeFileSync(cssStylesheetPath, "body { color: var(--text-color); }");

      assert.equal(styleManager.getUserStyleSheetPath(), fs.realpathSync(cssStylesheetPath));
    });
  });

  describe("::addDynamicStyleSheet(name)", () => {
    const selector = 'style[data-dynamic-style="spec"]';
    let host;
    let rules;

    beforeEach(() => {
      host = styleManager.buildStylesElement();
      rules = styleManager.addDynamicStyleSheet("spec");
    });

    afterEach(() => {
      rules.dispose();
      host.remove();
    });

    it("preserves the package cascade and existing CSS rules during incremental updates", () => {
      const font = '@font-face { font-family: Spec; src: local("Arial"); }';
      rules.insertRule(font);
      styleManager.addStyleSheet("a { color: red; }", { priority: 2 });
      styleManager.addStyleSheet("a { color: black; }", { priority: -1 });
      document.head.append(host);
      const style = host.querySelector(selector);
      assert.equal(host.children[1], style);
      const first = style.sheet.cssRules[0];
      assert.equal(first.type, CSSRule.FONT_FACE_RULE);
      assert.throws(() => rules.insertRule("invalid"));
      rules.insertRule(".spec-glyph::before { content: 'x'; }");
      assert.equal(style.sheet.cssRules.length, 2);
      assert.equal(style.sheet.cssRules[0], first);
      assert.deepEqual(updateEvents, []);
      rules.clear();
      assert.equal(style.sheet.cssRules.length, 0);
      rules.dispose();
      assert.equal(host.querySelector(selector), null);
      assert.equal(host.children.length, 2);
    });

    it("releases disconnected sheets and replays only current rules when the host returns", () => {
      document.head.append(host);
      rules.insertRule(".old { color: red; }");
      const retired = host.querySelector(selector).sheet;
      host.remove();
      rules.clear();
      rules.insertRule(".current { color: blue; }");
      assert.equal(retired.cssRules[0].selectorText, ".old");
      document.head.append(host);
      const current = host.querySelector(selector).sheet;
      assert.equal(current.cssRules.length, 1);
      assert.equal(current.cssRules[0].selectorText, ".current");
      host.setAttribute("context", "isolated");
      assert.equal(host.querySelector(selector), null);
      rules.insertRule(".next { color: green; }");
      assert.equal(current.cssRules.length, 1);
      host.removeAttribute("context");
      assert.equal(host.querySelector(selector).sheet.cssRules.length, 2);
    });
  });

  describe("::addStyleSheet(source, params)", () => {
    it("adds a style sheet based on the given source and returns a disposable allowing it to be removed", () => {
      const disposable = styleManager.addStyleSheet("a {color: red}");
      assert.equal(addEvents.length, 1);
      assert.equal(addEvents[0].textContent, "a {color: red}");
      const styleElements = styleManager.getStyleElements();
      assert.equal(styleElements.length, 1);
      assert.equal(styleElements[0].textContent, "a {color: red}");
      disposable.dispose();
      assert.equal(removeEvents.length, 1);
      assert.equal(removeEvents[0].textContent, "a {color: red}");
      assert.equal(styleManager.getStyleElements().length, 0);
    });

    describe("when a sourcePath parameter is specified", () => {
      it("ensures a maximum of one style element for the given source path, updating a previous if it exists", () => {
        styleManager.addStyleSheet("a {color: red}", {
          sourcePath: "/foo/bar",
        });
        assert.equal(addEvents.length, 1);
        assert.equal(addEvents[0].getAttribute("source-path"), "/foo/bar");

        const disposable2 = styleManager.addStyleSheet("a {color: blue}", {
          sourcePath: "/foo/bar",
        });
        assert.equal(addEvents.length, 1);
        assert.equal(updateEvents.length, 1);
        assert.equal(updateEvents[0].getAttribute("source-path"), "/foo/bar");
        assert.equal(updateEvents[0].textContent, "a {color: blue}");
        disposable2.dispose();

        addEvents = [];
        styleManager.addStyleSheet("a {color: yellow}", {
          sourcePath: "/foo/bar",
        });
        assert.equal(addEvents.length, 1);
        assert.equal(addEvents[0].getAttribute("source-path"), "/foo/bar");
        assert.equal(addEvents[0].textContent, "a {color: yellow}");
      });
    });

    describe("when a priority parameter is specified", () => {
      it("inserts the style sheet based on the priority", () => {
        styleManager.addStyleSheet("a {color: red}", { priority: 1 });
        styleManager.addStyleSheet("a {color: blue}", { priority: 0 });
        styleManager.addStyleSheet("a {color: green}", { priority: 2 });
        styleManager.addStyleSheet("a {color: yellow}", { priority: 1 });
        assert.deepEqual(
          styleManager.getStyleElements().map((elt) => elt.textContent),
          ["a {color: blue}", "a {color: red}", "a {color: yellow}", "a {color: green}"],
        );
      });
    });
  });
});
