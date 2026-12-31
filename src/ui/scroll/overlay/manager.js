"use strict";

// Also serialized into isolated documents. All dependencies enter through the factory.
module.exports = function createManager(DOMScrollbarController) {
  const candidates =
    "div,section,article,main,nav,aside,pre,ul,ol,textarea,dialog,.dialog-form,table,[data-scroll-wheel],[data-scrollbar],[data-scrollbar-kind],[data-scrollbar-layout],[data-scrollbar-z-index]";
  // The editor mounts overlays alongside its rendering container. Prune that
  // container before visiting any lines, tokens or virtual editor scrollbars.
  const excluded =
    "lumine-text-editor > :not(lumine-overlay),.lumine-scrollbar,.lumine-scrollbar-overlay,[data-scrollbar='none'],.xterm";
  const inactive = "data-pane-layout-inactive";
  const dockWrapper = "lumine-dock-content-wrapper";
  const paneHost = `[${inactive}], .${dockWrapper}[inert], lumine-pane > .item-views > [style]`;

  // The dock collapses only its mask. Its mounted contents keep their full
  // dimensions while hidden or restoring. A visible drop target is not inert.
  function inactiveDock(element) {
    return element.hasAttribute("inert") && element.classList.contains(dockWrapper);
  }

  function collapsedItem(element) {
    return (
      element.hasAttribute("style") &&
      element.parentElement?.classList.contains("item-views") &&
      element.parentElement.parentElement?.localName === "lumine-pane" &&
      element.style?.display === "none"
    );
  }

  class DOMScrollbarManager {
    constructor({
      document,
      scheduleRead,
      scheduleWrite,
      bindWheel,
      bindPanel,
      interruptNavigation,
      ownsNativeWheel,
    } = {}) {
      this.document = document;
      this.bindWheel = bindWheel;
      this.bindPanel = bindPanel;
      this.interruptNavigation = interruptNavigation;
      this.window = document.defaultView;
      this.scheduleRead =
        scheduleRead ||
        ((callback) => {
          const handle = this.window.requestAnimationFrame(callback);
          return { dispose: () => this.window.cancelAnimationFrame(handle) };
        });
      this.scheduleWrite = scheduleWrite || ((callback) => callback());
      this.controllers = new Map();
      this.visibilityTargets = new Map();
      this.scrollDependents = new Map();
      // Only nested rails need to follow an ancestor as it scrolls. Leave
      // resize and content observation active even far outside the viewport.
      // A small lead lets the shared read/write batch prepare incoming rails.
      if (this.window.IntersectionObserver) {
        this.intersections = new this.window.IntersectionObserver(
          (entries) => {
            for (const { target, isIntersecting } of entries) {
              const controller = this.controllers.get(target);
              if (!controller?.watchingIntersection || target.ownerDocument !== document) continue;
              if (Boolean(controller.offscreen) === !isIntersecting) continue;
              controller.offscreen = !isIntersecting;
              if (isIntersecting) this.invalidate(controller);
              else this.suspendScrollRouting(controller);
            }
          },
          { rootMargin: "240px", scrollMargin: "240px" },
        );
      }
      this.retiredEndStyles = new WeakMap();
      this.dirty = new Set();
      this.roots = new Set([document.body]);
      this.deferredRoots = new WeakMap();
      this.classRoots = new Map();
      this.listeners = {
        scroll: (event) => {
          const port = event.target;
          const controller = this.controllers.get(port);
          if (controller) {
            if (controller.suspendIfInactive()) return;
            const { scrollTop, scrollLeft } = port;
            controller.followScroll(
              controller.scrollTop !== scrollTop,
              controller.scrollLeft !== scrollLeft,
            );
            controller.syncPosition(scrollTop, scrollLeft);
          }
          // Unmanaged lists can still use native scrolling.
          else if (port.matches?.("ol, ul, [role=listbox], [role=grid], [role=tree]"))
            this.holdScrollHover(port);
          const dependents = this.scrollDependents.get(event.target);
          if (dependents) for (const controller of dependents) this.invalidate(controller);
        },
        // A managed wheel confirms its own end. The capture phase can still
        // see an early notification from the first frame of a new impulse.
        scrollend: (event) => {
          if (!ownsNativeWheel?.(event.target)) this.controllers.get(event.target)?.stopFollowing();
        },
        pointerover: (event) => {
          if (!this.pointerTarget && !this.hoverPort) this.trackPointer(event);
          this.syncVisibility(event);
        },
        pointerout: (event) => this.syncVisibility(event),
        pointermove: (event) => this.trackPointer(event),
      };
      for (const [name, callback] of Object.entries(this.listeners))
        document.addEventListener(name, callback, true);
      this.resize = () => this.refresh();
      this.window.addEventListener("resize", this.resize);
      this.mutations = new this.window.MutationObserver((records) => {
        const pointer = this.pointerTarget;
        if (pointer && (!pointer.isConnected || pointer.ownerDocument !== document)) {
          this.pointerTarget = null;
          // A list may replace its rows while the port itself stays mounted.
          while (this.hoverPath?.length && !this.hoverScope.contains(this.hoverPath[0]))
            this.hoverPath.shift().removeAttribute("data-scroll-hover");
        }
        const port = this.hoverPort;
        if (port && (!port.isConnected || port.ownerDocument !== document))
          this.releaseScrollHover();
        const affected = new Set();
        const stylesChanged = new Set();
        const ignored = new Set();
        const classTargets = new Set();
        let relevant = false;
        for (const record of records) {
          const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
          // Disposing a removed row can still emit class and style records
          // until its parent's childList record is delivered. Only the live
          // parent needs to be considered for layout and controller cleanup.
          if (!target?.isConnected || target.ownerDocument !== document || ignored.has(target))
            continue;
          // Other inert controls can remain visible and scrollable.
          if (record.attributeName === "inert" && !target.classList.contains(dockWrapper)) continue;
          if (target.closest(excluded)) {
            ignored.add(target);
            if (target.dataset.scrollbar === "none") {
              for (const controller of [...this.controllers.values()])
                if (target.contains(controller.element)) controller.destroy();
            }
            continue;
          }
          if (record.type === "attributes") {
            // MutationRecord carries the old class but the target already
            // has the last value of this delivery. Compare only the first.
            if (record.attributeName === "class") {
              if (classTargets.has(target)) continue;
              classTargets.add(target);
            }
            // Moving a fixed overlay also moves its tracks. The renderer writes
            // these coordinates on every placement, even with unchanged content.
            if (target.localName === "lumine-overlay" && record.attributeName === "style") continue;
            if (this.isChromeAttribute(record)) continue;
          }
          relevant = true;
          const controller = this.nearestController(target);
          if (controller) {
            if (record.type === "childList" && target === controller.element)
              controller.observeChildren(record.addedNodes, record.removedNodes);
            affected.add(controller);
          }
          if (record.type === "attributes") {
            if (record.attributeName === "class") {
              if (!this.classRoots.has(target)) this.classRoots.set(target, record.oldValue || "");
            } else if (record.attributeName === inactive) {
              // Visibility alone changes the geometry of known scrollports.
              // Only rediscover subtrees that changed while the tab was hidden.
              if (!target.hasAttribute(inactive)) this.resumeScan(target);
            } else {
              this.addRoot(target);
            }
            // An ancestor's visibility, overflow or positioning can change the
            // geometry and clipping of scrollports below it.
            for (const current of this.controllers.values())
              if (target.contains(current.element)) {
                affected.add(current);
                stylesChanged.add(current);
              }
          } else {
            for (const node of record.addedNodes)
              if (
                node.nodeType === 1 &&
                node.isConnected &&
                node.ownerDocument === document &&
                !node.closest(excluded)
              )
                this.addRoot(node);
          }
        }
        if (!relevant) return;
        for (const controller of affected) {
          this.invalidate(controller, stylesChanged.has(controller));
        }
        if (
          this.roots.size ||
          this.classRoots.size ||
          this.dirty.size ||
          [...this.controllers.keys()].some(
            (element) => !element.isConnected || element.ownerDocument !== this.document,
          )
        )
          this.schedule();
      });
      this.mutations.observe(document.body, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: [
          "class",
          "style",
          "data-scrollbar",
          "data-scroll-wheel",
          "data-scrollbar-layout",
          "data-scrollbar-kind",
          "data-scrollbar-z-index",
          inactive,
          "inert",
          "hidden",
          "open",
        ],
      });
      this.schedule();
    }

    // Scrolling can generate boundary events and retarget CSS :hover under
    // a stationary mouse. Only actual motion chooses another item. Native
    // scrolling, click targets and selection remain independent of this path.
    trackPointer(event) {
      if (event.pointerType === "touch") return;
      if (event.clientX === this.pointerX && event.clientY === this.pointerY) return;
      this.pointerX = event.clientX;
      this.pointerY = event.clientY;
      this.pointerTarget = event.target;
      if (this.hoverPort) this.releaseScrollHover();
    }

    holdScrollHover(port) {
      if (this.hoverScope?.contains(port)) return;
      // Some views paint their sticky headers alongside the scrolling list.
      const parent = port.parentElement;
      const scope = parent?.hasAttribute("data-scroll-hover-scope") ? parent : port;
      // Large lists can own hover on individual rows. Marking their common
      // ancestors would invalidate styles for the entire mounted subtree.
      if (scope.getAttribute("data-scroll-hover-scope") === "local") return;
      if (!scope.matches(":hover")) return;
      if (this.hoverPort) this.releaseScrollHover();
      this.hoverPort = port;
      this.hoverScope = scope;
      this.hoverPath = [];
      scope.setAttribute("data-scroll-hover-muted", "");
      if (!this.pointerTarget || !scope.contains(this.pointerTarget)) return;
      for (let node = this.pointerTarget; node && node !== scope; node = node.parentElement) {
        this.hoverPath.push(node);
        node.setAttribute("data-scroll-hover", "");
      }
    }

    releaseScrollHover() {
      for (const node of this.hoverPath) node.removeAttribute("data-scroll-hover");
      this.hoverScope.removeAttribute("data-scroll-hover-muted");
      this.hoverScope = this.hoverPort = this.hoverPath = null;
    }

    nearestController(node) {
      for (
        let element = node.nodeType === 1 ? node : node.parentElement;
        element;
        element = element.parentElement
      ) {
        const controller = this.controllers.get(element);
        if (controller) return controller;
      }
      return null;
    }

    // Mount/unmount owns only this class and the native chrome override. Ignore
    // those mutations while still observing authored changes on a scrollport.
    isChromeAttribute(record) {
      const controller = this.controllers.get(record.target);
      if (record.attributeName === "class") {
        if (
          controller &&
          (!record.target.classList.contains("lumine-scrollport") ||
            record.target.classList.contains("lumine-scrollport-gutter") !==
              (controller.layout === "gutter"))
        )
          return false;
        const withoutChrome = (value) =>
          value
            .split(/\s+/)
            .filter(
              (name) => name && name !== "lumine-scrollport" && name !== "lumine-scrollport-gutter",
            )
            .sort()
            .join(" ");
        const before = record.oldValue || "";
        const after = record.target.getAttribute("class") || "";
        return before === after || withoutChrome(before) === withoutChrome(after);
      }
      if (record.attributeName !== "style") return false;
      this.attributeStyle ??= this.document.createElement("span").style;
      const endStyles = controller?.endStyles || this.retiredEndStyles.get(record.target);
      if (controller?.hasPendingPaddingChange()) return false;
      const withoutChrome = (value) => {
        this.attributeStyle.cssText = value || "";
        this.attributeStyle.removeProperty("scrollbar-width");
        if (endStyles)
          for (const [property, state] of endStyles) {
            const value = this.attributeStyle.getPropertyValue(property);
            const priority = this.attributeStyle.getPropertyPriority(property);
            if (
              state.chromeValues.has(`${value}:${priority}`) ||
              (value === state.authored.value && priority === state.authored.priority)
            )
              this.attributeStyle.removeProperty(property);
          }
        return this.attributeStyle.cssText;
      };
      return withoutChrome(record.oldValue) === withoutChrome(record.target.getAttribute("style"));
    }

    addRoot(root) {
      for (let ancestor = root; ancestor; ancestor = ancestor.parentElement)
        if (this.roots.has(ancestor)) return;
      this.roots.add(root);
    }

    attach(element, options = {}, initial) {
      let controller = this.controllers.get(element);
      if (!controller) {
        controller = new DOMScrollbarController(this, element, options, initial);
        this.controllers.set(element, controller);
      } else {
        Object.assign(controller.options, options);
        this.invalidate(controller);
      }
      return controller;
    }

    reveal(element) {
      return this.controllers.get(element)?.reveal() ?? false;
    }

    deferScan(host, root) {
      let roots = this.deferredRoots.get(host);
      if (!roots) this.deferredRoots.set(host, (roots = new Set()));
      // Replacing a whole report can insert thousands of small subtrees.
      // Bound the deferred references and scan the final tree once instead.
      if (root === host || roots.size >= 32) {
        roots.clear();
        roots.add(host);
      } else if (!roots.has(host)) roots.add(root);
    }

    resumeScan(host) {
      const roots = this.deferredRoots.get(host);
      if (!roots) return;
      this.deferredRoots.delete(host);
      for (const root of roots) if (host.contains(root)) this.addRoot(root);
    }

    inactiveHost(element) {
      // An active nested pane may itself live in a hidden pane item.
      for (let host = element.closest(paneHost); host; host = host.parentElement?.closest(paneHost))
        if (host.hasAttribute(inactive) || inactiveDock(host) || host.style?.display === "none")
          return host;
      return null;
    }

    scan(root, additions) {
      if (!root?.isConnected || root.closest(excluded)) return;
      const host = this.inactiveHost(root);
      if (host) {
        // Restoring inline display or removing inert queues the whole host.
        // Only retained tabs need a deferred root list.
        if (host.hasAttribute(inactive)) this.deferScan(host, root);
        return;
      }
      const inspect = (element) => {
        if (element.localName === "lumine-text-editor") return;
        const current = this.controllers.get(element);
        if (current) {
          current.syncWheelBinding();
          // A same-document move can preserve size while changing containing
          // block, clipping and panel reveal policy.
          this.invalidate(current, true);
          return;
        }
        const style = this.window.getComputedStyle(element);
        if (/(auto|scroll)/.test(`${style.overflowX} ${style.overflowY}`)) {
          if (additions) additions.push([element, DOMScrollbarController.initialState(element)]);
          else this.attach(element);
        }
      };
      if (root.matches(candidates)) inspect(root);
      const { NodeFilter } = this.window;
      const walker = this.document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode: (element) => {
          if (element.matches(excluded)) return NodeFilter.FILTER_REJECT;
          if (element.hasAttribute(inactive)) {
            this.deferScan(element, element);
            return NodeFilter.FILTER_REJECT;
          }
          if (inactiveDock(element) || collapsedItem(element)) return NodeFilter.FILTER_REJECT;
          return element.matches(candidates) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
      });
      while (walker.nextNode()) inspect(walker.currentNode);
    }

    // Port resizes arrive after the document scheduler ran. Supersede any
    // queued snapshot and fit the thumb to the live track before paint.
    // Content-only observations still share the normal document batch.
    resizePort(controller) {
      if (this.destroyed || controller.destroyed) return;
      this.dirty.delete(controller);
      if (controller.suspendIfInactive()) return;
      controller.layoutVersion++;
      controller.paddingStyleDirty = true;
      controller.preservePaddingScrollPosition();
      controller.prepareRead();
      let snapshot = controller.read();
      controller.finishRead(snapshot);
      if (snapshot?.endPaddingChanged) {
        // Restoring managed padding can change the native scroll extent.
        // Measure the final box once, without starting another baseline probe.
        controller.restorePaddingScrollPosition();
        snapshot = controller.read();
      }
      controller.write(snapshot);
    }

    invalidate(controller, stylesChanged = false) {
      if (this.destroyed || controller.destroyed) return;
      controller.layoutVersion++;
      controller.paddingStyleDirty ||= stylesChanged;
      this.dirty.add(controller);
      this.schedule();
    }

    schedule() {
      if (this.pending || this.destroyed) return;
      this.pending = this.scheduleRead(() => {
        this.pending = null;
        if (this.destroyed) return;
        if (!this.document.defaultView) {
          this.dispose();
          return;
        }
        for (const [element, controller] of this.controllers)
          if (!element.isConnected || element.ownerDocument !== this.document) controller.destroy();
        // Focus may leave and return across multiple mutation deliveries
        // before paint. Existing controllers still need their layout check,
        // but only a lasting class change can reveal new scrollports. Keep
        // inserted children and other attribute changes as independent roots.
        for (const [element, before] of this.classRoots) {
          if (
            element.isConnected &&
            element.ownerDocument === this.document &&
            (element.getAttribute("class") || "") !== before
          )
            this.addRoot(element);
        }
        this.classRoots.clear();
        const roots = [...this.roots].filter((root) => {
          for (let ancestor = root.parentElement; ancestor; ancestor = ancestor.parentElement)
            if (this.roots.has(ancestor)) return false;
          return true;
        });
        this.roots.clear();
        // Adding scrollbar classes changes native gutter space. Collect
        // every new port's offsets before the first write, including ports
        // inserted as separate roots by the same panel update.
        const additions = [];
        for (const root of roots) this.scan(root, additions);
        for (const [element, initial] of additions) {
          // A preceding attachment can synchronously close or move a view.
          if (this.destroyed) return;
          if (
            !element.isConnected ||
            element.ownerDocument !== this.document ||
            this.controllers.has(element) ||
            element.closest(excluded)
          )
            continue;
          const host = this.inactiveHost(element);
          if (host) {
            if (host.hasAttribute(inactive)) this.deferScan(host, element);
          } else this.attach(element, {}, initial);
        }
        // A retained pane's contents are skipped by Chromium. Reading an
        // extent, or even a computed style, would force them back into layout.
        // The visibility attribute above requests a fresh scan on return,
        // even if the retained pane has exactly the same dimensions.
        const dirty = [...this.dirty].filter((controller) => !controller.suspendIfInactive());
        for (const controller of dirty) controller.preservePaddingScrollPosition();
        for (const controller of dirty) controller.prepareRead();
        const measured = dirty.map((controller) => [controller, controller.read()]);
        // Measure every authored baseline before reinstating any managed
        // padding, then restore all offsets before the queued write phase.
        for (const [controller, snapshot] of measured) controller.finishRead(snapshot);
        for (const [controller, snapshot] of measured)
          if (snapshot?.endPaddingChanged) controller.restorePaddingScrollPosition();
        this.dirty.clear();
        this.writeRequest = this.scheduleWrite(() => {
          this.writeRequest = null;
          if (this.destroyed) return;
          for (const [controller, snapshot] of measured) controller.write(snapshot);
        });
      });
    }

    updateRouting(controller, snapshot) {
      const previous = controller.routing;
      const hover = snapshot.visible && !snapshot.persistent;
      if (previous?.owner === snapshot.owner && previous.hover === hover) return;
      this.removeVisibilityRouting(controller);
      const add = (index, target) => {
        let group = index.get(target);
        if (!group) index.set(target, (group = new Set()));
        group.add(controller);
      };
      if (hover) {
        add(this.visibilityTargets, snapshot.owner);
        add(this.visibilityTargets, controller.layer);
      }
      controller.routing = { owner: snapshot.owner, hover };
    }

    suspendScrollRouting(controller) {
      if (controller.vertical.drag || controller.horizontal.drag) return;
      this.removeScrollRouting(controller);
      // A portal's layer may be outside the subtree that clips its port.
      controller.layer.style.display = "none";
    }

    updateScrollRouting(controller, ancestors, hasRail, nested) {
      const watch = hasRail && nested;
      if (this.intersections && watch !== Boolean(controller.watchingIntersection)) {
        controller.watchingIntersection = watch;
        if (watch) this.intersections.observe(controller.element);
        else {
          this.intersections.unobserve(controller.element);
          controller.offscreen = false;
        }
      }
      if (
        !hasRail ||
        (controller.offscreen && !controller.vertical.drag && !controller.horizontal.drag)
      )
        return this.removeScrollRouting(controller);
      const previous = controller.scrollAncestors;
      if (
        previous?.length === ancestors.length &&
        previous.every((node, index) => node === ancestors[index])
      )
        return;
      this.removeScrollRouting(controller);
      for (const ancestor of [...ancestors, this.document]) {
        let group = this.scrollDependents.get(ancestor);
        if (!group) this.scrollDependents.set(ancestor, (group = new Set()));
        group.add(controller);
      }
      controller.scrollAncestors = ancestors;
    }

    removeScrollRouting(controller) {
      if (!controller.scrollAncestors) return;
      for (const ancestor of [...controller.scrollAncestors, this.document]) {
        const group = this.scrollDependents.get(ancestor);
        if (!group) continue;
        group.delete(controller);
        if (!group.size) this.scrollDependents.delete(ancestor);
      }
      controller.scrollAncestors = null;
    }

    removeVisibilityRouting(controller) {
      const routing = controller.routing;
      if (!routing) return;
      const remove = (index, target) => {
        const group = index.get(target);
        if (!group) return;
        group.delete(controller);
        if (!group.size) index.delete(target);
      };
      if (routing.hover) {
        remove(this.visibilityTargets, routing.owner);
        remove(this.visibilityTargets, controller.layer);
      }
      controller.routing = null;
    }

    removeRouting(controller) {
      if (controller.watchingIntersection) this.intersections.unobserve(controller.element);
      this.removeVisibilityRouting(controller);
      this.removeScrollRouting(controller);
    }

    pointerControllers(target, relatedTarget, affected) {
      const related = relatedTarget?.nodeType ? relatedTarget : null;
      for (
        let node = target?.nodeType === 1 ? target : target?.parentElement;
        node;
        node = node.parentElement
      ) {
        const group = this.visibilityTargets.get(node);
        if (!group || (related && node.contains(related))) continue;
        affected ??= new Set();
        for (const controller of group) affected.add(controller);
      }
      return affected;
    }

    syncVisibility(event) {
      let affected = this.pointerControllers(event.target, event.relatedTarget);
      affected = this.pointerControllers(event.relatedTarget, event.target, affected);
      if (affected) for (const controller of affected) controller.syncVisibility();
    }
    refresh() {
      for (const controller of this.controllers.values()) {
        controller.paddingStyleDirty = true;
        this.dirty.add(controller);
      }
      this.schedule();
    }
    dispose() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.pending?.dispose?.();
      this.writeRequest?.dispose?.();
      this.mutations.disconnect();
      this.intersections?.disconnect();
      if (this.hoverPort) this.releaseScrollHover();
      this.pointerTarget = null;
      this.window.removeEventListener("resize", this.resize);
      for (const [name, callback] of Object.entries(this.listeners))
        this.document.removeEventListener(name, callback, true);
      for (const controller of [...this.controllers.values()]) controller.destroy();
      this.visibilityTargets.clear();
      this.scrollDependents.clear();
      this.roots.clear();
      this.classRoots.clear();
      this.dirty.clear();
    }
  }

  return DOMScrollbarManager;
};
