const { ZERO_WIDTH_NBSP_CHARACTER } = require("../component-helpers");

function decorationProperty(style) {
  let name;
  for (const key in style) {
    if (name || !/^--[a-zA-Z0-9_-]+$/.test(key) || typeof style[key] !== "string") return null;
    name = key;
  }
  return name;
}

function matchesProperty(node, part) {
  return (
    node.style.length === 1 &&
    node.style.item(0) === part.property &&
    node.style.getPropertyValue(part.property) === part.value &&
    !node.style.getPropertyPriority(part.property)
  );
}

function buildPlan({ displayLayer, screenLine, textDecorations }) {
  const { lineText, tags } = screenLine;
  const plan = [{ kind: "open", className: null }];
  let column = 0,
    depth = 0,
    index = 0,
    active = null;
  let next = textDecorations?.[index];
  if (next?.column === 0) {
    active = next;
    next = textDecorations[++index];
  }
  const text = (value) => {
    if (!value) return;
    const last = plan.at(-1);
    if (last.kind === "text") last.value += value;
    else plan.push({ kind: "text", value });
  };
  const decorated = (value) => {
    const wrapped = active?.className;
    if (wrapped) {
      const part = { kind: "open", className: String(wrapped), decoration: true };
      if (active.style) {
        part.property = decorationProperty(active.style);
        part.value = active.style[part.property];
      }
      plan.push(part);
    }
    text(value);
    if (wrapped) plan.push({ kind: "close" });
  };
  for (const tag of tags) {
    if (!tag) continue;
    if (displayLayer.isCloseTag(tag)) {
      plan.push({ kind: "close" });
      depth--;
    } else if (displayLayer.isOpenTag(tag)) {
      if (++depth > 256) return null;
      plan.push({ kind: "open", className: displayLayer.classNameForTag(tag) || "" });
    } else {
      if (depth >= 256 && (active || next)) return null;
      const end = column + tag;
      while (next && next.column <= end) {
        decorated(lineText.substring(column, next.column));
        column = next.column;
        active = next;
        next = textDecorations[++index];
      }
      if (column < end) {
        decorated(lineText.substring(column, end));
        column = end;
      }
    }
  }
  plan.push({ kind: "close" });
  if (!column) text(" ");
  if (lineText.endsWith(displayLayer.foldCharacter)) text(ZERO_WIDTH_NBSP_CHARACTER);
  return plan;
}

// Validate the previous owned tree before mutating anything. Package-added
// attributes/children, focused content and unsupported styles retain the
// ordinary replacement path; no invisible shadow DOM or CSS approximation.
function visit(element, plan, update, textNodes, shapingMarkers, decorationNodes) {
  let parent = element,
    child = parent.firstChild;
  const stack = [];
  const finish = () => {
    if (!update) return child === null;
    while (child) {
      const next = child.nextSibling;
      child.remove();
      child = next;
    }
    return true;
  };
  for (const part of plan) {
    if (shapingMarkers?.has(child)) {
      if (child.firstChild) return false;
      child = child.nextSibling;
    }
    if (part.kind === "close") {
      if (!finish() || !stack.length) return false;
      [parent, child] = stack.pop();
    } else if (part.kind === "open") {
      // A decoration can split one text run before a syntax span. Keep that
      // span in place instead of lending it to the wrapper and rewriting
      // every following sibling. Only a validated, unchanged line opts in.
      if (update && decorationNodes && !part.decoration) {
        while (
          child &&
          (child.nodeType === 3 || decorationNodes.has(child) || shapingMarkers?.has(child))
        ) {
          const next = child.nextSibling;
          child.remove();
          child = next;
        }
      }
      let node = child;
      if (update && part.decoration && decorationNodes && !decorationNodes.has(node)) node = null;
      let created = false;
      if (!node || node.nodeType !== 1 || node.nodeName !== "SPAN") {
        if (!update) return false;
        node = element.ownerDocument.createElement("span");
        created = true;
      }
      if (!update) {
        if (part.decoration) decorationNodes?.add(node);
        if (
          node.getAttribute("class") !== part.className ||
          node.attributes.length !== (part.className === null ? 0 : 1) + (part.property ? 1 : 0) ||
          (part.property && !matchesProperty(node, part))
        )
          return false;
      } else {
        if (node.getAttribute("class") !== part.className) {
          if (part.className === null) node.removeAttribute("class");
          else node.setAttribute("class", part.className);
        }
        if (part.property) {
          if (!matchesProperty(node, part)) {
            if (!created && node.style.length) node.removeAttribute("style");
            node.style.setProperty(part.property, part.value);
          }
        } else if (!created && node.hasAttribute("style")) node.removeAttribute("style");
        if (created) parent.insertBefore(node, child);
      }
      stack.push([parent, node.nextSibling]);
      parent = node;
      child = node.firstChild;
    } else {
      if (child?.nodeType === 3) {
        if (child.data !== part.value) {
          if (!update) return false;
          child.data = part.value;
        }
        textNodes?.push(child);
        child = child.nextSibling;
      } else {
        if (!update) return false;
        const node = element.ownerDocument.createTextNode(part.value);
        parent.insertBefore(node, child);
        textNodes?.push(node);
      }
    }
  }
  return !stack.length && finish();
}

function samePart(a, b) {
  return (
    a.kind === b.kind &&
    a.className === b.className &&
    a.value === b.value &&
    a.property === b.property &&
    a.decoration === b.decoration
  );
}

// Splitting or joining a block can change the enclosing scopes of many
// intact lines. Keep their inner tokens, including validated style and
// shaping nodes, when the only difference is in the outer scope chain.
function rewrap(element, before, after) {
  if (!element.moveBefore) return false;
  const change = (after.length - before.length) / 2;
  if (!Number.isInteger(change) || !change) return false;
  const chain = [];
  let inner = element;
  while (inner.firstChild?.nodeName === "SPAN" && inner.firstChild === inner.lastChild) {
    const part = before[chain.length];
    if (part?.kind !== "open" || part.decoration) break;
    inner = inner.firstChild;
    chain.push(inner);
  }
  // Each added wrapper contributes one opening and one closing tag.
  const depth = chain.length + change;
  // Preserve the anonymous line wrapper and a single span containing all
  // of the unchanged children. Reject siblings outside either chain.
  const keep = Math.min(chain.length, depth) - 1;
  if (keep < 1) return false;
  for (let i = 0; i < depth; i++) {
    if (
      after[i].kind !== "open" ||
      after[i].decoration ||
      after[after.length - i - 1].kind !== "close"
    )
      return false;
    if (i < keep && !samePart(before[i], after[i])) return false;
  }
  for (let i = chain.length; i < before.length - chain.length; i++)
    if (!samePart(before[i], after[i + change])) return false;
  const parent = chain[keep - 1];
  if (change > 0) {
    const shells = element.ownerDocument.createDocumentFragment();
    let target = shells;
    for (let i = keep; i < depth - 1; i++) {
      const span = element.ownerDocument.createElement("span");
      span.className = after[i].className;
      target.appendChild(span);
      target = span;
    }
    parent.insertBefore(shells, inner);
    target.moveBefore(inner, null);
  } else {
    parent.moveBefore(inner, chain[keep]);
    chain[keep].remove();
  }
  if (inner.className !== after[depth - 1].className) inner.className = after[depth - 1].className;
  return true;
}

module.exports = { buildPlan, visit, rewrap, decorationProperty };
