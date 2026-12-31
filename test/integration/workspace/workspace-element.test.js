const { describe, it, afterEach, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specClock = require("../../../spec/helpers/test-clock")();
let testMocks;
beforeEach((t) => {
  testMocks = t.mock;
});
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const { ipcRenderer } = require("electron");
const path = require("path");

const { conditionPromise, waitForFrames } = require("../../../spec/helpers/async-spec-helpers");

describe("WorkspaceElement", () => {
  it("registers only Lumine custom element names", () => {
    for (const name of [
      "workspace",
      "text-editor",
      "pane",
      "pane-axis",
      "pane-container",
      "pane-resize-handle",
      "panel-container",
      "dock",
      "styles",
    ]) {
      assert.notEqual(window.customElements.get(`lumine-${name}`), undefined);
      assert.equal(window.customElements.get(`atom-${name}`), undefined);
    }
  });

  describe("when the workspace element is focused", () => {
    window.itWithDocumentFocus("transfers focus to the active pane", () => {
      const workspaceElement = lumine.workspace.getElement();
      globalThis.attachToDOM(workspaceElement);
      const activePaneElement = lumine.workspace.getActivePane().getElement();
      document.body.focus();
      assert.notEqual(document.activeElement, activePaneElement);
      workspaceElement.focus();
      assert.equal(document.activeElement, activePaneElement);
    });
  });

  describe("when the active pane of an inactive pane container is focused", () => {
    window.itWithDocumentFocus("changes the active pane container", () => {
      const dock = lumine.workspace.getLeftDock();
      dock.show();
      globalThis.attachToDOM(lumine.workspace.getElement());
      assert.equal(lumine.workspace.getActivePaneContainer(), lumine.workspace.getCenter());
      dock.getActivePane().getElement().focus();
      assert.equal(lumine.workspace.getActivePaneContainer(), dock);
    });
  });

  window.describeWithDocumentFocus(
    "finding the nearest visible pane in a specific direction",
    () => {
      let nearestPaneElement,
        pane1,
        pane2,
        pane3,
        pane4,
        pane5,
        pane6,
        pane7,
        pane8,
        leftDockPane,
        rightDockPane,
        bottomDockPane,
        workspace,
        workspaceElement;

      beforeEach(function () {
        lumine.config.set("core.destroyEmptyPanes", false);

        workspace = lumine.workspace;

        // Set up a workspace center with a grid of 9 panes, in the following
        // arrangement, where the numbers correspond to the variable names below.
        //
        // -------
        // |1|2|3|
        // -------
        // |4|5|6|
        // -------
        // |7|8|9|
        // -------

        const container = workspace.getActivePaneContainer();
        assert.deepEqual(container.getLocation(), "center");
        assert.deepEqual(container.getPanes().length, 1);

        pane1 = container.getActivePane();
        pane4 = pane1.splitDown();
        pane7 = pane4.splitDown();

        pane2 = pane1.splitRight();
        pane3 = pane2.splitRight();

        pane5 = pane4.splitRight();
        pane6 = pane5.splitRight();

        pane8 = pane7.splitRight();
        pane8.splitRight();

        const leftDock = workspace.getLeftDock();
        const rightDock = workspace.getRightDock();
        const bottomDock = workspace.getBottomDock();

        assert.equal(leftDock.isVisible(), false);
        assert.equal(rightDock.isVisible(), false);
        assert.equal(bottomDock.isVisible(), false);

        assert.equal(leftDock.getPanes().length, 1);
        assert.equal(rightDock.getPanes().length, 1);
        assert.equal(bottomDock.getPanes().length, 1);

        leftDockPane = leftDock.getPanes()[0];
        rightDockPane = rightDock.getPanes()[0];
        bottomDockPane = bottomDock.getPanes()[0];

        workspaceElement = lumine.workspace.getElement();
        workspaceElement.style.height = "400px";
        workspaceElement.style.width = "400px";
        globalThis.attachToDOM(workspaceElement);
      });

      describe("finding the nearest pane above", () => {
        describe("when there are multiple rows above the pane", () => {
          it("returns the pane in the adjacent row above", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("up", pane8);
            assert.equal(nearestPaneElement, pane5.getElement());
          });
        });

        describe("when there are no rows above the pane", () => {
          it("returns null", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("up", pane2);
            assert.equal(nearestPaneElement, undefined); // TODO Expect toBeNull()
          });
        });

        describe("when the bottom dock contains the pane", () => {
          it("returns the pane in the adjacent row above", () => {
            workspace.getBottomDock().show();
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection(
              "up",
              bottomDockPane,
            );
            assert.equal(nearestPaneElement, pane7.getElement());
          });
        });
      });

      describe("finding the nearest pane below", () => {
        describe("when there are multiple rows below the pane", () => {
          it("returns the pane in the adjacent row below", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("down", pane2);
            assert.equal(nearestPaneElement, pane5.getElement());
          });
        });

        describe("when there are no rows below the pane", () => {
          it("returns null", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("down", pane8);
            assert.equal(nearestPaneElement, undefined); // TODO Expect toBeNull()
          });
        });

        describe("when the bottom dock is visible", () => {
          describe("when the workspace center's bottommost row contains the pane", () => {
            it("returns the pane in the bottom dock's adjacent row below", () => {
              workspace.getBottomDock().show();
              nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("down", pane8);
              assert.equal(nearestPaneElement, bottomDockPane.getElement());
            });
          });
        });
      });

      describe("finding the nearest pane to the left", () => {
        describe("when there are multiple columns to the left of the pane", () => {
          it("returns the pane in the adjacent column to the left", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("left", pane6);
            assert.equal(nearestPaneElement, pane5.getElement());
          });
        });

        describe("when there are no columns to the left of the pane", () => {
          it("returns null", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("left", pane4);
            assert.equal(nearestPaneElement, undefined); // TODO Expect toBeNull()
          });
        });

        describe("when the right dock contains the pane", () => {
          it("returns the pane in the adjacent column to the left", () => {
            workspace.getRightDock().show();
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection(
              "left",
              rightDockPane,
            );
            assert.equal(nearestPaneElement, pane3.getElement());
          });
        });

        describe("when the left dock is visible", () => {
          describe("when the workspace center's leftmost column contains the pane", () => {
            it("returns the pane in the left dock's adjacent column to the left", () => {
              workspace.getLeftDock().show();
              nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("left", pane4);
              assert.equal(nearestPaneElement, leftDockPane.getElement());
            });
          });

          describe("when the bottom dock contains the pane", () => {
            it("returns the pane in the left dock's adjacent column to the left", () => {
              workspace.getLeftDock().show();
              workspace.getBottomDock().show();
              nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection(
                "left",
                bottomDockPane,
              );
              assert.equal(nearestPaneElement, leftDockPane.getElement());
            });
          });
        });
      });

      describe("finding the nearest pane to the right", () => {
        describe("when there are multiple columns to the right of the pane", () => {
          it("returns the pane in the adjacent column to the right", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("right", pane4);
            assert.equal(nearestPaneElement, pane5.getElement());
          });
        });

        describe("when there are no columns to the right of the pane", () => {
          it("returns null", () => {
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("right", pane6);
            assert.equal(nearestPaneElement, undefined); // TODO Expect toBeNull()
          });
        });

        describe("when the left dock contains the pane", () => {
          it("returns the pane in the adjacent column to the right", () => {
            workspace.getLeftDock().show();
            nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection(
              "right",
              leftDockPane,
            );
            assert.equal(nearestPaneElement, pane1.getElement());
          });
        });

        describe("when the right dock is visible", () => {
          describe("when the workspace center's rightmost column contains the pane", () => {
            it("returns the pane in the right dock's adjacent column to the right", () => {
              workspace.getRightDock().show();
              nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection("right", pane6);
              assert.equal(nearestPaneElement, rightDockPane.getElement());
            });
          });

          describe("when the bottom dock contains the pane", () => {
            it("returns the pane in the right dock's adjacent column to the right", () => {
              workspace.getRightDock().show();
              workspace.getBottomDock().show();
              nearestPaneElement = workspaceElement.nearestVisiblePaneInDirection(
                "right",
                bottomDockPane,
              );
              assert.equal(nearestPaneElement, rightDockPane.getElement());
            });
          });
        });
      });
    },
  );

  window.describeWithDocumentFocus("directional workspace pane navigation", () => {
    let workspace, workspaceElement, source;
    beforeEach(() => {
      lumine.config.set("core.destroyEmptyPanes", false);
      workspace = lumine.workspace;
      source = workspace.getCenter().getActivePane();
      workspaceElement = workspace.getElement();
      workspaceElement.style.width = "400px";
      workspaceElement.style.height = "400px";
      globalThis.attachToDOM(workspaceElement);
    });
    for (const direction of ["up", "down", "left", "right"]) {
      it(`focuses the adjacent pane ${direction}`, () => {
        const target = source[`split${direction[0].toUpperCase()}${direction.slice(1)}`]({
          activate: false,
        });
        source.activate();
        assert.equal(workspace.focusPaneInDirection(direction), target);
        assert.equal(document.activeElement, target.getElement());
      });
      it(`retains focus when there is no pane ${direction}`, () => {
        source.activate();
        assert.equal(workspace.focusPaneInDirection(direction), undefined);
        assert.equal(workspace.getActivePane(), source);
      });
      for (const action of ["move", "copy"]) {
        it(`${action}s the containing item ${direction}`, async () => {
          const editor = workspace.buildTextEditor();
          source.activateItem(editor, { activatePane: true });
          const target = source[`split${direction[0].toUpperCase()}${direction.slice(1)}`]({
            activate: false,
          });
          await lumine.commands.dispatch(
            editor.getElement(),
            `pane:${action}-active-item-${direction}`,
          );
          assert.equal(workspace.getActivePane(), target);
          assert.equal(target.getActiveItem() === editor, action === "move");
          assert.equal(workspace.paneForItem(editor), action === "move" ? target : source);
        });
      }
    }
  });

  describe("mousing over docks", () => {
    let workspaceElement;

    beforeEach(() => {
      workspaceElement = lumine.workspace.getElement();
      workspaceElement.style.width = "600px";
      workspaceElement.style.height = "300px";
      // Hit testing requires viewport coordinates. Keep this fixture inside
      // the viewport independently of the surrounding test document.
      workspaceElement.style.position = "fixed";
      workspaceElement.style.left = "0";
      workspaceElement.style.top = "0";
      globalThis.attachToDOM(workspaceElement);

      // Changing dock sizes can move the center out from under the real pointer.
      // Drive every pointer input from the fixture, including center crossings.
      window.removeEventListener("mousemove", workspaceElement.handleEdgesMouseMove);
      workspaceElement.paneContainer.removeEventListener(
        "mouseenter",
        workspaceElement.handleCenterEnter,
      );
      workspaceElement.paneContainer.removeEventListener(
        "mouseleave",
        workspaceElement.handleCenterLeave,
      );
      workspaceElement.hoverFrame.cancel();
      workspaceElement.htmlElement.removeEventListener(
        "mouseleave",
        workspaceElement.handleWindowLeave,
      );
    });

    afterEach(() => {
      workspaceElement.hoverFrame.cancel();
      workspaceElement.paneContainer.addEventListener(
        "mouseenter",
        workspaceElement.handleCenterEnter,
      );
      workspaceElement.paneContainer.addEventListener(
        "mouseleave",
        workspaceElement.handleCenterLeave,
      );
      window.addEventListener("mousemove", workspaceElement.handleEdgesMouseMove);
      workspaceElement.htmlElement.addEventListener(
        "mouseleave",
        workspaceElement.handleWindowLeave,
      );
    });

    it("moves each toggle between the divider and the window edge without carrying over hover", async () => {
      await Promise.all([
        lumine.workspace.open({
          canCopy: () => false,
          element: document.createElement("div"),
          getDefaultLocation() {
            return "left";
          },
          getPreferredWidth() {
            return 150;
          },
        }),
        lumine.workspace.open({
          canCopy: () => false,
          element: document.createElement("div"),
          getDefaultLocation() {
            return "right";
          },
          getPreferredWidth() {
            return 150;
          },
        }),
        lumine.workspace.open({
          canCopy: () => false,
          element: document.createElement("div"),
          getDefaultLocation() {
            return "bottom";
          },
          getPreferredHeight() {
            return 100;
          },
        }),
      ]);

      const leftDock = lumine.workspace.getLeftDock();
      const rightDock = lumine.workspace.getRightDock();
      const bottomDock = lumine.workspace.getBottomDock();

      for (const dock of [leftDock, rightDock, bottomDock]) {
        dock.refs.toggleButton.refs.innerElement.style.transition = "none";
      }

      assert.equal(leftDock.isVisible(), true);
      assert.equal(rightDock.isVisible(), true);
      assert.equal(bottomDock.isVisible(), true);
      expectToggleButtonHidden(leftDock);
      expectToggleButtonHidden(rightDock);
      expectToggleButtonHidden(bottomDock);

      // --- Right Dock ---

      // Moving inside the dock away from the divider keeps the button hidden.
      await moveMouse({ clientX: 540, clientY: 150 });
      expectToggleButtonHidden(leftDock);
      expectToggleButtonHidden(rightDock);
      expectToggleButtonHidden(bottomDock);

      // Mouse over the dock
      await moveMouse({ clientX: 460, clientY: 150 });
      specClock.tick(250);
      expectToggleButtonHidden(leftDock);
      expectToggleButtonVisible(rightDock, "icon-chevron-right");
      expectToggleButtonHidden(bottomDock);

      // Mouse over the toggle button
      await moveMouse({ clientX: 440, clientY: 150 });
      expectToggleButtonHidden(leftDock);
      expectToggleButtonVisible(rightDock, "icon-chevron-right");
      expectToggleButtonHidden(bottomDock);

      // Click the toggle button
      await clickToggle(rightDock);
      assert.equal(rightDock.isVisible(), false);
      expectToggleButtonHidden(rightDock);

      // Mouse to edge of the window
      await moveMouse({ clientX: 575, clientY: 150 });
      expectToggleButtonHidden(rightDock);
      await moveMouse({ clientX: 598, clientY: 150 });
      specClock.tick(250);
      expectToggleButtonVisible(rightDock, "icon-chevron-left");

      // Click the toggle button again
      await clickToggle(rightDock);
      assert.equal(rightDock.isVisible(), true);
      expectToggleButtonHidden(rightDock);

      // --- Left Dock ---

      await moveMouse({ clientX: 60, clientY: 150 });
      expectToggleButtonHidden(leftDock);
      expectToggleButtonHidden(rightDock);
      expectToggleButtonHidden(bottomDock);

      // Mouse over the dock
      await moveMouse({ clientX: 140, clientY: 150 });
      specClock.tick(250);
      expectToggleButtonVisible(leftDock, "icon-chevron-left");
      expectToggleButtonHidden(rightDock);
      expectToggleButtonHidden(bottomDock);

      // Mouse over the toggle button
      await moveMouse({ clientX: 160, clientY: 150 });
      expectToggleButtonVisible(leftDock, "icon-chevron-left");
      expectToggleButtonHidden(rightDock);
      expectToggleButtonHidden(bottomDock);

      // Click the toggle button
      await clickToggle(leftDock);
      assert.equal(leftDock.isVisible(), false);
      expectToggleButtonHidden(leftDock);

      // Mouse to edge of the window
      await moveMouse({ clientX: 25, clientY: 150 });
      expectToggleButtonHidden(leftDock);
      await moveMouse({ clientX: 2, clientY: 150 });
      specClock.tick(250);
      expectToggleButtonVisible(leftDock, "icon-chevron-right");

      // Click the toggle button again
      await clickToggle(leftDock);
      assert.equal(leftDock.isVisible(), true);
      expectToggleButtonHidden(leftDock);

      // --- Bottom Dock ---

      // The center may have just moved away from the previous pointer.
      // A newer position in this frame must supersede that edge sample.
      workspaceElement.handleCenterLeave(
        new MouseEvent("mouseleave", { clientX: 140, clientY: 150 }),
      );
      await moveMouse({ clientX: 300, clientY: 270 });
      expectToggleButtonHidden(leftDock);
      expectToggleButtonHidden(rightDock);
      expectToggleButtonHidden(bottomDock);

      // Mouse over the dock
      await moveMouse({ clientX: 300, clientY: 210 });
      specClock.tick(250);
      expectToggleButtonHidden(leftDock);
      expectToggleButtonHidden(rightDock);
      expectToggleButtonVisible(bottomDock, "icon-chevron-down");

      // Mouse over the toggle button
      await moveMouse({ clientX: 300, clientY: 195 });
      expectToggleButtonHidden(leftDock);
      expectToggleButtonHidden(rightDock);
      expectToggleButtonVisible(bottomDock, "icon-chevron-down");

      // Click the toggle button
      await clickToggle(bottomDock);
      assert.equal(bottomDock.isVisible(), false);
      expectToggleButtonHidden(bottomDock);

      // Mouse to edge of the window
      await moveMouse({ clientX: 300, clientY: 290 });
      expectToggleButtonHidden(bottomDock);
      await moveMouse({ clientX: 300, clientY: 299 });
      specClock.tick(250);
      expectToggleButtonVisible(bottomDock, "icon-chevron-up");

      // Click the toggle button again
      await clickToggle(bottomDock);
      assert.equal(bottomDock.isVisible(), true);
      expectToggleButtonHidden(bottomDock);
    });

    it("ignores quick crossings but lets the pointer move within the same reveal area", async () => {
      const dock = lumine.workspace.getLeftDock();
      dock.setState({ visible: true, size: 150 });
      const near = { clientX: 140, clientY: 150 };
      workspaceElement.handleCenterEnter();
      await moveMouse(near);
      specClock.tick(100);
      await moveMouse({ clientX: 300, clientY: 150 });
      specClock.tick(250);
      expectToggleButtonHidden(dock);

      // The pointer can leave just before the timer, ahead of the next frame.
      await moveMouse(near);
      specClock.tick(249);
      workspaceElement.handleEdgesMouseMove({ clientX: 300, clientY: 150 });
      specClock.tick(1);
      expectToggleButtonHidden(dock);

      await moveMouse(near);
      specClock.tick(100);
      await moveMouse({ clientX: 160, clientY: 180 });
      specClock.tick(149);
      expectToggleButtonHidden(dock);
      specClock.tick(1);
      expectToggleButtonVisible(dock, "icon-chevron-left");
    });

    it("cancels a pending reveal on window leave or dock visibility change", async () => {
      const dock = lumine.workspace.getLeftDock();
      dock.setState({ visible: true, size: 150 });
      const near = { clientX: 140, clientY: 150 };
      await moveMouse(near);
      workspaceElement.handleWindowLeave();
      specClock.tick(250);
      expectToggleButtonHidden(dock);

      await moveMouse(near);
      dock.hide();
      dock.show();
      specClock.tick(250);
      expectToggleButtonHidden(dock);
    });

    for (const location of ["left", "right", "bottom"]) {
      it(`reveals the closed ${location} dock only after lingering in the middle half of the edge`, async () => {
        workspaceElement.style.width = workspaceElement.style.height = "400px";
        const dock = lumine.workspace.paneContainers[location];
        const icon = { left: "right", right: "left", bottom: "up" }[location];
        const move = (along, inset = 2) =>
          moveMouse(
            {
              left: { clientX: inset, clientY: along },
              right: { clientX: 400 - inset, clientY: along },
              bottom: { clientX: along, clientY: 400 - inset },
            }[location],
          );

        await move(99);
        specClock.tick(250);
        expectToggleButtonHidden(dock);
        await move(100);
        specClock.tick(249);
        await move(301);
        specClock.tick(250);
        expectToggleButtonHidden(dock);

        await move(300);
        specClock.tick(250);
        expectToggleButtonVisible(dock, `icon-chevron-${icon}`);
        await move(200, 15);
        expectToggleButtonVisible(dock, `icon-chevron-${icon}`);
        await clickToggle(dock);
        assert.equal(dock.isVisible(), true);
        expectToggleButtonHidden(dock);
      });

      it(`scales the ${location} toggle reveal area with the open dock's divider`, async () => {
        const axis = location === "bottom" ? "width" : "height";
        workspaceElement.style[axis] = "400px";
        const dock = lumine.workspace.paneContainers[location];
        dock.setState({ visible: true, size: 150 });
        const icon = `icon-chevron-${location === "bottom" ? "down" : location}`;
        // Measure from the fixed mask, even while the button slides in or out.
        const move = async (depth, along) => {
          const bounds = dock.refs.toggleButton.element.getBoundingClientRect();
          const x = bounds.left + bounds.width / 2;
          const y = bounds.top + bounds.height / 2;
          const point = {
            left: { clientX: bounds.left - depth, clientY: y + along },
            right: { clientX: bounds.right + depth, clientY: y + along },
            bottom: { clientX: x + along, clientY: bounds.bottom + depth },
          }[location];
          await moveMouseInViewport(point);
          specClock.tick(250);
        };

        await move(21, 0);
        expectToggleButtonHidden(dock);
        await move(10, -101);
        expectToggleButtonHidden(dock);
        await move(20, -100);
        expectToggleButtonVisible(dock, icon);
        await move(30, -110);
        expectToggleButtonVisible(dock, icon);
        await move(31, 0);
        expectToggleButtonHidden(dock);

        workspaceElement.handleCenterEnter();
        await move(-10, 125);
        expectToggleButtonHidden(dock);
        workspaceElement.style[axis] = "500px";
        await move(-10, 125);
        expectToggleButtonVisible(dock, icon);
        await move(-10, 136);
        expectToggleButtonHidden(dock);
      });

      it(`hides the ${location} dock toggle when the pointer leaves the window and restores it on return`, async () => {
        const dock = lumine.workspace[`get${location[0].toUpperCase()}${location.slice(1)}Dock`]();
        const edge = {
          left: { clientX: 2, clientY: 150 },
          right: { clientX: 598, clientY: 150 },
          bottom: { clientX: 300, clientY: 299 },
        }[location];
        const docks = [
          lumine.workspace.getLeftDock(),
          lumine.workspace.getRightDock(),
          lumine.workspace.getBottomDock(),
        ];
        dock.refs.toggleButton.refs.innerElement.style.transition = "none";
        workspaceElement.htmlElement.addEventListener(
          "mouseleave",
          workspaceElement.handleWindowLeave,
        );

        try {
          for (const visible of [false, true]) {
            if (visible) dock.setState({ visible: true, size: 150 });
            const bounds = dock.refs.toggleButton.element.getBoundingClientRect();
            const point = visible
              ? { clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2 }
              : edge;
            await moveMouseInViewport(point);
            specClock.tick(249);
            expectToggleButtonHidden(dock);
            specClock.tick(1);
            assert.equal(dock.state.hovered, true);
            assert.ok(
              dock.refs.toggleButton.element.classList.contains(
                "lumine-dock-toggle-button-visible",
              ),
            );

            // Chromium can report the last point inside the window on exit.
            // That point still belongs to the dock's expanded hover area.
            workspaceElement.htmlElement.dispatchEvent(new MouseEvent("mouseleave", point));
            specClock.tick(100);
            await waitForFrames(() => true, { frames: 2, description: "window leave render" });

            assert.equal(workspaceElement.hoveredDock, null);
            for (const candidate of docks) expectToggleButtonHidden(candidate);
            assert.equal(dock.isVisible(), visible);

            await moveMouseInViewport(point);
            specClock.tick(250);
            assert.equal(dock.state.hovered, true);
            assert.ok(
              dock.refs.toggleButton.element.classList.contains(
                "lumine-dock-toggle-button-visible",
              ),
            );
          }
        } finally {
          workspaceElement.htmlElement.removeEventListener(
            "mouseleave",
            workspaceElement.handleWindowLeave,
          );
        }
      });

      it(`switches hit testing between the ${location} dock toggle and an intersecting pane resize handle`, async () => {
        // The full suite also exercises native window resizing. Keep the hit
        // test inside the current viewport even when it is narrower than 600px.
        workspaceElement.style.width = Math.min(600, window.innerWidth) + "px";
        workspaceElement.style.height = Math.min(300, window.innerHeight) + "px";
        const pane = lumine.workspace.getActivePane();
        if (location === "bottom") pane.splitRight();
        else pane.splitDown();

        await lumine.workspace.open({
          canCopy: () => false,
          element: document.createElement("div"),
          getDefaultLocation() {
            return location;
          },
          getPreferredWidth() {
            return 150;
          },
          getPreferredHeight() {
            return 100;
          },
        });

        const dock = lumine.workspace[`get${location[0].toUpperCase()}${location.slice(1)}Dock`]();
        dock.hide();
        specClock.tick(100);
        await waitForFrames(() => true, { frames: 2, description: "dock hide render" });

        const toggleButton = dock.refs.toggleButton.element;
        const toggleButtonInner = dock.refs.toggleButton.refs.innerElement;
        toggleButtonInner.style.transition = "none";
        const toggleButtonBounds = toggleButton.getBoundingClientRect();
        const resizeHandle = workspaceElement.querySelector(
          `lumine-pane-axis.${location === "bottom" ? "horizontal" : "vertical"} > lumine-pane-resize-handle`,
        );
        const resizeHandleBounds = resizeHandle.getBoundingClientRect();
        const point = {
          x:
            location === "bottom"
              ? resizeHandleBounds.left + resizeHandleBounds.width / 2
              : toggleButtonBounds.left + toggleButtonBounds.width / 2,
          y:
            location === "bottom"
              ? toggleButtonBounds.top + toggleButtonBounds.height / 2
              : resizeHandleBounds.top + resizeHandleBounds.height / 2,
        };

        assert.equal(document.elementFromPoint(point.x, point.y), resizeHandle);

        dock.setHovered(true);
        specClock.tick(100);
        await waitForFrames(() => true, { frames: 2, description: "dock hover render" });
        const target = document.elementFromPoint(point.x, point.y);

        assert.ok(
          Number(getComputedStyle(toggleButton).zIndex) >
            Number(getComputedStyle(resizeHandle, "::before").zIndex),
        );
        assert.equal(toggleButtonInner.contains(target) || target === toggleButtonInner, true);
        assert.equal(getComputedStyle(target).cursor, "default");

        target.click();
        assert.equal(dock.isVisible(), true);
      });
    }

    for (const [location, point] of [
      ["Right", { clientX: 595, clientY: 150 }],
      ["Bottom", { clientX: 300, clientY: 295 }],
    ]) {
      it(`keeps the ${location} dock toggle out of a scrollbar gesture`, async () => {
        const dock = lumine.workspace[`get${location}Dock`]();
        const track = document.createElement("div");
        track.dataset.scrollbarChrome = "";
        const thumb = track.appendChild(document.createElement("div"));
        await moveMouseInViewport(point);
        assert.ok(workspaceElement.pendingDockReveal);
        // The reveal timeout can fire before the next animation frame.
        workspaceElement.handleEdgesMouseMove({ ...point, target: thumb });
        specClock.tick(250);
        expectToggleButtonHidden(dock);
        await moveMouseInViewport({ ...point, target: track });
        specClock.tick(250);
        expectToggleButtonHidden(dock);
        await moveMouseInViewport({ ...point, target: thumb, buttons: 1 });
        specClock.tick(250);
        expectToggleButtonHidden(dock);
        await moveMouseInViewport(point);
        specClock.tick(250);
        expectToggleButtonVisible(
          dock,
          location === "Right" ? "icon-chevron-left" : "icon-chevron-up",
        );
      });
    }

    it("cancels a pending dock reveal when pressing in the editor without moving", async () => {
      const dock = lumine.workspace.getRightDock();
      await moveMouseInViewport({ clientX: 595, clientY: 150 });
      assert.ok(workspaceElement.pendingDockReveal);
      workspaceElement.paneContainer.dispatchEvent(
        new MouseEvent("mousedown", { clientX: 595, clientY: 150, bubbles: true, buttons: 1 }),
      );
      specClock.tick(250);
      expectToggleButtonHidden(dock);
    });

    it("skips edge measurements during a held selection and still accepts a toggle click", async (t) => {
      const dock = lumine.workspace.getRightDock();
      const point = { clientX: 595, clientY: 150 };
      const hover = t.mock.method(workspaceElement, "updateHoveredDock");
      for (const buttons of [1, 3]) {
        await moveMouseInViewport({ ...point, target: workspaceElement.paneContainer, buttons });
        specClock.tick(250);
        expectToggleButtonHidden(dock);
      }
      assert.equal(hover.mock.callCount(), 0);
      await moveMouseInViewport(point);
      specClock.tick(250);
      expectToggleButtonVisible(dock, "icon-chevron-left");
      const button = dock.refs.toggleButton.refs.innerElement;
      button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, buttons: 1 }));
      await moveMouseInViewport({ ...point, target: button.firstElementChild, buttons: 1 });
      expectToggleButtonVisible(dock, "icon-chevron-left");
      button.click();
      assert.equal(dock.isVisible(), true);
    });

    it("keeps a tab drag's drop target available while suppressing pointer hover", async () => {
      const dock = lumine.workspace.getRightDock();
      const tab = document.createElement("div");
      tab.setAttribute("is", "tabs-tab");
      tab.item = { element: tab, getDefaultLocation: () => "right" };
      workspaceElement.handleDragStart({ target: tab });
      try {
        await moveMouseInViewport({ clientX: 595, clientY: 150, target: tab, buttons: 1 });
        expectToggleButtonVisible(dock, "icon-chevron-left");
        dock.handleToggleButtonDragEnter();
        assert.ok(dock.refs.innerElement.classList.contains("lumine-dock-open"));
      } finally {
        workspaceElement.handleDragEnd();
      }
      assert.ok(!dock.refs.innerElement.classList.contains("lumine-dock-open"));
    });

    it("shows only the last dock reached before paint without rendering the entire dock", async (t) => {
      const left = lumine.workspace.getLeftDock();
      const right = lumine.workspace.getRightDock();
      workspaceElement.handleWindowLeave();
      const leftChanges = t.mock.fn();
      const subscription = left.onDidChangeHovered(leftChanges);
      t.after(() => subscription.dispose());
      const render = t.mock.method(right, "render");
      const hover = t.mock.method(workspaceElement, "updateHoveredDock");
      const move = (clientX) =>
        workspaceElement.handleEdgesMouseMove(
          new MouseEvent("mousemove", { clientX, clientY: 150 }),
        );
      move(1);
      move(300);
      move(599);
      assert.equal(hover.mock.callCount(), 0);
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      assert.equal(hover.mock.callCount(), 1);
      assert.deepEqual(hover.mock.calls[0].arguments[0], { x: 599, y: 150 });
      specClock.tick(250);
      assert.equal(leftChanges.mock.callCount(), 0);
      assert.equal(render.mock.callCount(), 0);
      expectToggleButtonHidden(left);
      expectToggleButtonVisible(right, "icon-chevron-left");
      move(300);
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expectToggleButtonHidden(right);
    });

    it("cancels a pending mouse move when the pointer leaves the window", async (t) => {
      const dock = lumine.workspace.getLeftDock();
      dock.refs.toggleButton.refs.innerElement.style.transition = "none";
      workspaceElement.hoverFrame.cancel();
      workspaceElement.htmlElement.addEventListener(
        "mouseleave",
        workspaceElement.handleWindowLeave,
      );

      try {
        const updateHoveredDock = t.mock.method(workspaceElement, "updateHoveredDock");
        workspaceElement.handleEdgesMouseMove(
          new MouseEvent("mousemove", {
            clientX: 300,
            clientY: 150,
          }),
        );
        assert.equal(updateHoveredDock.mock.callCount(), 0);

        workspaceElement.handleEdgesMouseMove(
          new MouseEvent("mousemove", {
            clientX: 2,
            clientY: 150,
          }),
        );
        assert.equal(updateHoveredDock.mock.callCount(), 0);

        workspaceElement.htmlElement.dispatchEvent(
          new MouseEvent("mouseleave", {
            clientX: 2,
            clientY: 150,
          }),
        );
        await waitForFrames(() => true, { frames: 2, description: "pending hover cancellation" });

        assert.equal(updateHoveredDock.mock.callCount(), 0);
        assert.ok(!workspaceElement.hoveredDock);
        expectToggleButtonHidden(dock);

        workspaceElement.handleEdgesMouseMove(
          new MouseEvent("mousemove", {
            clientX: 2,
            clientY: 150,
          }),
        );
        await waitForFrames(() => true, { frames: 2, description: "window re-entry render" });
        assert.equal(updateHoveredDock.mock.callCount(), 1);
        specClock.tick(250);
        expectToggleButtonVisible(dock, "icon-chevron-right");
      } finally {
        workspaceElement.htmlElement.removeEventListener(
          "mouseleave",
          workspaceElement.handleWindowLeave,
        );
        workspaceElement.hoverFrame.cancel();
      }
    });

    // Convert workspace-relative fixture positions to viewport coordinates.
    function moveMouse(coordinates) {
      const bounds = workspaceElement.getBoundingClientRect();
      return moveMouseInViewport({
        clientX: bounds.left + coordinates.clientX,
        clientY: bounds.top + coordinates.clientY,
      });
    }

    async function moveMouseInViewport(point) {
      workspaceElement.handleEdgesMouseMove(point);
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    }

    async function clickToggle(dock) {
      dock.refs.toggleButton.refs.innerElement.click();
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    }

    function expectToggleButtonHidden(dock) {
      assert.ok(
        !dock.refs.toggleButton.element.classList.contains("lumine-dock-toggle-button-visible"),
      );
    }

    function expectToggleButtonVisible(dock, iconClass) {
      assert.ok(
        dock.refs.toggleButton.element.classList.contains("lumine-dock-toggle-button-visible"),
      );
      assert.ok(dock.refs.toggleButton.refs.iconElement.classList.contains(iconClass));
    }
  });

  describe("editor font styling", () => {
    let editor, editorElement, workspaceElement;

    beforeEach(async () => {
      await lumine.workspace.open("sample.js");

      workspaceElement = lumine.workspace.getElement();
      globalThis.attachToDOM(workspaceElement);
      editor = lumine.workspace.getActiveTextEditor();
      editorElement = editor.getElement();
    });

    it("updates the font-size based on the 'editor.fontSize' config value", async () => {
      const initialCharWidth = editor.getDefaultCharWidth();
      assert.equal(
        getComputedStyle(editorElement).fontSize,
        lumine.config.get("editor.fontSize") + "px",
      );

      await new Promise((resolve) => {
        editorElement.component.getNextUpdatePromise().then(() => resolve());

        lumine.config.set("editor.fontSize", lumine.config.get("editor.fontSize") + 5);
      });

      assert.equal(
        getComputedStyle(editorElement).fontSize,
        lumine.config.get("editor.fontSize") + "px",
      );
      assert.ok(editor.getDefaultCharWidth() > initialCharWidth);
    });

    it("updates the font-family based on the 'editor.fontFamily' config value", async () => {
      const initialCharWidth = editor.getDefaultCharWidth();
      let fontFamily = lumine.config.get("editor.fontFamily");
      assert.equal(getComputedStyle(editorElement).fontFamily, fontFamily);

      await new Promise((resolve) => {
        editorElement.component.getNextUpdatePromise().then(() => resolve());
        lumine.config.set("editor.fontFamily", "sans-serif");
      });

      fontFamily = lumine.config.get("editor.fontFamily");
      assert.equal(getComputedStyle(editorElement).fontFamily, fontFamily);
      assert.notEqual(editor.getDefaultCharWidth(), initialCharWidth);
    });

    // These next few specs may trigger the behavior that aims to preserve a
    // `line-height` value that conforms to the hardware pixel grid.
    it("updates the line-height based on the 'editor.lineHeight' config value (when the value is a pixel measurement string)", async () => {
      const initialLineHeight = editor.getLineHeightInPixels();

      await new Promise((resolve) => {
        editorElement.component.getNextUpdatePromise().then(() => resolve());
        lumine.config.set("editor.lineHeight", "30px");
      });

      assert.equal(
        getComputedStyle(editorElement).lineHeight,
        lumine.config.get("editor.lineHeight"),
      );
      assert.notEqual(editor.getLineHeightInPixels(), initialLineHeight);
    });

    it("updates the line-height based on the 'editor.lineHeight' config value (when the value is given as a bare number that needs no rounding)", async () => {
      specClock.useRealClock();
      const initialLineHeight = editor.getLineHeightInPixels();
      lumine.config.set("editor.fontSize", 16);
      lumine.config.set("editor.lineHeight", 1.875);
      let expectedValue = `${lumine.config.get("editor.fontSize") * lumine.config.get("editor.lineHeight")}px`;
      await conditionPromise(() => {
        return getComputedStyle(editorElement).lineHeight === expectedValue;
      });
      assert.equal(getComputedStyle(editorElement).lineHeight, expectedValue);
      assert.notEqual(editor.getLineHeightInPixels(), initialLineHeight);
    });

    it("adjusts the line-height to a value that is appropriate for the display's pixel density (when the value is given in pixels)", async () => {
      specClock.useRealClock();
      const initialLineHeight = editor.getLineHeightInPixels();
      testMocks.getter(window, "devicePixelRatio", () => 2);
      lumine.config.set("editor.fontSize", 16);
      lumine.config.set("editor.lineHeight", "27.2px");
      await conditionPromise(() => {
        return getComputedStyle(editorElement).lineHeight === "27px";
      });
      // The user has explicitly asked for a `line-height` of `27.2px`. When
      // there are two hardware pixels per software pixel, we can tolerate
      // values of 27px and 27.5px, but not 27.2px. Hence we round to the
      // nearest acceptable value.
      assert.equal(getComputedStyle(editorElement).lineHeight, "27px");
      assert.notEqual(editor.getLineHeightInPixels(), initialLineHeight);
    });

    it("adjusts the line-height to a value that is appropriate for the display's pixel density (when the value is given as a bare number and needs rounding)", async () => {
      specClock.useRealClock();
      const initialLineHeight = editor.getLineHeightInPixels();
      testMocks.getter(window, "devicePixelRatio", () => 2);
      lumine.config.set("editor.fontSize", 16);
      lumine.config.set("editor.lineHeight", 1.7);
      await conditionPromise(() => {
        return getComputedStyle(editorElement).lineHeight === "27px";
      });
      // The ratio expressed would result in a line height of 27.2px. When
      // there are two hardware pixels per software pixel, we can tolerate
      // values of 27px and 27.5px, but not 27.2px. Hence we round to the
      // nearest acceptable value.
      assert.equal(getComputedStyle(editorElement).lineHeight, "27px");
      assert.notEqual(editor.getLineHeightInPixels(), initialLineHeight);
    });

    // This last spec covers all cases where we opt out of adjusting the
    // `line-height` value. Since it can technically be any valid CSS
    // measurement, there are limits to our ability to adjust it.
    it("respects the specified 'editor.lineHeight' when the value is more exotic", async () => {
      specClock.useRealClock();
      const initialLineHeight = editor.getLineHeightInPixels();
      testMocks.getter(window, "devicePixelRatio", () => 2);
      lumine.config.set("editor.fontSize", 16);
      lumine.config.set("editor.lineHeight", "1.7em");
      await conditionPromise(() => {
        return getComputedStyle(editorElement).lineHeight === "27.2px";
      });
      // The ratio expressed would result in a line height of 27.2px. Since it
      // was specified in `em`, we don't try to normalize it to pixels, so
      // we'll allow the value even though it doesn't conform to the hardware
      // pixel grid.
      assert.equal(getComputedStyle(editorElement).lineHeight, "27.2px");
      assert.notEqual(editor.getLineHeightInPixels(), initialLineHeight);
    });
  });

  describe("panel containers", () => {
    it("keeps the Ctrl-wheel capture listener off panels in both window types", async (t) => {
      specClock.useRealClock();
      const main = lumine.workspace.getElement();
      globalThis.attachToDOM(main);
      const extra = await lumine.workspace.openEditorWindow({ show: false });
      try {
        const getConfig = t.mock.method(lumine.config, "get");
        for (const root of [main, extra.getElement()]) {
          const event = new root.ownerDocument.defaultView.WheelEvent("wheel", {
            ctrlKey: true,
            deltaY: 50,
            bubbles: true,
            cancelable: true,
          });
          getConfig.mock.resetCalls();
          for (const panel of Object.values(root.panelContainers)) panel.dispatchEvent(event);
          assert.ok(
            !getConfig.mock.calls.some((call) =>
              isDeepStrictEqual(call.arguments, ["editor.ctrlWheelScrollsAllPanes"]),
            ),
          );
          root.paneContainer.dispatchEvent(event);
          globalThis.assertCalledWith(getConfig, "editor.ctrlWheelScrollsAllPanes");
        }
      } finally {
        await lumine.workspace.discardEditorWindows();
      }
    });

    it("inserts panel container elements in the correct places in the DOM", () => {
      const workspaceElement = lumine.workspace.getElement();

      const leftContainer = workspaceElement.querySelector("lumine-panel-container.left");
      const rightContainer = workspaceElement.querySelector("lumine-panel-container.right");
      assert.equal(leftContainer.nextSibling, workspaceElement.verticalAxis);
      assert.equal(rightContainer.previousSibling, workspaceElement.verticalAxis);

      const topContainer = workspaceElement.querySelector("lumine-panel-container.top");
      const bottomContainer = workspaceElement.querySelector("lumine-panel-container.bottom");
      assert.equal(topContainer.nextSibling, workspaceElement.paneContainer);
      assert.equal(bottomContainer.previousSibling, workspaceElement.paneContainer);

      const headerContainer = workspaceElement.querySelector("lumine-panel-container.header");
      const footerContainer = workspaceElement.querySelector("lumine-panel-container.footer");
      assert.equal(headerContainer.nextSibling, workspaceElement.horizontalAxis);
      assert.equal(footerContainer.previousSibling, workspaceElement.horizontalAxis);

      const modalContainer = workspaceElement.querySelector("lumine-panel-container.modal");
      assert.equal(modalContainer.parentNode, workspaceElement);
    });

    it("stretches header/footer panels to the workspace width", () => {
      const workspaceElement = lumine.workspace.getElement();
      globalThis.attachToDOM(workspaceElement);
      assert.ok(workspaceElement.offsetWidth > 0);

      const headerItem = copyableElement("div");
      lumine.workspace.addHeaderPanel({ item: headerItem });
      assert.deepEqual(headerItem.offsetWidth, workspaceElement.offsetWidth);

      const footerItem = copyableElement("div");
      lumine.workspace.addFooterPanel({ item: footerItem });
      assert.deepEqual(footerItem.offsetWidth, workspaceElement.offsetWidth);
    });

    it("shrinks horizontal axis according to header/footer panels height", () => {
      const workspaceElement = lumine.workspace.getElement();
      workspaceElement.style.height = "100px";
      const horizontalAxisElement = workspaceElement.querySelector(
        "lumine-workspace-axis.horizontal",
      );
      globalThis.attachToDOM(workspaceElement);

      const originalHorizontalAxisHeight = horizontalAxisElement.offsetHeight;
      assert.ok(workspaceElement.offsetHeight > 0);
      assert.ok(originalHorizontalAxisHeight > 0);

      const headerItem = copyableElement("div");
      headerItem.style.height = "10px";
      lumine.workspace.addHeaderPanel({ item: headerItem });
      assert.ok(headerItem.offsetHeight > 0);

      const footerItem = copyableElement("div");
      footerItem.style.height = "15px";
      lumine.workspace.addFooterPanel({ item: footerItem });
      assert.ok(footerItem.offsetHeight > 0);

      assert.deepEqual(
        horizontalAxisElement.offsetHeight,
        originalHorizontalAxisHeight - headerItem.offsetHeight - footerItem.offsetHeight,
      );
    });
  });

  describe("splitting and copying an editor preserves the scroll position", () => {
    it("keeps the copied editor at the same visual position (diagnostic)", async () => {
      specClock.useRealClock();
      const workspaceElement = lumine.workspace.getElement();
      workspaceElement.style.height = "400px";
      workspaceElement.style.width = "1000px";
      globalThis.attachToDOM(workspaceElement);

      lumine.config.set("editor.softWrap", true);
      const editor = await lumine.workspace.open();
      const lines = [];
      for (let i = 0; i < 400; i++) lines.push(`line ${i} ` + "word ".repeat(30));
      editor.setText(lines.join("\n"));

      const sourceComponent = editor.getElement().component;
      await conditionPromise(
        () => sourceComponent.hasInitialMeasurements && sourceComponent.getMaxScrollTop() > 0,
      );
      await sourceComponent.getNextUpdatePromise();

      sourceComponent.setScrollTop(Math.round(sourceComponent.getMaxScrollTop() / 2));
      await sourceComponent.getNextUpdatePromise();

      const midPixel =
        sourceComponent.getScrollTop() + sourceComponent.getScrollContainerClientHeight() / 2;
      const midRow = sourceComponent.rowForPixelPosition(midPixel);
      const midBufferPosition = editor.bufferPositionForScreenPosition([midRow, 0]);

      await lumine.workspace.copyPaneItem(lumine.workspace.getActivePaneItem(), {
        splitDirection: "right",
      });
      const copyEditor = lumine.workspace.getActivePane().getActiveItem();
      const copyComponent = copyEditor.getElement().component;

      // Wait for the new pane to settle to roughly half the width.
      await conditionPromise(
        () =>
          copyComponent.hasInitialMeasurements &&
          copyComponent.getScrollContainerClientWidth() > 0 &&
          copyComponent.getScrollContainerClientWidth() < 600,
      );
      await copyComponent.getNextUpdatePromise();

      // The source pane reflows to the same half width in parallel and may
      // settle later than the copy; only once both panes agree on width and
      // wrapping are their absolute scroll positions comparable. Headless CI
      // windows don't reliably deliver ResizeObserver callbacks, so nudge both
      // components to re-measure on every poll, as a real resize event would.
      await conditionPromise(() => {
        sourceComponent.didResize();
        copyComponent.didResize();
        return (
          Math.abs(
            sourceComponent.getScrollContainerClientWidth() -
              copyComponent.getScrollContainerClientWidth(),
          ) <= 1 && editor.getScreenLineCount() === copyEditor.getScreenLineCount()
        );
      });

      const lineHeight = copyComponent.getLineHeight();
      const sourceRowAfter = editor.screenPositionForBufferPosition(midBufferPosition).row;
      const sourceOffsetAfter =
        sourceComponent.pixelPositionBeforeBlocksForRow(sourceRowAfter) -
        sourceComponent.getScrollTop();
      const copyRow = copyEditor.screenPositionForBufferPosition(midBufferPosition).row;
      const copyOffset =
        copyComponent.pixelPositionBeforeBlocksForRow(copyRow) - copyComponent.getScrollTop();

      // The copied editor lands on the same visual position as the source: the
      // anchored buffer row sits at the same viewport offset, and the overall
      // scroll matches (both panes now share the settled half width).
      assert.ok(Math.abs(copyOffset - sourceOffsetAfter) < lineHeight);
      assert.ok(
        Math.abs(copyComponent.getScrollTop() - sourceComponent.getScrollTop()) < 2 * lineHeight,
      );
    });
  });

  describe("destroying a large soft-wrapped editor while attached", () => {
    it("does not crash the renderer process (regression)", async () => {
      // Destroying an attached editor emits synchronous marker and decoration
      // events mid-teardown. With the synchronous updates used in specs,
      // rendering from those events repopulated the destroyed display layer's
      // spatial index and read the already-released buffer, crashing the
      // renderer process natively.
      specClock.useRealClock();
      const workspaceElement = lumine.workspace.getElement();
      workspaceElement.style.height = "400px";
      workspaceElement.style.width = "1000px";
      globalThis.attachToDOM(workspaceElement);

      lumine.config.set("editor.softWrap", true);
      const editor = await lumine.workspace.open();
      const lines = [];
      for (let i = 0; i < 400; i++) lines.push(`line ${i} ` + "word ".repeat(30));
      editor.setText(lines.join("\n"));

      const component = editor.getElement().component;
      await conditionPromise(
        () => component.hasInitialMeasurements && component.getMaxScrollTop() > 0,
      );
      await component.getNextUpdatePromise();
      assert.ok(editor.getScreenLineCount() > 400);

      editor.destroy();

      // Reaching this point without the renderer process crashing is the real
      // assertion of this spec.
      assert.equal(editor.isDestroyed(), true);
    });
  });

  describe("the 'window:toggle-invisibles' command", () => {
    it("shows/hides invisibles in all open and future editors", () => {
      const workspaceElement = lumine.workspace.getElement();
      assert.equal(lumine.config.get("editor.showInvisibles"), false);
      lumine.commands.dispatch(workspaceElement, "window:toggle-invisibles");
      assert.equal(lumine.config.get("editor.showInvisibles"), true);
      lumine.commands.dispatch(workspaceElement, "window:toggle-invisibles");
      assert.equal(lumine.config.get("editor.showInvisibles"), false);
    });
  });

  describe("the 'git:colorize-toggle' command", () => {
    it("toggles git-status colorization for this window only", () => {
      const workspaceElement = lumine.workspace.getElement();
      assert.equal(document.body.classList.contains("git-colorize-disabled"), false);
      lumine.commands.dispatch(workspaceElement, "git:colorize-toggle");
      assert.equal(document.body.classList.contains("git-colorize-disabled"), true);
      lumine.commands.dispatch(workspaceElement, "git:colorize-toggle");
      assert.equal(document.body.classList.contains("git-colorize-disabled"), false);
    });
  });

  describe("the 'window:run-package-specs' command", () => {
    it("runs the package specs for the active item's project path, or the first project path", (t) => {
      const workspaceElement = lumine.workspace.getElement();
      t.mock.method(ipcRenderer, "send", () => {});

      // No project paths. Don't try to run specs.
      lumine.commands.dispatch(workspaceElement, "window:run-package-specs");
      assert.ok(
        !ipcRenderer.send.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["run-package-specs"]),
        ),
      );

      const projectPaths = [
        globalThis.createTempDirectory("dir1-"),
        globalThis.createTempDirectory("dir2-"),
      ];
      lumine.project.setPaths(projectPaths);

      // No active item. Use first project directory.
      lumine.commands.dispatch(workspaceElement, "window:run-package-specs");
      assert.ok(
        ipcRenderer.send.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "run-package-specs",
            path.join(projectPaths[0], "test", "integration"),
            {},
          ]),
        ),
      );
      ipcRenderer.send.mock.resetCalls();

      // Active item doesn't implement ::getPath(). Use first project directory.
      const item = copyableElement("div");
      lumine.workspace.getActivePane().activateItem(item);
      lumine.commands.dispatch(workspaceElement, "window:run-package-specs");
      assert.ok(
        ipcRenderer.send.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "run-package-specs",
            path.join(projectPaths[0], "test", "integration"),
            {},
          ]),
        ),
      );
      ipcRenderer.send.mock.resetCalls();

      // Active item has no path. Use first project directory.
      item.getPath = () => null;
      lumine.commands.dispatch(workspaceElement, "window:run-package-specs");
      assert.ok(
        ipcRenderer.send.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "run-package-specs",
            path.join(projectPaths[0], "test", "integration"),
            {},
          ]),
        ),
      );
      ipcRenderer.send.mock.resetCalls();

      // Active item has path. Use project path for item path.
      item.getPath = () => path.join(projectPaths[1], "a-file.txt");
      lumine.commands.dispatch(workspaceElement, "window:run-package-specs");
      assert.ok(
        ipcRenderer.send.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "run-package-specs",
            path.join(projectPaths[1], "test", "integration"),
            {},
          ]),
        ),
      );
      ipcRenderer.send.mock.resetCalls();
    });

    it("passes additional options to the spec window", (t) => {
      const workspaceElement = lumine.workspace.getElement();
      t.mock.method(ipcRenderer, "send", () => {});

      const projectPath = globalThis.createTempDirectory("dir1-");
      lumine.project.setPaths([projectPath]);
      workspaceElement.runPackageSpecs({
        env: { LUMINE_GITHUB_BABEL_ENV: "coverage" },
      });

      assert.ok(
        ipcRenderer.send.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "run-package-specs",
            path.join(projectPath, "test", "integration"),
            { env: { LUMINE_GITHUB_BABEL_ENV: "coverage" } },
          ]),
        ),
      );
    });
  });

  describe("ctrl+wheel scrolling over a text editor", () => {
    const FRAME = 1000 / 60;
    let workspaceElement, editor1, editor2, component1, component2;

    function stubAnimationFrames(component) {
      component.scrollAnimator.raf = () => 0;
      component.scrollAnimator.caf = () => {};
    }

    function driveAnimationToCompletion(component, maxFrames = 1000) {
      let frames = 0;
      while (component.scrollAnimator.isAnimating() && frames < maxFrames) {
        component.scrollAnimator.advance(FRAME);
        frames++;
      }
      assert.equal(component.scrollAnimator.isAnimating(), false);
    }

    beforeEach(async (t) => {
      // conditionPromise below polls with real setTimeout ticks, which never
      // fire under the fake clock the harness installs by default.
      specClock.useRealClock();
      // The wheel controllers subscribe when the editors mount. A Windows
      // runner can request reduced motion and finish a glide on the first input.
      const motion = Object.assign(new EventTarget(), { matches: false });
      const matchMedia = window.matchMedia.bind(window);
      t.mock.method(window, "matchMedia", (query) =>
        query === "(prefers-reduced-motion: reduce)" ? motion : matchMedia(query),
      );
      workspaceElement = lumine.workspace.getElement();
      workspaceElement.style.height = "200px";
      workspaceElement.style.width = "600px";
      globalThis.attachToDOM(workspaceElement);

      editor1 = await lumine.workspace.open();
      editor1.setText("one\n".repeat(100));
      editor2 = await lumine.workspace.open(null, { split: "right" });
      editor2.setText("two\n".repeat(100));

      component1 = editor1.getElement().getComponent();
      component2 = editor2.getElement().getComponent();
      stubAnimationFrames(component1);
      stubAnimationFrames(component2);
      // Wait on the observable condition, not on getNextUpdatePromise(): if
      // every pending update has already flushed by this point, that promise
      // waits for an update that never comes and times the spec out.
      await conditionPromise(
        () => component1.hasInitialMeasurements && component2.hasInitialMeasurements,
      );
    });

    it("leaves empty and already consumed gestures out of pane synchronization", (t) => {
      const apply = t.mock.method(component2, "applyWheelScroll");
      const source = editor1.getElement();
      for (const [deltaY, cancelable] of [
        [0, true],
        [100, true],
        [100, false],
      ]) {
        const event = new WheelEvent("wheel", {
          bubbles: true,
          cancelable,
          deltaY,
          ctrlKey: true,
        });
        if (deltaY && cancelable) event.preventDefault();
        source.dispatchEvent(event);
      }
      assert.equal(apply.mock.callCount(), 0);
    });

    it("lets a scrolling result decide what to do with Ctrl wheel", (t) => {
      const apply = t.mock.method(component2, "applyWheelScroll");
      const port = document.createElement("div");
      port.className = "lumine-scrollport";
      port.dataset.lumineScrollable = "y";
      component1.refs.content.appendChild(port);
      t.after(() => port.remove());
      const consume = t.mock.fn((event) => event.stopPropagation());
      port.addEventListener("wheel", consume);
      port.dispatchEvent(
        new WheelEvent("wheel", {
          ctrlKey: true,
          deltaY: 80,
          cancelable: true,
          bubbles: true,
        }),
      );
      assert.equal(consume.mock.callCount(), 1);
      assert.equal(apply.mock.callCount(), 0);
    });

    it("scrolls all visible center-pane editors together", (t) => {
      const scroll1 = t.mock.method(component1, "applyWheelScroll");
      const scroll2 = t.mock.method(component2, "applyWheelScroll");
      const event = new WheelEvent("wheel", {
        deltaY: 50,
        deltaMode: 0,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      editor1.getElement().dispatchEvent(event);

      assert.equal(event.defaultPrevented, true);
      for (const scroll of [scroll1, scroll2]) {
        assert.equal(scroll.mock.callCount(), 1);
        assert.equal(scroll.mock.calls.at(-1).arguments[2], event.timeStamp);
        assert.equal(scroll.mock.calls.at(-1).arguments[4], 1);
      }
      driveAnimationToCompletion(component1);
      driveAnimationToCompletion(component2);
      assert.ok(component1.getScrollTop() > 0);
      assert.ok(component2.getScrollTop() > 0);
      assert.equal(component1.getScrollTop(), component2.getScrollTop());
    });

    it("scrolls only the hovered editor when the setting is disabled", (t) => {
      lumine.config.set("editor.ctrlWheelScrollsAllPanes", false);
      const scroll1 = t.mock.method(component1, "applyWheelScroll");
      const scroll2 = t.mock.method(component2, "applyWheelScroll");

      const event = new WheelEvent("wheel", {
        deltaY: 50,
        deltaMode: 0,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      editor1.getElement().dispatchEvent(event);

      assert.equal(scroll1.mock.callCount(), 1);
      assert.equal(scroll1.mock.calls.at(-1).arguments[2], event.timeStamp);
      assert.equal(scroll1.mock.calls.at(-1).arguments[4], 1);
      assert.equal(scroll2.mock.callCount(), 0);
      driveAnimationToCompletion(component1);
      driveAnimationToCompletion(component2);
      assert.ok(component1.getScrollTop() > 0);
      assert.equal(component2.getScrollTop(), 0);
    });

    for (const hovered of [0, 1]) {
      it(`delivers Ctrl wheel only once to a linked pair from pane ${hovered + 1}`, (t) => {
        const editors = [editor1, editor2];
        const components = [component1, component2];
        for (const editor of editors)
          editor.update({ smoothScrolling: false, wheelScrollMultiplier: 1 });
        const link = editor1.getElement().linkScroll(editor2.getElement());
        t.after(() => link.dispose());
        const calls = components.map((component) => t.mock.method(component, "applyWheelScroll"));
        for (const deltaY of [90, -30]) {
          const event = new WheelEvent("wheel", {
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
            deltaY,
          });
          editors[hovered].getElement().dispatchEvent(event);
          assert.ok(event.defaultPrevented);
        }
        assert.equal(calls[hovered].mock.callCount(), 2);
        assert.equal(calls[1 - hovered].mock.callCount(), 0);
        assert.equal(component1.getScrollTop(), 60);
        assert.equal(component2.getScrollTop(), 60);
      });
    }

    it("reverses an unfinished linked Ctrl wheel glide over the other pane", (t) => {
      for (const editor of [editor1, editor2]) {
        editor.update({ smoothScrolling: true, wheelScrollMultiplier: 1 });
      }
      const link = editor1.getElement().linkScroll(editor2.getElement());
      t.after(() => link.dispose());
      const wheel = (editor, deltaY) =>
        editor
          .getElement()
          .dispatchEvent(
            new WheelEvent("wheel", { ctrlKey: true, bubbles: true, cancelable: true, deltaY }),
          );
      wheel(editor1, 200);
      component1.scrollAnimator.advance(FRAME);
      const start = component1.getScrollTop();
      assert.ok(start > 0 && start < 200);
      wheel(editor2, -100);
      driveAnimationToCompletion(component1);
      driveAnimationToCompletion(component2);
      assert.ok(component1.getScrollTop() < start);
      assert.equal(component1.getScrollTop(), component2.getScrollTop());
    });

    for (const smoothScrolling of [false, true]) {
      it(`keeps independent horizontal motion on a vertical-only pair with smooth scrolling ${smoothScrolling}`, (t) => {
        for (const editor of [editor1, editor2]) {
          editor.setSoftWrapped(false);
          editor.setText(("x".repeat(150) + "\n").repeat(100));
          editor.update({ smoothScrolling, wheelScrollMultiplier: 1 });
          editor.getElement().getComponent().updateSync();
        }
        const link = editor1.getElement().linkScroll(editor2.getElement(), { horizontal: false });
        t.after(() => link.dispose());
        const secondary = t.mock.method(component1, "applyWheelScroll");
        editor2.getElement().dispatchEvent(
          new WheelEvent("wheel", {
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
            deltaX: 20,
            deltaY: 40,
          }),
        );
        assert.deepEqual(secondary.mock.calls[0].arguments.slice(0, 2), [20, 0]);
        driveAnimationToCompletion(component2);
        driveAnimationToCompletion(component1);
        for (const component of [component1, component2]) {
          assert.equal(component.getScrollTop(), 40);
          assert.equal(component.getScrollLeft(), 20);
        }
      });
    }

    it("includes a split comparison inside a single pane item in both directions", async (t) => {
      const pane = lumine.workspace.paneForItem(editor1);
      const host = document.createElement("div");
      host.style.cssText = "display:flex;height:150px;width:280px";
      const columns = [0, 1].map(() => {
        const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
        editor.setText("patch\n".repeat(100));
        editor.getElement().style.cssText = "height:150px;width:140px";
        host.appendChild(editor.getElement());
        t.after(() => editor.destroy());
        return editor.getElement();
      });
      const item = { getElement: () => host, getTitle: () => "Comparison" };
      pane.activateItem(item);
      await conditionPromise(
        () => columns.every((column) => column.isVisible()),
        "both embedded editors visible",
      );
      const link = columns[0].linkScroll(columns[1]);
      t.after(() => link.dispose());
      for (const element of [...columns, editor2.getElement()])
        element.getModel().update({ smoothScrolling: false, wheelScrollMultiplier: 1 });
      for (const source of [columns[1], editor2.getElement()]) {
        const top = columns[0].getScrollTop();
        const event = new WheelEvent("wheel", {
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          deltaY: 32,
        });
        source.dispatchEvent(event);
        assert.ok(event.defaultPrevented);
        for (const element of [...columns, editor2.getElement()])
          assert.equal(element.getScrollTop(), top + 32);
      }
    });

    it("carries the source Alt-wheel gain to every pane while preserving their wheel multipliers", (t) => {
      editor1.update({
        altWheelScrollMultiplier: 7.5,
        wheelScrollMultiplier: 0.3,
        smoothScrolling: true,
      });
      editor2.update({
        altWheelScrollMultiplier: 3,
        wheelScrollMultiplier: 0.6,
        smoothScrolling: true,
      });
      const scroll1 = t.mock.method(component1, "applyWheelScroll");
      const scroll2 = t.mock.method(component2, "applyWheelScroll");
      const animator1 = t.mock.method(component1.scrollAnimator, "scrollBy");
      const animator2 = t.mock.method(component2.scrollAnimator, "scrollBy");
      const event = new WheelEvent("wheel", {
        deltaY: 50,
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      editor1.getElement().dispatchEvent(event);

      assert.equal(event.defaultPrevented, true);
      for (const scroll of [scroll1, scroll2]) {
        assert.equal(scroll.mock.callCount(), 1);
        assert.equal(scroll.mock.calls.at(-1).arguments[2], event.timeStamp);
        assert.equal(scroll.mock.calls.at(-1).arguments[4], 7.5);
      }
      assert.equal(scroll1.mock.calls.at(-1).arguments[1], scroll2.mock.calls.at(-1).arguments[1]);
      assert.equal(animator1.mock.calls.at(-1).arguments[0].distanceScale, 7.5);
      assert.equal(animator2.mock.calls.at(-1).arguments[0].distanceScale, 7.5);
      driveAnimationToCompletion(component1);
      driveAnimationToCompletion(component2);
      assert.ok(component1.getScrollTop() > 0);
      assert.equal(component2.getScrollTop(), component1.getScrollTop() * 2);
    });

    it("preserves system momentum when scrolling all center-pane editors", (t) => {
      const scroll1 = t.mock.method(component1, "applyWheelScroll");
      const scroll2 = t.mock.method(component2, "applyWheelScroll");
      const event = new WheelEvent("wheel", {
        deltaY: 50,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      // Test forwarding independently of platform support for the native flag.
      Object.defineProperty(event, "momentum", { value: true });
      editor1.getElement().dispatchEvent(event);

      assert.equal(event.defaultPrevented, true);
      for (const [scroll, component] of [
        [scroll1, component1],
        [scroll2, component2],
      ]) {
        assert.equal(scroll.mock.callCount(), 1);
        assert.equal(scroll.mock.calls.at(-1).arguments[3], true);
        assert.equal(scroll.mock.calls.at(-1).arguments[4], 1);
        component.scrollAnimator.advance(FRAME);
        assert.ok(component.getScrollTop() > 0);
        assert.equal(component.scrollAnimator.isAnimating(), false);
      }
      assert.equal(component1.getScrollTop(), component2.getScrollTop());
    });

    it("ignores ctrl+wheel events that don't originate from a text editor", () => {
      const event = new WheelEvent("wheel", {
        deltaY: 50,
        deltaMode: 0,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      workspaceElement.dispatchEvent(event);

      assert.equal(event.defaultPrevented, false);
      assert.equal(component1.getScrollTop(), 0);
      assert.equal(component2.getScrollTop(), 0);
    });
  });
});
