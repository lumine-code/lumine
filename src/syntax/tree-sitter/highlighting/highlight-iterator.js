const Point = require("../../../text/point");
const Range = require("../../../text/range");
const { comparePoints } = require("../node-helpers");

function last(array) {
  return array[array.length - 1];
}

function removeLastOccurrenceOf(array, item) {
  const index = array.lastIndexOf(item);
  if (index === -1) return [];
  return array.splice(index, 1);
}

class NullLanguageModeHighlightIterator {
  seek() {
    return [];
  }
  compare() {
    return 1;
  }
  moveToSuccessor() {}
  getPosition() {
    return Point.INFINITY;
  }
  getOpenScopeIds() {
    return [];
  }
  getCloseScopeIds() {
    return [];
  }
}

class NullLayerHighlightIterator {
  constructor(languageLayer) {
    this.languageLayer = languageLayer;
    this.name = languageLayer.grammar.scopeName;
    this.depth = languageLayer.depth;
    this.coverShallowerScopes = false;
  }

  seek() {
    return [false, new OpenScopeMap()];
  }
  compare() {
    return 1;
  }
  moveToSuccessor() {}
  getPosition() {
    return Point.INFINITY;
  }
  getOpenScopeIds() {
    return [];
  }
  getCloseScopeIds() {
    return [];
  }
}

// Highlight boundaries arrive from ScopeResolver in document order and are
// consumed sequentially. A persistent red-black tree used to clone O(log n)
// nodes for every insertion even though this path never mutates or performs a
// random lookup after construction.
class SortedBoundaryList {
  constructor() {
    this.entries = [];
  }

  add(key, value) {
    this.entries.push({ key, value });
  }

  get begin() {
    return new SortedBoundaryIterator(this.entries);
  }
}

class SortedBoundaryIterator {
  constructor(entries) {
    this.entries = entries;
    this.index = 0;
  }

  get key() {
    return this.entries[this.index]?.key;
  }

  get value() {
    return this.entries[this.index]?.value;
  }

  get hasNext() {
    return this.index + 1 < this.entries.length;
  }

  next() {
    this.index++;
  }

  prev() {
    this.index--;
  }
}

// An iterator for marking boundaries in the buffer to apply syntax
// highlighting.
//
// Manages a collection of `LayerHighlightIterators`, which are the classes
// doing the real work of marking boundaries. `HighlightIterator` is in charge
// of understanding, at any given point, which of the iterators needs to be
// advanced next.
class HighlightIterator {
  constructor(languageMode, options = {}) {
    this.languageMode = languageMode;
    this.options = options;
    this.limitedReason = null;
    this.iterators = null;
  }

  seek(start, endRow) {
    if (!(start instanceof Point)) {
      start = Point.fromObject(start, true);
    }
    let { buffer, rootLanguageLayer } = this.languageMode;
    if (!rootLanguageLayer) {
      return [];
    }

    if (endRow == null) {
      // If `endRow` isn’t specified, assume the caller wants to go to the
      // end of the buffer. This is why `endRow` defaults to `Infinity`. It
      // will get clipped to the end of the buffer or the end of the language
      // layer as appropriate.
      //
      // This can theoretically get very costly — but it'd be the consumer's
      // fault for using a private API and not doing its own chunking.
      endRow = buffer.getEndPosition().row;
    }

    let end = {
      row: endRow,
      column: buffer.lineLengthForRow(endRow),
    };
    if (this.options.endPosition)
      end = Point.min(Point.fromObject(end), buffer.clipPosition(this.options.endPosition));

    this.end = end;
    this.iterators = [];
    this.coveringIterators = [];

    let injectionMarkers = this.languageMode.injectionsMarkerLayer.findMarkers({
      intersectsRange: new Range(start, this.options.endPosition ? end : new Point(endRow + 1, 0)),
    });

    injectionMarkers.sort((a, b) => {
      // Shallower injections get visited first.
      return a.languageLayer.depth - b.languageLayer.depth;
    });

    const queryOptions = { ...this.options };
    if (queryOptions.presentation)
      queryOptions.deadline =
        (this.languageMode.queryBudget?.now?.() ?? performance.now()) +
        (queryOptions.timeBudgetMs ?? 50);
    this.limitedReason = null;
    const iterator = rootLanguageLayer.buildHighlightIterator(queryOptions);

    // We need to know which open scopes were contributed by which language
    // layer so that we know which ones to “cover” if we see an injection with
    // the `coverShallowerScopes` option.
    //
    // What's worse is that we need to know _where_ each of those open scopes
    // would've been added, because that open scope shouldn't truly be added
    // _if_ it would've been suppressed by a deeper layer.
    let openScopesByLayer = new Map();

    // The contract of `LayerHighlightIterator#seek` is different from the
    // contract of `HighlightIterator#seek`. Instead of an array of open
    // scopes, we have it return a two-item array.
    //
    // The first item is a boolean that indicates whether the iterator needs to
    // mark anything _within_ the range that will be highlighted. If not, it
    // doesn't need to go into the list of iterators.
    //
    // The second item is an `OpenScopeMap` (rather than just an array of
    // already open scopes) that retains information about where each open
    // scope was opened, because we'll need that information in a moment.
    //
    let [result, openScopes] = iterator.seek(start, endRow);
    this.limitedReason ??= iterator.limitedReason;

    // An edited copy with a verified syntax shape is already final. Its
    // native change flags are for the next incremental parse, not a repaint.
    if (
      rootLanguageLayer?.tree?.rootNode.hasChanges &&
      !this.languageMode.parseDetails?.get(rootLanguageLayer.tree)?.verifiedEdit
    ) {
      // The tree is dirty. We should keep going — if we stop now, then the
      // user will see a flash of unhighlighted text over this whole range. But
      // we should also schedule a re-highlight at the end of the transaction,
      // once the tree will be clean again.
      let range = new Range(start, iterator._getEndPosition(endRow));
      this.languageMode.scheduleDirtyHighlightUpdate(range);
    }

    // An iterator can contribute to the list of already open scopes even if it
    // has no boundaries to mark within the range of this highlighting job.
    openScopesByLayer.set(iterator, openScopes);

    if (result) {
      this.iterators.push(iterator);
    }

    // The logic that we use for `coverShallowerScopes` needs to be respected
    // here. As we build these iterators, if we find that any of them cover
    // their parent iterator at this position, we need to revisit the list of
    // open scopes, removing any that aren't their layer's base language scope.
    for (const marker of injectionMarkers) {
      const iterator = marker.languageLayer.buildHighlightIterator(queryOptions);
      let [result, openScopes] = iterator.seek(start, endRow);
      this.limitedReason ??= iterator.limitedReason;
      // A covering injection may span the whole query window and contribute
      // no boundary events. Its included ranges must still suppress parent
      // events inside that window.
      if (iterator.coverShallowerScopes) this.coveringIterators.push(iterator);

      // Just as with the root layer, any injection layer may need to add to
      // the list of open scopes whether or not they need to mark anything
      // within this range.
      if (result) {
        this.iterators.push(iterator);
      }

      if (iterator.coverShallowerScopes) {
        // The procedure we follow for covering scopes in the _middle_ of a
        // highlighting task needs to be emulated when deciding which scopes
        // are already open at the _start_ of the task. This layer wants to
        // cover shallower scopes, so we need to re-assess our list of already
        // open scopes to see if any of them _would've_ been covered at the
        // point when they were opened.
        for (let [earlierIterator, earlierOpenScopes] of openScopesByLayer) {
          // It's possible, though uncommon, for injections to overlap, because
          // there's no mechanism that prevents it. Since we sorted the layers
          // by depth earlier, this iterator won't have a lower depth than the
          // previous one. But it may have _the same_ depth, so we need to
          // account for that.
          if (earlierIterator.depth >= iterator.depth) {
            continue;
          }

          // For each of the open scopes that an earlier iterator gave us, we
          // need to look at the point at which that scope would've been added.
          // If that point falls within the purview of our newer iterator, then
          // we should suppress that scope unless it's the layer's base
          // language scope.
          let languageScopeId = earlierIterator.languageLayer.languageScopeId;
          for (let [point, scopes] of earlierOpenScopes) {
            const coverage = iterator.coversIteratorAtPosition(earlierIterator, point);
            // These scopes opened at this point. An injection ending here can
            // cover closing boundaries, but must preserve these openings.
            if (coverage !== true && coverage !== "open") {
              continue;
            }
            earlierOpenScopes.set(
              point,
              scopes.filter((id) => id === languageScopeId),
            );
          }
        }
      }
      openScopesByLayer.set(iterator, openScopes);
    }

    // Sort the iterators so that the last one in the array is the earliest
    // in the document, and represents the current position.
    this.iterators.sort((a, b) => b.compare(a));

    this.detectCoveredScope();

    // Our nightmare is almost over, but one chore remains. The ordering of
    // already open scopes should be consistent; scopes added earlier in the
    // buffer should appear in the list before scopes added later. This ensures
    // that, e.g., `scopeDescriptorForPosition` returns scopes in the proper
    // hierarchy.
    let sortedOpenScopes = [];

    // First we'll gather all the point/scope-list pairs into a flat list…
    let unsortedScopeBundles = [];
    for (let [iterator, layerOpenScopeMap] of openScopesByLayer) {
      for (let [point, scopes] of layerOpenScopeMap) {
        unsortedScopeBundles.push({ point, scopes, iterator });
      }
    }

    // …then sort them by buffer position, with shallower layers first in case
    // of ties.
    unsortedScopeBundles.sort(
      (a, b) => a.point.compare(b.point) || a.iterator.depth - b.iterator.depth,
    );

    // Now we can flatten all the scopes themselves, preserving order.
    for (let { scopes } of unsortedScopeBundles) {
      sortedOpenScopes.push(...scopes);
    }

    return sortedOpenScopes;
  }

  moveToSuccessor() {
    // `this.iterators` is _always_ sorted from farthest position to nearest
    // position, so the last item in the collection is always the next one to
    // act.
    let leader = last(this.iterators);
    if (!leader) {
      return;
    }

    if (leader.moveToSuccessor()) {
      // It was able to move to a successor, so now we have to "file" it into
      // the right place in `this.iterators` so that the sorting is correct.
      const leaderIndex = this.iterators.length - 1;
      let i = leaderIndex;
      while (i > 0 && this.iterators[i - 1].compare(leader) < 0) {
        i--;
      }
      if (i < leaderIndex) {
        this.iterators.splice(i, 0, this.iterators.pop());
      }
    } else {
      // It was not able to move to a successor, so it must be done. Remove it
      // from the collection.
      this.iterators.pop();
    }

    this.detectCoveredScope();
  }

  getPosition() {
    let iterator = last(this.iterators || []);
    if (iterator) {
      // this.logPosition();
      return iterator.getPosition();
    } else {
      return Point.INFINITY;
    }
  }

  getCloseScopeIds() {
    let iterator = last(this.iterators);
    // if (this.currentIteratorIsCovered === true || this.currentIteratorIsCovered === 'close') {
    //   console.log(
    //     iterator.name,
    //     iterator.depth,
    //     'would close',
    //     iterator._inspectScopes(
    //       iterator.getCloseScopeIds()
    //     ),
    //     'at',
    //     iterator.getPosition().toString(),
    //     'but scope is covered!'
    //   );
    // } else {
    //   console.log(
    //     iterator.name,
    //     iterator.depth,
    //     'CLOSING',
    //     iterator.getPosition().toString(),
    //     iterator._inspectScopes(
    //       iterator.getCloseScopeIds()
    //     )
    //   );
    // }
    if (iterator) {
      // If this iterator is covered completely, or if it's covered in a
      // position that prevents us from closing scopes…
      if (this.currentIteratorIsCovered === true || this.currentIteratorIsCovered === "close") {
        // …then the only closing scope we're allowed to apply is one that ends
        // the base scope of an injection range.
        return iterator.getCloseScopeIds().filter((id) => {
          return iterator.languageLayer.languageScopeId === id;
        });
      } else {
        return iterator.getCloseScopeIds();
      }
    }
    return [];
  }

  getOpenScopeIds() {
    let iterator = last(this.iterators);
    // let ids = iterator.getOpenScopeIds();
    // if (this.currentIteratorIsCovered === true || this.currentIteratorIsCovered === 'open') {
    //   console.log(
    //     iterator.name,
    //     iterator.depth,
    //     'would open',
    //     iterator._inspectScopes(
    //       iterator.getOpenScopeIds()
    //     ),
    //     'at',
    //     iterator.getPosition().toString(),
    //     'but scope is covered!'
    //   );
    // } else {
    //   console.log(
    //     iterator.name,
    //     iterator.depth,
    //     'OPENING',
    //     iterator.getPosition().toString(),
    //     iterator._inspectScopes(
    //       iterator.getOpenScopeIds()
    //     )
    //   );
    // }
    if (iterator) {
      // If this iterator is covered completely, or if it's covered in a
      // position that prevents us from opening scopes…
      if (this.currentIteratorIsCovered === true || this.currentIteratorIsCovered === "open") {
        // …then the only opening scope we're allowed to apply is one that ends
        // the base scope of an injection range.
        return iterator.getOpenScopeIds().filter((id) => {
          return iterator.languageLayer.languageScopeId === id;
        });
      } else {
        return iterator.getOpenScopeIds();
      }
    }
    return [];
  }

  // Detect whether the iterator that's about to act has its scopes covered by
  // a different iterator asserting a `coverShallowerScopes` option.
  detectCoveredScope() {
    const leader = last(this.iterators);
    if (leader) {
      const position = leader.getPosition();
      for (const iterator of this.coveringIterators) {
        if (leader.depth >= iterator.depth) continue;
        const iteratorCovers = iterator.coversIteratorAtPosition(leader, position);
        if (iteratorCovers !== false) {
          this.currentIteratorIsCovered = iteratorCovers;
          return;
        }
      }
    }

    this.currentIteratorIsCovered = false;
  }

  logPosition() {
    let iterator = last(this.iterators);
    iterator?.logPosition();
  }
}

const EMPTY_SCOPES = Object.freeze([]);

// Iterates through everything that a `LanguageLayer` is responsible for,
// marking boundaries for scope insertion.
class LayerHighlightIterator {
  constructor(languageLayer) {
    this.languageLayer = languageLayer;
    this.name = languageLayer.grammar.scopeName;
    this.depth = languageLayer.depth;

    let { injectionPoint } = this.languageLayer;

    this.coverShallowerScopes = injectionPoint?.coverShallowerScopes ?? false;
  }

  // If this isn't the root language layer, we need to make sure this iterator
  // doesn't try to go past its marker boundary.
  _getEndPosition(endRow) {
    let { marker } = this.languageLayer;
    let { buffer } = this.languageLayer.languageMode;
    let naiveEndPoint = new Point(endRow, buffer.lineLengthForRow(endRow));

    if (marker) {
      return Point.min(marker.getRange().end, naiveEndPoint);
    } else {
      return buffer.clipPosition(naiveEndPoint);
    }
  }

  // TODO: This still doesn't make much sense, so I suppose it's good that
  // we've now made it an opt-in feature.
  //
  // The main problem with this logic is that it runs the risk of covering only
  // one half of a pair of boundaries. If a scope range from the root layer is
  // coterminous with a scope range from an injection layer, that's easy to
  // detect and handle; but what if the root layer's range starts at the same
  // point but ends later? We'd prevent the root layer from opening the scope
  // but not closing it.
  //
  // I still don't fully understand the use cases for `detectCoveredScope`,
  // though I assume there are at least a few. I am quite sure, however, that
  // if we want an injection layer to veto a shallower layer's scope, it ought
  // to happen in a way that either prevents _both_ boundaries or allows _both_
  // boundaries. I'm not sure how to pull that off at this point, though.
  //
  // https://github.com/atom/atom/pull/19556 has good discussion about the
  // impetus for this feature.
  coversIteratorAtPosition(iterator, position) {
    // When does a layer prevent another layer from applying scopes?

    // When the option is asserted…
    if (!this.coverShallowerScopes) {
      return false;
    }

    // …and this iterator is deeper than the other…
    if (iterator.depth >= this.depth) {
      return false;
    }

    // …and one of this iterator's content ranges actually includes this
    // position. (With caveats!)
    // A given layer's content ranges aren't allowed to overlap each other, so
    // a binary search can identify the only possible match.
    let overlappingRange = this.languageLayer.currentRangeContainingPoint(position);
    if (!overlappingRange) return false;

    // If the current position is right in the middle of an injection's
    // range, then it should cover all attempts to apply scopes. But what if
    // we're on one of its edges? Since closing scopes act before opening
    // scopes,
    //
    // * if this iterator _starts_ a range at position X, it doesn't get to
    //   prevent another iterator from _ending_ a scope at position X;
    // * if this iterator _ends_ a range at position X, it doesn't get to
    //   prevent another iterator from _starting_ a scope at position X.
    //
    // So at a given position, `currentIteratorIsCovered` can be `true` (all
    // scopes suppressed), `false` (none suppressed), `"close"` (only closing
    // scopes suppressed), or `"open"` (only opening scopes suppressed).
    if (overlappingRange.end.compare(position) === 0) {
      // We're at the right edge of the injection range. We want to prevent
      // iterators from closing scopes, but not from opening them.
      return "close";
    } else if (overlappingRange.start.compare(position) === 0) {
      // We're at the left edge of the injection range. We want to prevent
      // iterators from opening scopes, but not from closing them.
      return "open";
    } else {
      return true;
    }
  }

  seek(start, endRow) {
    let end = this._getEndPosition(endRow);
    if (this.queryOptions?.endPosition)
      end = Point.min(end, Point.fromObject(this.queryOptions.endPosition));
    let [boundaries, openScopes, limitedReason] = this.languageLayer.getSyntaxBoundaries(
      start,
      end,
      this.queryOptions,
    );
    this.limitedReason = limitedReason;

    this.iterator = boundaries?.begin;
    if (!this.iterator?.key) {
      return [false, openScopes];
    }

    this.start = Point.fromObject(start, true);
    this.end = end;
    return [true, openScopes];
  }

  isAtInjectionBoundary() {
    let position = Point.fromObject(this.iterator.key.position);
    return position.isEqual(this.start) || position.isEqual(this.end);
  }

  _inspectScopes(ids) {
    if (Array.isArray(ids)) {
      return ids.map((id) => this._inspectScopes(id)).join(", ");
    }
    return this.languageLayer.languageMode.scopeNameForScopeId(ids);
  }

  getOpenScopeIds() {
    let { key, value } = this.iterator;
    return key.boundary === "end" ? EMPTY_SCOPES : value.scopeIds;
  }

  getCloseScopeIds() {
    let { key, value } = this.iterator;
    return key.boundary === "start" ? EMPTY_SCOPES : value.scopeIds;
  }

  opensScopes() {
    return this.iterator?.key?.boundary === "start";
  }

  closesScopes() {
    return this.iterator?.key?.boundary === "end";
  }

  getPosition() {
    return this.iterator?.key?.position ?? Point.INFINITY;
  }

  logPosition() {
    let pos = this.getPosition();
    let { key, value } = this.iterator;

    let { languageMode } = this.languageLayer;
    let verb = key.boundary === "end" ? "close" : "open";

    console.log(
      `[highlight] (${pos.row}, ${pos.column})`,
      verb,
      value.scopeIds.map((id) => languageMode.scopeNameForScopeId(id)),
      "next?",
      this.iterator.hasNext,
    );
  }

  compare(other) {
    // First, favor the one whose current position is earlier.
    const result = comparePoints(this.iterator.key.position, other.iterator.key.position);
    if (result !== 0) {
      return result;
    }

    // Failing that, favor iterators that need to close scopes over those that
    // don't.
    let ourBoundary = this.iterator.key.boundary;
    let theirBoundary = other.iterator.key.boundary;
    let bothClosing = ourBoundary === "end" && theirBoundary === "end";

    if (ourBoundary === "end" && !bothClosing) {
      return -1;
    } else if (theirBoundary === "end" && !bothClosing) {
      return 1;
    }

    if (bothClosing) {
      // When both iterators are closing scopes, the deeper layer should act
      // first.
      return other.languageLayer.depth - this.languageLayer.depth;
    } else {
      // When both iterators are opening scopes, the shallower layer should act
      // first.
      return this.languageLayer.depth - other.languageLayer.depth;
    }
  }

  moveToSuccessor() {
    if (!this.iterator.hasNext || this.done) {
      return false;
    }
    this.iterator.next();
    this.done = this.isDone();
    return true;
  }

  peekAtSuccessor() {
    if (!this.iterator.hasNext) {
      return null;
    }
    this.iterator.next();
    let key = this.iterator.key;
    this.iterator.prev();
    return key;
  }

  isDone() {
    if (!this.iterator.hasNext) {
      return true;
    }
    if (!this.end) {
      return false;
    }

    let next = this.peekAtSuccessor();
    return comparePoints(next.position, this.end) > 0;
  }
}

class PendingHighlightIterator extends NullLanguageModeHighlightIterator {
  constructor(languageMode, presentation = false, owner = null) {
    super();
    this.languageMode = languageMode;
    this.presentation = presentation;
    this.owner = owner;
  }

  seek(position, endRow) {
    const mode = this.languageMode;
    position = Point.fromObject(position);
    // Screen lines built without a current snapshot must be rebuilt when it
    // arrives, including unchanged lines queried beside the edited rows.
    const range = mode.buffer.clipRange(
      new Range([position.row, 0], [endRow == null ? Infinity : endRow + 1, 0]),
    );
    if (mode.publicationPending) mode.publicationRanges.add(range);
    if (this.presentation && !this.owner) mode.presentation.request(position.row, range.end.row);
    const cached = mode.highlightCache.read(position, range.end, [
      mode.idForScope(mode.grammar.scopeName),
    ]);
    this.iterator = cached.iterator;
    return cached.scopes;
  }
  getPosition() {
    return this.iterator?.getPosition() ?? Point.INFINITY;
  }
  getOpenScopeIds() {
    return this.iterator?.getOpenScopeIds() ?? [];
  }
  getCloseScopeIds() {
    return this.iterator?.getCloseScopeIds() ?? [];
  }
  moveToSuccessor() {
    return this.iterator?.moveToSuccessor();
  }
}

/**
 * A subclass of `Map` that associates a set of scope names with the
 * editor locations at which they are opened.
 *
 * In some complicated scenarios, we need to know where a scope was opened when
 * deciding how to handle it.
 *
 * @private
 */
class OpenScopeMap extends Map {
  removeLastOccurrenceOf(scopeId) {
    let candidateKey;
    // Of the keys whose values include this scope, find the one that occurs
    // latest in the document.
    for (let key of this.keys()) {
      let value = this.get(key);
      if (!value.includes(scopeId)) continue;
      if (!candidateKey || comparePoints(key, candidateKey) === 1) {
        candidateKey = key;
      }
    }
    if (!candidateKey) return false;
    removeLastOccurrenceOf(this.get(candidateKey), scopeId);
    return true;
  }
}

module.exports = {
  HighlightIterator,
  LayerHighlightIterator,
  NullLanguageModeHighlightIterator,
  NullLayerHighlightIterator,
  OpenScopeMap,
  PendingHighlightIterator,
  SortedBoundaryList,
  removeLastOccurrenceOf,
};
