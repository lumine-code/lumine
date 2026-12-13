const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const StyleManager = require("../src/style-manager");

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
      expect(styleManager.getUserStyleSheetPath()).toBe(path.join(configDirPath, "styles.css"));
    });

    it("uses an existing styles.css", () => {
      const cssStylesheetPath = path.join(configDirPath, "styles.css");
      fs.writeFileSync(cssStylesheetPath, "body { color: var(--text-color); }");

      expect(styleManager.getUserStyleSheetPath()).toBe(fs.realpathSync(cssStylesheetPath));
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
      expect(host.children[1]).toBe(style);
      const first = style.sheet.cssRules[0];
      expect(first.type).toBe(CSSRule.FONT_FACE_RULE);
      expect(() => rules.insertRule("invalid")).toThrow();
      rules.insertRule(".spec-glyph::before { content: 'x'; }");
      expect(style.sheet.cssRules.length).toBe(2);
      expect(style.sheet.cssRules[0]).toBe(first);
      expect(updateEvents).toEqual([]);
      rules.clear();
      expect(style.sheet.cssRules.length).toBe(0);
      rules.dispose();
      expect(host.querySelector(selector)).toBeNull();
      expect(host.children.length).toBe(2);
    });

    it("releases disconnected sheets and replays only current rules when the host returns", () => {
      document.head.append(host);
      rules.insertRule(".old { color: red; }");
      const retired = host.querySelector(selector).sheet;
      host.remove();
      rules.clear();
      rules.insertRule(".current { color: blue; }");
      expect(retired.cssRules[0].selectorText).toBe(".old");
      document.head.append(host);
      const current = host.querySelector(selector).sheet;
      expect(current.cssRules.length).toBe(1);
      expect(current.cssRules[0].selectorText).toBe(".current");
      host.setAttribute("context", "isolated");
      expect(host.querySelector(selector)).toBeNull();
      rules.insertRule(".next { color: green; }");
      expect(current.cssRules.length).toBe(1);
      host.removeAttribute("context");
      expect(host.querySelector(selector).sheet.cssRules.length).toBe(2);
    });
  });

  describe("::addStyleSheet(source, params)", () => {
    it("adds a style sheet based on the given source and returns a disposable allowing it to be removed", () => {
      const disposable = styleManager.addStyleSheet("a {color: red}");
      expect(addEvents.length).toBe(1);
      expect(addEvents[0].textContent).toBe("a {color: red}");
      const styleElements = styleManager.getStyleElements();
      expect(styleElements.length).toBe(1);
      expect(styleElements[0].textContent).toBe("a {color: red}");
      disposable.dispose();
      expect(removeEvents.length).toBe(1);
      expect(removeEvents[0].textContent).toBe("a {color: red}");
      expect(styleManager.getStyleElements().length).toBe(0);
    });

    describe("when a sourcePath parameter is specified", () => {
      it("ensures a maximum of one style element for the given source path, updating a previous if it exists", () => {
        styleManager.addStyleSheet("a {color: red}", {
          sourcePath: "/foo/bar",
        });
        expect(addEvents.length).toBe(1);
        expect(addEvents[0].getAttribute("source-path")).toBe("/foo/bar");

        const disposable2 = styleManager.addStyleSheet("a {color: blue}", {
          sourcePath: "/foo/bar",
        });
        expect(addEvents.length).toBe(1);
        expect(updateEvents.length).toBe(1);
        expect(updateEvents[0].getAttribute("source-path")).toBe("/foo/bar");
        expect(updateEvents[0].textContent).toBe("a {color: blue}");
        disposable2.dispose();

        addEvents = [];
        styleManager.addStyleSheet("a {color: yellow}", {
          sourcePath: "/foo/bar",
        });
        expect(addEvents.length).toBe(1);
        expect(addEvents[0].getAttribute("source-path")).toBe("/foo/bar");
        expect(addEvents[0].textContent).toBe("a {color: yellow}");
      });
    });

    describe("when a priority parameter is specified", () => {
      it("inserts the style sheet based on the priority", () => {
        styleManager.addStyleSheet("a {color: red}", { priority: 1 });
        styleManager.addStyleSheet("a {color: blue}", { priority: 0 });
        styleManager.addStyleSheet("a {color: green}", { priority: 2 });
        styleManager.addStyleSheet("a {color: yellow}", { priority: 1 });
        expect(styleManager.getStyleElements().map((elt) => elt.textContent)).toEqual([
          "a {color: blue}",
          "a {color: red}",
          "a {color: yellow}",
          "a {color: green}",
        ]);
      });
    });
  });
});
