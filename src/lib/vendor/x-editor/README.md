# ACKS X Article Editor conversion core

Source: https://github.com/shynloc/ACKS-X-Article-Editor

Pinned deployed revision: e904f77d808b418ee3e1d7487bb4dee9f2c68bef (v0.4.0).

Original paths: src/core/convert.ts, types.ts, validate.ts, article-validator.js, article-validator.d.ts and schemas/article.schema.json. `renderNode.ts` adapts the Canvas pagination approach from src/services/images.ts, with bounded work and plain code text instead of Shiki highlighting.

MIT license is preserved in LICENSE. Reader adaptation removes the sample-article re-export and changes the schema import to the local vendored path. Markdown conversion, compatibility diagnostics and X content_state materialization remain the upstream implementation. Code and table render nodes require matching generated private PNGs, converter and target-profile versions, and verified source hashes before publication; missing or stale media block submission. A valid local conversion is not proof of X API acceptance.

The deployed MarkdownEditor.tsx and editorFormatting.ts are also reused. Reader removes the original app i18n coupling, applies shared design tokens, adds a blur save callback and the standard CodeMirror search extension. Undo/redo, list continuation and formatting behavior remain upstream.

Required dependencies: unified, remark-parse, remark-gfm, @codemirror/state, @codemirror/view, @codemirror/commands, @codemirror/lang-markdown, @codemirror/language, @codemirror/search, @lezer/highlight. No editor database, credentials or private articles were copied.
