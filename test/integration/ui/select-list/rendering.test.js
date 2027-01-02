const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const SelectList = require("../../../../src/ui/lists/select-list/select-list");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("rendering and filtering", () => {
  it("distinguishes the automatic result icon from the mode checkmark without indenting rows", async () => {
    fixture.create({
      items: ["Auto", "JavaScript"],
      itemsClassList: ["mark-active"],
      renderItem: (item) => ({
        className: item === "Auto" ? "active" : "auto-selected",
        primary: item,
        trailing: item === "JavaScript" ? [{ text: "source.js", className: "badge" }] : [],
      }),
    });
    fixture.addHost().show();
    await fixture.nextUpdate();
    const active = fixture.find("li.active");
    const automatic = fixture.find("li.auto-selected");
    const checkmark = getComputedStyle(active, "::before").content;
    const resultIcon = getComputedStyle(automatic, "::before").content;

    assert.ok(checkmark.includes(String.fromCodePoint(0xf03a)));
    assert.ok(resultIcon.includes(String.fromCodePoint(0xf0e4)));
    assert.notEqual(resultIcon, checkmark);
    assert.ok(
      Math.abs(
        active.querySelector(".primary-line").getBoundingClientRect().left -
          automatic.querySelector(".primary-line").getBoundingClientRect().left,
      ) < 1,
    );
    assert.equal(automatic.querySelector(".badge").textContent, "source.js");
    assert.equal(fixture.listElement().querySelectorAll("li.selected").length, 1);
  });

  it("renders all items initially and filters them as the query changes", async () => {
    const view = fixture.textItems();
    assert.deepEqual(fixture.listTexts(), ["one", "two", "three"]);

    view.getQueryEditor().setText("tw");
    await fixture.nextUpdate();
    assert.deepEqual(fixture.listTexts(), ["two"]);

    view.getQueryEditor().setText("");
    await fixture.nextUpdate();
    assert.deepEqual(fixture.listTexts(), ["one", "two", "three"]);
  });

  it("filters via search.getFilterText for object items", async () => {
    const view = fixture.create({
      items: [
        { id: "alpha", name: "alpha" },
        { id: "beta", name: "beta" },
      ],
      search: { getFilterText: (item) => item.name },
      renderItem: (item) => {
        const li = document.createElement("li");
        li.textContent = item.name;
        return li;
      },
    });

    view.getQueryEditor().setText("bet");
    await fixture.nextUpdate();
    assert.deepEqual(fixture.listTexts(), ["beta"]);
  });

  it("renders separators between declared sections", async () => {
    const view = fixture.textItems({
      items: undefined,
      sections: [
        { id: "first", items: ["one"] },
        { id: "second", items: ["two", "three"] },
      ],
    });

    let separator = fixture.find(".select-list-separator");
    assert.equal(separator.tagName, "LI");
    assert.equal(separator.getAttribute("role"), "separator");
    assert.equal(separator.previousElementSibling.textContent, "one");
    assert.equal(separator.nextElementSibling.textContent, "two");
    assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three"]);

    await view.selectNext();
    assert.equal(view.getSelectedItem(), "two");
    assert.equal(fixture.find("li.selected").textContent, "two");

    await view.setSections([
      { id: "first", items: ["one", "two"] },
      { id: "second", items: ["three"] },
    ]);
    separator = fixture.find(".select-list-separator");
    assert.equal(separator.previousElementSibling.textContent, "two");
    assert.equal(separator.nextElementSibling.textContent, "three");
  });

  it("supports custom stable item identifiers inside sections", () => {
    const items = [{ name: "alpha" }, { name: "beta" }];
    fixture.create({
      sections: [
        { id: "first", items: [items[0]] },
        { id: "second", items: [items[1]] },
      ],
      getItemId: (item) => item.name.toUpperCase(),
      search: { getFilterText: (item) => item.name },
      renderItem: (item) => ({ primary: item.name }),
    });

    const separator = fixture.find(".select-list-separator");
    assert.equal(separator.previousElementSibling.textContent, "alpha");
    assert.equal(separator.nextElementSibling.textContent, "beta");
  });

  it("limits rendering to the core page behind the Show more row", () => {
    fixture.textItems({
      items: Array.from({ length: 101 }, (_, index) => `item-${index}`),
    });
    assert.equal(fixture.listTexts().length, 100);
    assert.equal(fixture.listTexts().at(-1), "Show more…");
  });

  it("renders emptyMessage when no items match", async () => {
    const view = fixture.textItems({ emptyMessage: "nothing here" });
    view.getQueryEditor().setText("zzz");
    await fixture.nextUpdate();
    assert.equal(fixture.find(".empty-message").textContent, "nothing here");
  });

  it("renders two-line items from {primary, secondary} descriptors", () => {
    fixture.create({
      items: ["item"],
      renderItem: (item) => ({ primary: item, secondary: "detail" }),
    });
    const li = fixture.find("li");
    assert.equal(li.classList.contains("two-lines"), true);
    assert.equal(li.querySelector(".primary-line").textContent, "item");
    assert.equal(li.querySelector(".secondary-line").textContent, "detail");
  });

  it("accepts bare font and SVG names alongside explicit custom class lists", () => {
    fixture.create({
      items: ["gear", "search", "type-array", "custom"],
      renderItem: (name) => ({
        primary: name,
        icon: name === "custom" ? ["custom-glyph", "custom-size"] : name,
        iconSet: name === "search" ? "svg" : undefined,
      }),
    });
    fixture.addHost().show();
    for (const name of ["gear", "search", "type-array"]) {
      const set = name === "search" ? "svg" : undefined;
      const row = fixture.find(`.primary-line.${lumine.icons.classNameFor(name, { set })}`);
      assert.equal(row.textContent, name);
      assert.ok(row.classList.contains("icon"));
    }
    assert.ok(fixture.find(".primary-line.icon.custom-glyph.custom-size"));
  });

  it("aligns a descriptor's secondary line with primary text after an icon", () => {
    fixture.create({
      items: ["item"],
      renderItem: (item) => ({
        icon: ["icon-file-text"],
        primary: item,
        secondary: "detail",
      }),
    });
    fixture.addHost().show();

    const primaryText = fixture.find(".primary-text").getBoundingClientRect();
    const secondaryText = document.createRange();
    secondaryText.selectNodeContents(fixture.find(".secondary-line"));
    assert.ok(Math.abs(secondaryText.getBoundingClientRect().left - primaryText.left) <= 1);
  });

  describe("descriptor row layout", () => {
    async function showRows(descriptors, width = 240) {
      fixture.create({
        items: descriptors.map((_, index) => String(index)),
        renderItem: (index) => descriptors[Number(index)],
      });
      await fixture.addHost().show();
      fixture.find("ol.list-group").style.width = `${width}px`;
      return Array.from(fixture.listElement().querySelectorAll("li"));
    }

    function center(element) {
      const { top, height } = element.getBoundingClientRect();
      return top + height / 2;
    }

    it("truncates long labels beside badges while preserving icons and description alignment", async () => {
      const [shortRow, longRow] = await showRows(
        ["Repository", "Repository with a very long name ".repeat(12)].map((primary) => ({
          icon: ["icon-repo"],
          primary,
          secondary: "C:/Projects/repository",
          trailing: [{ text: "master", className: "badge" }],
        })),
      );

      for (const width of [240, 120]) {
        fixture.find("ol.list-group").style.width = `${width}px`;
        const line = longRow.querySelector(".primary-line");
        const text = longRow.querySelector(".primary-text");
        const badge = longRow.querySelector(".badge");
        const icon = getComputedStyle(line, "::before");
        const description = document.createRange();
        description.selectNodeContents(longRow.querySelector(".secondary-line"));

        assert.equal(
          line.getBoundingClientRect().height,
          shortRow.querySelector(".primary-line").getBoundingClientRect().height,
        );
        assert.ok(Math.abs(center(badge) - center(line)) <= 1);
        assert.ok(text.scrollWidth > text.clientWidth);
        assert.ok(text.getBoundingClientRect().right <= badge.getBoundingClientRect().left);
        assert.ok(
          Math.abs(description.getBoundingClientRect().left - text.getBoundingClientRect().left) <=
            1,
        );
        assert.ok(
          Math.abs(
            text.getBoundingClientRect().left -
              line.getBoundingClientRect().left -
              (parseFloat(icon.width) + parseFloat(icon.marginLeft) + parseFloat(icon.marginRight)),
          ) <
            0.5 * 10 ** -1,
        );
      }
    });

    it("keeps mixed status text and a badge in order on the primary line", async () => {
      const [plainRow, statusRow] = await showRows([
        { primary: "Repository" },
        {
          primary: "Repository with a long name ".repeat(12),
          trailing: [
            { text: "+7", className: "text-success" },
            { text: "↑2" },
            { text: "main", className: "badge" },
          ],
        },
      ]);
      const line = statusRow.querySelector(".primary-line");
      const chips = Array.from(statusRow.querySelector(".trailing-block").children);

      assert.equal(
        line.getBoundingClientRect().height,
        plainRow.querySelector(".primary-line").getBoundingClientRect().height,
      );
      for (const chip of chips) {
        assert.ok(Math.abs(center(chip) - center(line)) <= 1);
      }
      for (let index = 1; index < chips.length; index++) {
        assert.ok(
          chips[index - 1].getBoundingClientRect().right <=
            chips[index].getBoundingClientRect().left,
        );
      }
    });

    it("contains an overlong trailing badge in a narrow primary line", async () => {
      const [plainRow, narrowRow] = await showRows(
        [
          { primary: "Repository" },
          {
            icon: ["icon-repo"],
            primary: "Repository",
            trailing: [{ text: "feature/very-long-branch-name/".repeat(12), className: "badge" }],
          },
        ],
        120,
      );
      const line = narrowRow.querySelector(".primary-line");
      const trailing = narrowRow.querySelector(".trailing-block");

      assert.equal(
        line.getBoundingClientRect().height,
        plainRow.querySelector(".primary-line").getBoundingClientRect().height,
      );
      assert.ok(trailing.getBoundingClientRect().right <= line.getBoundingClientRect().right);
      assert.ok(line.scrollWidth <= line.clientWidth);
      assert.ok(trailing.scrollWidth > trailing.clientWidth);
    });

    it("lets a tall badge enlarge the line without covering its description or the next row", async () => {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "main";
      badge.style.cssText = "font-size: 32px; padding-block: 12px";
      const [tallRow, nextRow] = await showRows([
        { primary: "Repository", secondary: "C:/Projects/repository", trailing: [badge] },
        { primary: "Next repository" },
      ]);
      const line = tallRow.querySelector(".primary-line");
      const description = tallRow.querySelector(".secondary-line");

      assert.ok(
        badge.getBoundingClientRect().height > parseFloat(getComputedStyle(line).lineHeight),
      );
      assert.ok(line.getBoundingClientRect().height >= badge.getBoundingClientRect().height);
      assert.ok(Math.abs(center(tallRow.querySelector(".primary-text")) - center(badge)) <= 1);
      assert.ok(description.getBoundingClientRect().top >= badge.getBoundingClientRect().bottom);
      assert.ok(nextRow.getBoundingClientRect().top >= description.getBoundingClientRect().bottom);
    });
  });

  it("passes matchIndices aligned with the filter key to renderItem", async () => {
    const view = fixture.create({
      items: ["abc", "xyz"],
      renderItem: (item, { filterKey, matchIndices, highlight }) => {
        const li = document.createElement("li");
        // Handed back explicitly rather than defaulted, so the assertion is
        // about the indices lining up with the filter key.
        li.appendChild(highlight(filterKey, matchIndices));
        return li;
      },
    });

    view.getQueryEditor().setText("ac");
    await fixture.nextUpdate();
    const matches = fixture.listElement().querySelectorAll(".character-match");
    assert.deepEqual(
      Array.from(matches, (m) => m.textContent),
      ["a", "c"],
    );
  });

  it("hands a descriptor's didRender the finished element", async () => {
    const rendered = [];
    fixture.create({
      items: ["one", "two"],
      renderItem: (item) => ({
        primary: item,
        didRender: (li) => {
          li.dataset.item = item;
          rendered.push(li);
        },
      }),
    });

    await fixture.nextUpdate();
    assert.equal(rendered.length, 2);
    assert.equal(rendered[0].tagName, "LI");
    assert.deepEqual(
      Array.from(fixture.listElement().querySelectorAll("li"), (li) => li.dataset.item),
      ["one", "two"],
    );
  });

  it("disposes descriptor decorations and custom row views when rows are replaced", async (t) => {
    const descriptorDispose = t.mock.fn();
    const rowDestroy = t.mock.fn();
    const view = fixture.create({
      items: ["descriptor"],
      renderItem: (item) => {
        if (item === "descriptor") {
          return {
            primary: item,
            didRender: () => ({ dispose: descriptorDispose }),
          };
        }
        const element = document.createElement("li");
        element.textContent = item;
        return { element, destroy: rowDestroy };
      },
    });

    await view.setItems(["custom"]);
    assert.equal(descriptorDispose.mock.callCount(), 1);

    await fixture.destroyView();
    assert.equal(rowDestroy.mock.callCount(), 1);
  });

  it("keeps a reused custom view alive until its last render is released", async (t) => {
    const element = document.createElement("li");
    const custom = { element, destroy: t.mock.fn(() => element.remove()) };
    const view = fixture.create({
      items: ["one", "two"],
      renderItem: (item) => (item === "one" ? custom : { primary: item }),
    });
    await fixture.nextUpdate();
    await view.selectNext();
    await view.selectPrevious();
    assert.equal(custom.destroy.mock.callCount(), 0);
    assert.equal(fixture.find("li.selected"), element);
    await fixture.destroyView();
    assert.equal(custom.destroy.mock.callCount(), 1);
  });

  it("releases the previous owner when another view adopts the same row element", async (t) => {
    const element = document.createElement("li");
    const first = { element, destroy: t.mock.fn(() => element.remove()) };
    const second = { element, destroy: t.mock.fn() };
    let active = first;
    const view = fixture.create({ items: ["one"], renderItem: () => active });
    await fixture.nextUpdate();
    active = second;
    view.renderItemAtIndex(0);
    assert.equal(first.destroy.mock.callCount(), 1);
    assert.equal(second.destroy.mock.callCount(), 0);
    assert.equal(fixture.find("li.selected"), element);
    await fixture.destroyView();
    assert.equal(second.destroy.mock.callCount(), 1);
  });

  it("keeps managed row views mounted when a selection rerenders them", async () => {
    const view = fixture.create({
      items: ["one", "two"],
      renderItem: (item) => {
        const element = document.createElement("li");
        element.textContent = item;
        return {
          element,
          destroy() {
            element.remove();
          },
        };
      },
    });
    await fixture.nextUpdate();

    await view.selectNext();

    assert.deepEqual(
      Array.from(fixture.listElement().querySelectorAll("li"), (item) => item.textContent),
      ["one", "two"],
    );
    assert.equal(fixture.find("li.selected").textContent, "two");
  });

  it("passes a highlight function bound to the item's own match indices", async () => {
    const view = fixture.create({
      items: ["abc", "xyz"],
      renderItem: (item, { filterKey, highlight }) => {
        const li = document.createElement("li");
        li.appendChild(highlight(filterKey));
        return li;
      },
    });

    view.getQueryEditor().setText("ac");
    await fixture.nextUpdate();
    const matches = fixture.listElement().querySelectorAll(".character-match");
    assert.deepEqual(
      Array.from(matches, (m) => m.textContent),
      ["a", "c"],
    );
  });

  it("matches Unicode case without removing accents or changing displayed text", async () => {
    const view = fixture.create({ items: ["🙂ŻÓŁĆ.txt", "🙂żółć.txt", "zolc.txt"] });

    view.getQueryEditor().setText("żółć");
    await fixture.nextUpdate();

    assert.deepEqual([...view.getDisplayedItems()].sort(), ["🙂ŻÓŁĆ.txt", "🙂żółć.txt"].sort());
    assert.deepEqual(fixture.listTexts().sort(), ["🙂ŻÓŁĆ.txt", "🙂żółć.txt"].sort());
    assert.deepEqual(
      Array.from(
        fixture.listElement().querySelectorAll(".character-match"),
        (m) => m.textContent,
      ).sort(),
      ["ŻÓŁĆ", "żółć"].sort(),
    );
  });

  it("matches an ASCII candidate with a Unicode case variant in the query", async () => {
    const view = fixture.create({ items: ["Kb", "kb"] });

    view.getQueryEditor().setText("Kb");
    await fixture.nextUpdate();

    assert.deepEqual(fixture.listTexts().sort(), ["Kb", "kb"].sort());
    assert.deepEqual(
      Array.from(
        fixture.listElement().querySelectorAll(".character-match"),
        (m) => m.textContent,
      ).sort(),
      ["Kb", "kb"].sort(),
    );
  });

  it("highlights a folded character once even when it matches multiple query characters", async () => {
    const view = fixture.create({
      items: ["Straße"],
      search: { ignoreDiacritics: true },
    });

    for (const query of ["ss", "strasse"]) {
      view.getQueryEditor().setText(query);
      await fixture.nextUpdate();

      assert.deepEqual(view.getDisplayedItems(), ["Straße"]);
      assert.deepEqual(fixture.listTexts(), ["Straße"]);
      assert.deepEqual(
        Array.from(
          fixture.listElement().querySelectorAll(".character-match"),
          (m) => m.textContent,
        ),
        [query === "ss" ? "ß" : "Straße"],
      );
    }
  });

  it("keeps Unicode row text intact when highlighting matches after and inside surrogate pairs", async () => {
    const view = fixture.create({
      items: ["😀éx😀"],
      search: { ignoreDiacritics: true },
    });

    view.getQueryEditor().setText("😀x");
    await fixture.nextUpdate();

    assert.deepEqual(view.getDisplayedItems(), ["😀éx😀"]);
    assert.deepEqual(fixture.listTexts(), ["😀éx😀"]);
    const matches = fixture.listElement().querySelectorAll(".character-match");
    assert.deepEqual(
      Array.from(matches, (m) => m.textContent),
      ["😀", "x"],
    );
  });

  it("lets highlight take explicit indices, for callers that shift offsets", async () => {
    fixture.create({
      items: ["abc"],
      renderItem: (item, { highlight }) => {
        const li = document.createElement("li");
        li.appendChild(highlight(`>${item}`, [1, 3]));
        return li;
      },
    });

    await fixture.nextUpdate();
    const matches = fixture.listElement().querySelectorAll(".character-match");
    assert.deepEqual(
      Array.from(matches, (m) => m.textContent),
      ["a", "c"],
    );
  });

  it("does not compute match indices unless highlight is called without them", async (t) => {
    const getMatchIndicesSpy = t.mock.method(SelectList.prototype, "getMatchIndices");

    fixture.create({
      items: ["abc"],
      renderItem: (item, { highlight }) => {
        const li = document.createElement("li");
        li.appendChild(highlight(item, [0]));
        return li;
      },
    });

    await fixture.nextUpdate();
    assert.equal(getMatchIndicesSpy.mock.callCount(), 0);
  });

  it("provides highlight on the re-render path as well", async () => {
    const view = fixture.create({
      items: ["abc", "abd"],
      renderItem: (item, { highlight }) => {
        const li = document.createElement("li");
        li.appendChild(highlight(item));
        return li;
      },
    });

    view.getQueryEditor().setText("ab");
    await fixture.nextUpdate();
    await view.selectIndex(1);
    const matches = fixture.listElement().querySelectorAll("li .character-match");
    assert.deepEqual(
      Array.from(matches, (m) => m.textContent),
      ["ab", "ab"],
    );
  });
});
