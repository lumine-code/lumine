const typescript = [
  "@babel/plugin-transform-typescript",
  { onlyRemoveTypeImports: false, jsxPragma: "etch.dom", jsxPragmaFrag: "etch.Fragment" },
];

// `export =` is TypeScript's explicit CommonJS export. Retain that syntax's
// meaning even though Babel's ESM transform is disabled for native imports.
const plugins = [
  function commonJSTypeScriptExport({ types }) {
    return {
      visitor: {
        TSExportAssignment(path, state) {
          state.commonJSExport = true;
          path.replaceWith(
            types.expressionStatement(
              types.assignmentExpression(
                "=",
                types.memberExpression(types.identifier("module"), types.identifier("exports")),
                path.node.expression,
              ),
            ),
          );
        },
      },
      post(file) {
        // The TypeScript transform marks a file as ESM when its last type-only import is
        // removed. An explicit CommonJS export must remain CommonJS instead.
        if (!this.commonJSExport) return;
        file.path.traverse({
          ExportNamedDeclaration(path) {
            if (!path.node.declaration && !path.node.source && path.node.specifiers.length === 0)
              path.remove();
          },
        });
      },
    };
  },
  // Legacy field decorators need class-fields lowering. Keep the existing
  // assignment and private-field semantics together in Babel-compiled files.
  ["@babel/plugin-proposal-decorators", { version: "legacy" }],
  "@babel/plugin-transform-class-properties",
  "@babel/plugin-transform-private-methods",
  "@babel/plugin-transform-private-property-in-object",
  // Babel's generator counts only LF in emitted strings when building maps.
  // Escaping U+2028 and U+2029 keeps its generated positions aligned with V8.
  "@babel/plugin-transform-json-strings",
  function transformNotStrict({ types }) {
    return {
      name: "transform-not-strict",
      visitor: {
        Directive(path) {
          if (path.node.value.value !== "use strict") return;
          for (const sibling of path.container) {
            if (
              types.isDirective(sibling) &&
              ["not strict", "use babel"].includes(sibling.value.value)
            ) {
              path.remove();
              return;
            }
            const comments = [
              ...(sibling.leadingComments ?? []),
              ...(sibling.trailingComments ?? []),
            ];
            if (
              comments.some(({ value }) =>
                ["@babel", "@flow", "* @babel", "* @flow"].includes(value.trim()),
              )
            ) {
              path.remove();
              return;
            }
          }
        },
      },
    };
  },
];

module.exports = {
  // The editor's Node runtime handles native ESM and CommonJS directly.
  plugins,
  assumptions: { setPublicClassFields: true, privateFieldsAsProperties: true },
  overrides: [
    {
      test: /\.tsx?$/,
      plugins: [typescript],
    },
    {
      // Plain TypeScript allows angle-bracket assertions; JSX would parse them
      // as unfinished tags. Keep JSX enabled for .tsx, .jsx and pragma JS.
      exclude: /\.ts$/,
      presets: [
        // Classic JSX supports etch and per-file factory overrides.
        [
          "@babel/preset-react",
          { runtime: "classic", pragma: "etch.dom", pragmaFrag: "etch.Fragment" },
        ],
        "@babel/preset-flow",
      ],
    },
  ],
  exclude: "node_modules/**",
  sourceMap: "inline",
};
