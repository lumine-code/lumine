"use strict";

const { parse } = require("@babel/parser");

// Read only expressions whose value is known without executing project code.
function literal(node) {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral") {
    let text = node.quasis[0].value.cooked;
    for (const [i, expression] of node.expressions.entries()) {
      const value = literal(expression);
      if (value == null) return;
      text += value + node.quasis[i + 1].value.cooked;
    }
    return text;
  }
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = literal(node.left);
    const right = literal(node.right);
    if (left != null && right != null) return left + right;
  }
}

function startsWithRelativePath(node) {
  while (node.type === "BinaryExpression" && node.operator === "+") node = node.left;
  const prefix = node.type === "TemplateLiteral" ? node.quasis[0].value.cooked : literal(node);
  return prefix?.startsWith("./") || prefix?.startsWith("../");
}

// The selected checkout can differ from the one running main.js. Validate
// the part under src in either case. Package and user paths are runtime input.
function localPath(node) {
  if (node?.type !== "CallExpression") return;
  const { callee, arguments: args } = node;
  if (
    callee.type !== "MemberExpression" ||
    (callee.object.name !== "path" && callee.object.name !== "Path") ||
    !["join", "resolve"].includes(callee.property.name)
  )
    return;
  const fromRoot = args[0]?.name !== "__dirname" && literal(args[1]) === "src";
  if (!fromRoot && args[0]?.name !== "__dirname") return;
  const segments = args.slice(fromRoot ? 2 : 1).map(literal);
  if (!segments.length || segments.includes(undefined)) return { dynamic: true };
  return { request: "./" + segments.join("/"), fromRoot };
}

function imports(source) {
  const edges = [];
  const recorded = new WeakSet();
  function record(argument, resolve = false) {
    if (!argument) return;
    recorded.add(argument);
    const request = literal(argument);
    if (request != null) edges.push({ request, resolve });
    else {
      const local = localPath(argument);
      if (local) edges.push({ ...local, resolve });
      else if (startsWithRelativePath(argument)) edges.push({ dynamic: true });
    }
  }

  function visit(node) {
    if (!node?.type) return;
    if (node.type === "CallExpression") {
      const { callee, arguments: args } = node;
      if (callee.name === "require" || callee.type === "Import") record(args[0]);
      else if (
        callee.type === "MemberExpression" &&
        callee.object.name === "require" &&
        callee.property.name === "resolve"
      )
        record(args[0], true);
      else if (!recorded.has(node)) {
        // Worker source and configuration files may be read as data.
        const local = localPath(node);
        if (local?.request?.endsWith(".js")) edges.push({ ...local, resolve: true });
      }
    } else if (
      node.type === "ImportDeclaration" ||
      node.type === "ImportExpression" ||
      node.type.startsWith("Export")
    )
      record(node.source);

    for (const [key, child] of Object.entries(node)) {
      if (key === "loc" || key === "extra" || key.endsWith("Comments")) continue;
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item);
      } else if (child?.type) visit(child);
    }
  }

  visit(parse(source, { sourceType: "unambiguous", plugins: ["jsx"] }).program);
  return edges;
}

module.exports = imports;
