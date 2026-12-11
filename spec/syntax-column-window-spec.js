const Service = require("../src/syntax-worker-service");
const WorkerMode = require("../src/tree-sitter-worker-language-mode");
const { Point } = require("../src/text-buffer");

describe("Viewport column syntax", () => {
  for (const wrapped of [false, true])
    it(`prepares exact distant columns and recolors them after editing (wrapped=${wrapped})`, async () => {
      jasmine.useRealClock();
      await lumine.packages.activatePackage("language-javascript");
      const service = new Service(lumine.grammars),
        editor = lumine.workspace.buildTextEditor({ softWrapped: false, autoHeight: false });
      const fragment = 'const value = "text"; ';
      editor.setText(fragment.repeat(18000));
      const mode = new WorkerMode({
        buffer: editor.getBuffer(),
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        service,
      });
      editor.getBuffer().setLanguageMode(mode);
      const element = editor.element;
      element.style.cssText = "width:800px;height:200px";
      try {
        await mode.ready;
        editor.update({ softWrapped: wrapped, unwrappedLineLengthLimit: Infinity });
        jasmine.attachToDOM(element);
        element.setUpdatedSynchronously(true);
        const c = element.component;
        const lineStart = (line) =>
          wrapped
            ? editor.bufferPositionForScreenPosition([c.renderedScreenLinesStartRow, 0])
            : new Point(0, line.startScreenColumn);
        const hasExactPaint = (line) => {
          const start = lineStart(line);
          return mode.cache.covers(
            start,
            new Point(0, start.column + line.lineText.length),
            {
              revision: editor.getBuffer().getTextRevision(),
              generation: mode.session.generation,
              presentation: mode.presentationVersion,
              quality: "exact",
            },
            (snapshot) => snapshot.bounded !== false,
          );
        };
        const paintViewport = async (description) => {
          await mode.refresh();
          let line;
          await conditionPromise(() => {
            c.updateSync();
            line = wrapped
              ? c.renderedScreenLines[0]
              : c.renderedScreenLines.find((line) => line.startScreenColumn > 100000);
            return line && hasExactPaint(line);
          }, description);
          return line;
        };
        c.updateSync();
        await mode.refresh();
        spyOn(mode, "schedule");
        clearTimeout(mode.timer);
        mode.timer = null;
        mode.cache.clear();
        if (wrapped) {
          const screenRow = editor.screenPositionForBufferPosition([0, 200000]).row;
          c.didScrollScrollbar({
            orientation: "vertical",
            position: screenRow * c.getLineHeight(),
          });
          expect(c.getScrollTop()).toBe(screenRow * c.getLineHeight());
        } else {
          c.didScrollScrollbar({
            orientation: "horizontal",
            position: 200000 * c.getBaseCharacterWidth(),
          });
          expect(c.getScrollLeft()).toBe(200000 * c.getBaseCharacterWidth());
        }
        const requested = mode.requestsByOwner.get(editor.displayLayer);
        expect(requested.priority).toBe(0);
        expect(requested.windows.some(({ start }) => start.column > 100000)).toBeTrue();
        expect(mode.cache.snapshots.length).toBe(0);
        // The cold-cache checks run with scheduling paused. A limited paint can
        // finish refresh before its scheduled correction reaches the screen.
        jasmine.unspy(mode, "schedule");
        let line = await paintViewport("exact paint for the distant viewport");
        expect(line).toBeDefined();
        const start = lineStart(line);
        expect(start.column).toBeGreaterThan(100000);
        expect(hasExactPaint(line)).toBeTrue();
        const first = Math.ceil(start.column / fragment.length) * fragment.length;
        expect(mode.scopeDescriptorForPosition([0, first + 1]).scopes).toContain(
          "storage.type.const.js",
        );
        expect(
          mode.scopeDescriptorForPosition([0, first + fragment.indexOf("text") + 1]).scopes,
        ).toContain("string.quoted.double.js");
        editor.getBuffer().transact(() => {
          editor.getBuffer().insert(editor.getBuffer().getEndPosition(), "*/");
          editor.getBuffer().insert([0, 0], "/*");
        });
        await mode.atGrammarSettlement();
        line = await paintViewport("exact paint after wrapping the source in a comment");
        expect(
          line.tags.some(
            (t) => t < 0 && editor.displayLayer.classNameForTag(t)?.includes("syntax--comment"),
          ),
        ).toBeTrue();
        editor.undo();
        await mode.atGrammarSettlement();
        line = await paintViewport("exact paint after undoing the comment");
        expect(
          line.tags.some(
            (t) => t < 0 && editor.displayLayer.classNameForTag(t)?.includes("syntax--string"),
          ),
        ).toBeTrue();
      } finally {
        editor.destroy();
        element.remove();
        await service.dispose();
      }
    }, 15000);
});
