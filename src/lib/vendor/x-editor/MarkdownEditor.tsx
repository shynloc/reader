import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Compartment, EditorSelection, EditorState, MapMode } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder } from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  isolateHistory,
  indentWithTab,
  redo,
  undo,
} from "@codemirror/commands";
import {
  insertNewlineContinueMarkup,
  markdown,
  markdownKeymap,
} from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import {isolatedAIReplacement} from '../../workbench/editor-replacement';
import type { Theme } from "./types";
import {
  inlineFormat,
  insertBlock,
  lineFormat,
  listEnterPlan,
  tableBlock,
  type LineStyle,
  type TextTransform,
} from "./editorFormatting";
const t = (value: string) => value;
const readerEditorTheme = (dark: boolean) => EditorView.theme({
  '&': {minHeight:'380px',fontSize:'14px',backgroundColor:'transparent',color:'var(--text)'},
  '.cm-content': {fontFamily:'ui-monospace,SFMono-Regular,Consolas,monospace',padding:'16px 0',minHeight:'380px'},
  '.cm-line': {padding:'0 14px'},
  '.cm-gutters': {backgroundColor:'transparent',borderRight:'1px solid var(--line)',color:'var(--muted)'},
  '&.cm-focused': {outline:'2px solid var(--accent)',outlineOffset:'2px'},
  '.cm-scroller': {overflow:'auto',maxHeight:'65vh'},
  '.cm-selectionBackground': {backgroundColor:'var(--accent-wash) !important'},
  '.cm-panels': {backgroundColor:'var(--surface)',color:'var(--text)'},
  '.cm-search input': {backgroundColor:'var(--surface)',color:'var(--text)'},
}, {dark});

export interface EditorHandle {
  insert(text: string): void;
  replaceSourceRange(expected: string, from: number, to: number, replacement: string): boolean;
  createInsertionAnchor(position?: number | null): object | null;
  insertAtAnchor(anchor: object, text: string): boolean;
  releaseInsertionAnchor(anchor: object): void;
  replaceDocument(expectedBefore: string, text: string): boolean;
  focusRange(from: number, to: number, expectedSource?: string): boolean;
  focus(): void;
  undo(): void;
  redo(): void;
  find(): void;
  inline(open: string, close?: string, placeholder?: string): void;
  line(style: LineStyle): void;
  block(before: string, after: string, placeholder?: string): void;
  link(url?: string, label?: string): void;
  table(rows?: number, columns?: number): void;
  footnote(): void;
}

function minimalChange(before: string, after: string) {
  let from = 0;
  while (from < before.length && before[from] === after[from]) from++;
  let beforeEnd = before.length,
    afterEnd = after.length;
  while (
    beforeEnd > from &&
    afterEnd > from &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd--;
    afterEnd--;
  }
  return { from, to: beforeEnd, insert: after.slice(from, afterEnd) };
}

export const MarkdownEditor = forwardRef<
  EditorHandle,
  {
    value: string;
    onChange: (value: string) => void;
    theme: Theme;
    readOnly?: boolean;
    onImage: (files: File[], position?: number | null) => void;
    onBlur?: (event: FocusEvent) => void;
  }
>(({ value, onChange, theme, readOnly, onImage, onBlur }, ref) => {
  const language = "zh-CN";
  const host = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | undefined>(undefined),
    callbacks = useRef({ onChange, onImage, onBlur });
  const themeConfig = useRef(new Compartment()),
    readConfig = useRef(new Compartment()),
    languageConfig = useRef(new Compartment());
  const insertionAnchors = useRef(new Map<object, number | null>());
  callbacks.current = { onChange, onImage, onBlur };
  const apply = (
    transform: (text: string, from: number, to: number) => TextTransform,
  ) => {
    const current = view.current;
    if (!current) return;
    const selection = current.state.selection.main,
      before = current.state.doc.toString();
    const result = transform(before, selection.from, selection.to),
      change = minimalChange(before, result.text);
    current.dispatch({
      changes: change,
      selection: EditorSelection.range(result.from, result.to),
      scrollIntoView: true,
    });
    current.focus();
  };
  useImperativeHandle(
    ref,
    () => ({
      insert(text) {
        const current = view.current;
        if (!current) return;
        current.dispatch({...current.state.replaceSelection(text),annotations:isolateHistory.of('full'),userEvent:'input.insert'});
        current.focus();
      },
      replaceSourceRange(expected, from, to, replacement) {
        const current = view.current;
        if (!current || current.compositionStarted || current.state.readOnly ||
            current.state.doc.toString() !== expected || !Number.isInteger(from) || !Number.isInteger(to) ||
            from < 0 || to < from || to > current.state.doc.length) return false;
        current.dispatch({changes:{from,to,insert:replacement},annotations:isolateHistory.of('full'),userEvent:'input.canvas'});
        return true;
      },
      createInsertionAnchor(position) {
        const current = view.current;
        if (!current || position === null) return null;
        const at = position === undefined ? current.state.selection.main.to : position;
        if (!Number.isInteger(at) || at < 0 || at > current.state.doc.length) return null;
        const anchor = {};
        insertionAnchors.current.set(anchor, at);
        return anchor;
      },
      insertAtAnchor(anchor, text) {
        const current = view.current, at = insertionAnchors.current.get(anchor);
        if (!current || at == null || at > current.state.doc.length || current.compositionStarted || current.state.readOnly) return false;
        // Insert without replacing the current selection, which may have changed
        // while the image was uploading.
        current.dispatch({changes:{from:at,insert:text},annotations:isolateHistory.of('full'),userEvent:'input.insert'});
        insertionAnchors.current.set(anchor, at + text.length);
        return true;
      },
      releaseInsertionAnchor(anchor) { insertionAnchors.current.delete(anchor); },
      replaceDocument(expectedBefore,text) {
        const current=view.current;if(!current)return false;const replacement=isolatedAIReplacement(current.state,expectedBefore,text);if(!replacement)return false;
        current.dispatch(replacement);
        current.focus();return true;
      },
      focusRange(from, to, expectedSource) {
        const current = view.current;
        if (!current || current.compositionStarted || expectedSource !== undefined && current.state.doc.toString() !== expectedSource.replace(/\r\n?/g, '\n')) return false;
        const start = Math.min(from, current.state.doc.length),
          end = Math.min(to, current.state.doc.length);
        current.dispatch({
          selection: EditorSelection.range(start, end),
          effects: EditorView.scrollIntoView(start, { y: "center" }),
        });
        current.focus();
        return true;
      },
      focus() {
        view.current?.focus();
      },
      undo() {
        if (view.current) undo(view.current);
      },
      redo() {
        if (view.current) redo(view.current);
      },
      find() { if(view.current) openSearchPanel(view.current); },
      inline(open, close, text) {
        apply((doc, from, to) =>
          inlineFormat(doc, from, to, open, close, text),
        );
      },
      line(style) {
        apply((doc, from, to) => lineFormat(doc, from, to, style));
      },
      block(before, after, text) {
        apply((doc, from, to) =>
          insertBlock(doc, from, to, before, after, text),
        );
      },
      link(url = "https://", label) {
        apply((doc, from, to) => {
          const selected = doc.slice(from, to) || label || "链接文字",
            insert = `[${selected}](${url})`,
            urlStart = from + selected.length + 3;
          return {
            text: doc.slice(0, from) + insert + doc.slice(to),
            from: url === "https://" ? urlStart : from + 1,
            to:
              url === "https://"
                ? urlStart + url.length
                : from + 1 + selected.length,
          };
        });
      },
      table(rows = 3, columns = 3) {
        apply((doc, from, to) =>
          insertBlock(doc, from, to, "", "", tableBlock(rows, columns)),
        );
      },
      footnote() {
        apply((doc, from, to) => {
          let index = 1;
          while (doc.includes(`[^${index}]`)) index++;
          const reference = `[^${index}]`,
            selected = doc.slice(from, to),
            suffix = `${doc.endsWith("\n") ? "\n" : "\n\n"}[^${index}]: 注释内容`,
            body = selected ? `${selected}${reference}` : reference,
            next = doc.slice(0, from) + body + doc.slice(to) + suffix,
            noteStart = next.length - "注释内容".length;
          return { text: next, from: noteStart, to: next.length };
        });
      },
    }),
    [],
  );
  useEffect(() => {
    const continueList = (editorView: EditorView) => {
      const selection = editorView.state.selection.main;
      if (!selection.empty) return false;
      const before = editorView.state.doc.toString(),
        plan = listEnterPlan(before, selection.head);
      if (!plan) return insertNewlineContinueMarkup(editorView);
      editorView.dispatch({
        changes: minimalChange(before, plan.insert),
        selection: EditorSelection.cursor(plan.anchor),
        scrollIntoView: true,
      });
      return true;
    };
    const editorView = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          history(),
          keymap.of([
            { key: "Enter", run: continueList },
            ...markdownKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
            indentWithTab,
          ]),
          markdown(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          languageConfig.current.of([
            placeholder(
              t("从一个想法开始…\n\n支持 Markdown，也可以拖入本地图片。"),
            ),
            EditorView.contentAttributes.of({
              "aria-label": t("Markdown 正文"),
              "data-testid": "markdown-input",
              spellcheck: "false",
            }),
          ]),
          syntaxHighlighting(
            HighlightStyle.define([
              {
                tag: [tags.heading, tags.processingInstruction],
                color: "var(--accent)",
                fontWeight: "600",
              },
              { tag: tags.strong, fontWeight: "700" },
              { tag: tags.emphasis, fontStyle: "italic" },
              { tag: tags.link, color: "var(--accent)" },
              { tag: tags.monospace, color: "var(--code)" },
            ]),
          ),
          themeConfig.current.of(
            readerEditorTheme(theme === "dark"),
          ),
          readConfig.current.of(EditorState.readOnly.of(!!readOnly)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              for (const [anchor, position] of insertionAnchors.current) {
                if (position !== null) insertionAnchors.current.set(anchor, update.changes.mapPos(position, -1, MapMode.TrackDel));
              }
              callbacks.current.onChange(update.state.doc.toString());
            }
          }),
          EditorView.domEventHandlers({
            blur(event) { callbacks.current.onBlur?.(event); return false; },
            paste(event) {
              const images = Array.from(event.clipboardData?.files ?? []).filter(
                (file) => file.type.startsWith("image/"),
              );
              if (!images.length) return false;
              event.preventDefault();
              callbacks.current.onImage(images);
              return true;
            },
            drop(event, editor) {
              const images = Array.from(event.dataTransfer?.files ?? []).filter(
                (file) => file.type.startsWith("image/"),
              );
              if (!images.length) return false;
              event.preventDefault();
              callbacks.current.onImage(images, editor.posAtCoords({x:event.clientX,y:event.clientY}));
              return true;
            },
          }),
        ],
      }),
    });
    editorView.scrollDOM.tabIndex = 0;
    editorView.scrollDOM.setAttribute(
      "aria-label",
      t("Markdown 编辑区域滚动容器"),
    );
    view.current = editorView;
    return () => {
      insertionAnchors.current.clear();
      editorView.destroy();
      view.current = undefined;
    };
  }, []);
  useEffect(() => {
    const current = view.current;
    if (current && value !== current.state.doc.toString())
      current.dispatch({
        changes: { from: 0, to: current.state.doc.length, insert: value },
      });
  }, [value]);
  useEffect(() => {
    view.current?.dispatch({
      effects: themeConfig.current.reconfigure(
        readerEditorTheme(theme === "dark"),
      ),
    });
  }, [theme]);
  useEffect(() => {
    view.current?.dispatch({
      effects: readConfig.current.reconfigure(
        EditorState.readOnly.of(!!readOnly),
      ),
    });
  }, [readOnly]);
  useEffect(() => {
    view.current?.scrollDOM.setAttribute(
      "aria-label",
      t("Markdown 编辑区域滚动容器"),
    );
    view.current?.dispatch({
      effects: languageConfig.current.reconfigure([
        placeholder(
          t("从一个想法开始…\n\n支持 Markdown，也可以拖入本地图片。"),
        ),
        EditorView.contentAttributes.of({
          "aria-label": t("Markdown 正文"),
          "data-testid": "markdown-input",
          spellcheck: "false",
        }),
      ]),
    });
  }, [language, t]);
  return <div className="markdown-editor" ref={host} />;
});
