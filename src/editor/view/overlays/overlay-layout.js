// Places one overlay, and returns the box it took — or null when it takes
// none, which is what an overlay that opted out of overflow avoidance or has
// no size does. `claimedBoxes` holds what the overlays resolved before this
// one have already taken; since those were resolved without reference to this
// one, the pass settles in a single sweep and cannot oscillate between frames.
function placeOverlay(
  view,
  decoration,
  contentClientRect,
  windowInnerHeight,
  windowInnerWidth,
  claimedBoxes,
) {
  const { element, screenPosition, avoidOverflow } = decoration;
  const { row, column } = screenPosition;
  const belowWrapperTop =
    contentClientRect.top +
    view.pixelPositionAfterBlocksForRow(row) -
    view.renderOriginTop +
    view.getLineHeight();
  let wrapperTop = belowWrapperTop;
  let wrapperLeft =
    contentClientRect.left +
    view.pixelLeftForRowAndColumn(row, column) -
    (view.renderOriginLeft || 0);
  const clientRect = element.getBoundingClientRect();

  const anchorLeft = wrapperLeft;
  let flipped = false;
  let displaced = false;
  let marginLeft = 0;
  let claim = null;

  if (avoidOverflow !== false) {
    const computedStyle = view.window.getComputedStyle(element);
    marginLeft = parseInt(computedStyle.marginLeft) || 0;
    const marginTop = parseInt(computedStyle.marginTop) || 0;
    const marginBottom = parseInt(computedStyle.marginBottom) || 0;
    const height = clientRect.height;
    // The wrapper is the item's margin box: `lumine-overlay` is both fixed and
    // layout-contained, so the item's margins cannot collapse through it.
    const wrapperHeight = marginTop + height + marginBottom;

    // Horizontal first. It is the same on either side of the line, so the
    // side decision below is made against a box already at its final left.
    const elementLeft = wrapperLeft + marginLeft;
    const elementRight = elementLeft + clientRect.width;
    if (elementLeft < 0) {
      wrapperLeft -= elementLeft;
    } else if (elementRight > windowInnerWidth) {
      wrapperLeft -= elementRight - windowInnerWidth;
    }

    // Below hangs from the line's bottom edge; above is the same box lifted
    // clear of the line. Each side is only checked against the edge it can
    // actually run out of — an overlay too tall to fit below has always been
    // allowed to overhang the top, and the converse.
    const topForSide = {
      below: belowWrapperTop,
      above: belowWrapperTop - view.getLineHeight() - wrapperHeight,
    };
    const fits = (side, top) =>
      side === "below" ? top + marginTop + height <= windowInnerHeight : top + marginTop >= 0;

    // Vertically the wrapper's margin box, because those margins are the
    // deliberate standoff from the line; horizontally the item's own box,
    // because an item may carry a negative left margin to aim itself at a
    // word, which would make the wrapper narrower than what is drawn. Rounded
    // outward, since the position itself lands on a whole pixel: a claim a
    // shade too large costs an eager sidestep, one a shade too small shows.
    const boxAt = (top) => ({
      top: Math.floor(top),
      bottom: Math.ceil(top + wrapperHeight),
      left: Math.floor(wrapperLeft + marginLeft),
      right: Math.ceil(wrapperLeft + marginLeft + clientRect.width),
    });
    const blockerFor = (box) =>
      claimedBoxes.find(
        (other) =>
          box.top < other.bottom &&
          other.top < box.bottom &&
          box.left < other.right &&
          other.left < box.right,
      );
    // Pushed clear of everything already placed, in the direction of its own
    // side: an overlay that cannot have the space beside the line takes the
    // space beyond whatever holds it. `top` only ever moves one way, so each
    // obstacle is met at most once and the loop is bounded by their number.
    const displaceFrom = (side, top) => {
      for (let i = 0; i < claimedBoxes.length; i++) {
        const blocker = blockerFor(boxAt(top));
        if (!blocker) break;
        top = side === "below" ? blocker.bottom : blocker.top - wrapperHeight;
      }
      return top;
    };

    const requested = decoration.lockedSide ?? (decoration.side === "above" ? "above" : "below");
    const sides = decoration.lockedSide
      ? [decoration.lockedSide]
      : requested === "above"
        ? ["above", "below"]
        : ["below", "above"];
    let chosen = null;
    // 1. A side that fits the window with nothing already on it.
    for (const side of sides) {
      if (fits(side, topForSide[side]) && !blockerFor(boxAt(topForSide[side]))) {
        chosen = { side, top: topForSide[side], displaced: false };
        break;
      }
    }
    // 2. Failing that, pushed clear of what is on it, rather than sat on it.
    if (!chosen) {
      for (const side of sides) {
        const top = displaceFrom(side, topForSide[side]);
        if (fits(side, top)) {
          chosen = { side, top, displaced: true };
          break;
        }
      }
    }
    // 3. Failing that, overlapping but on screen. Half an overlay can still
    //    be read; one past the window edge cannot.
    if (!chosen) {
      for (const side of sides) {
        if (fits(side, topForSide[side])) {
          chosen = { side, top: topForSide[side], displaced: false };
          break;
        }
      }
    }
    // 4. Nothing fits at all; stay where the decoration asked to be.
    if (!chosen) chosen = { side: requested, top: topForSide[requested], displaced: false };

    wrapperTop = chosen.top;
    flipped = chosen.side === "above";
    displaced = chosen.displaced;
    // An overlay with no size blocks nothing, whatever its margins claim.
    if (clientRect.width > 0 && height > 0) {
      claim = boxAt(wrapperTop);
      // Empty content often receives its real dimensions only after mounting.
      // Keep choosing normally until that first visible box can be measured.
      if (decoration.lockSide) decoration.lockedSide = chosen.side;
    }
  }

  decoration.pixelTop = Math.round(wrapperTop);
  decoration.pixelLeft = Math.round(wrapperLeft);
  // Which side of the line the overlay ended up on, and where the position
  // it annotates now falls inside its own box — a margin of its own moved
  // it, the window edges may have moved it again, and an overlay drawing a
  // pointer at that position has no other way to know where it went. The
  // margin is reported too: the anchor offset is in the item's coordinates,
  // and a pointer drawn on the wrapper instead — because the item clips its
  // overflow — needs the distance between the two boxes, which the margin is.
  // `displaced` says the overlay was pushed off its line to clear another,
  // and so is no longer touching the position it annotates: a pointer drawn
  // at that position would aim at the overlay in between, not at the word.
  decoration.flipped = flipped;
  decoration.displaced = displaced;
  decoration.anchorOffset = Math.round(anchorLeft - (wrapperLeft + marginLeft));
  decoration.marginLeft = Math.round(marginLeft);
  return claim;
}

function updateOverlaysToRender(view) {
  const overlayCount = view.decorationsToRender.overlays.length;
  if (overlayCount === 0) return null;

  // These are constant across every overlay this frame; read them once rather
  // than re-measuring the content rect (a layout read) per overlay.
  // A scroll event can arrive before Blink samples the new ScrollTimeline
  // transform. Measuring the moving content here would leave a fixed overlay
  // one wheel step behind, even after scrollend. The viewport stays still.
  // Use the rounded offsets from the same render pass as the mounted lines.
  let contentClientRect;
  if (view.nativeScroll) {
    const viewport = view.refs.contentViewport.getBoundingClientRect();
    contentClientRect = {
      top: viewport.top + view.renderOriginTop - view.renderedScrollTop,
      left: viewport.left + view.renderOriginLeft - view.renderedScrollLeft,
    };
  } else {
    contentClientRect = view.refs.content.getBoundingClientRect();
  }
  const windowInnerHeight = view.getWindowInnerHeight();
  const windowInnerWidth = view.getWindowInnerWidth();

  // Backwards, because the array is sorted by ascending priority for the DOM:
  // the overlay that should choose its side first is the one at the end.
  const claimedBoxes = [];
  for (let i = overlayCount - 1; i >= 0; i--) {
    const decoration = view.decorationsToRender.overlays[i];
    const claim = placeOverlay(
      view,
      decoration,
      contentClientRect,
      windowInnerHeight,
      windowInnerWidth,
      claimedBoxes,
    );
    if (claim) claimedBoxes.push(claim);
  }
}

module.exports = { updateOverlaysToRender };
