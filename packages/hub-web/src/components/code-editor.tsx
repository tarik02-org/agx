/**
 * A thin React wrapper over CodeMirror 6: one `EditorView` per mounted editor, its language picked by the file's
 * extension and its theme following the app's (light or dark). Give it a `key` per file, so each file keeps its own
 * undo history while it is open.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { yaml, yamlFrontmatter } from "@codemirror/lang-yaml";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from "@codemirror/language";
import type { LanguageSupport } from "@codemirror/language";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as placeholderText,
} from "@codemirror/view";
import { useTheme } from "next-themes";
import { useEffect, useLayoutEffect, useRef } from "react";
import { cn } from "#/lib/utils.ts";

const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/** The language of a file by its extension; none for unknown ones. */
const languageOf = (path: string): LanguageSupport | StreamLanguage<unknown> | null => {
  switch (extensionOf(path)) {
    case "md":
    case "markdown":
      // `SKILL.md` opens with YAML frontmatter, which plain Markdown reads as a heading
      return yamlFrontmatter({ content: markdown() });
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
      return javascript({ jsx: true });
    case "ts":
    case "mts":
    case "cts":
    case "tsx":
      return javascript({ typescript: true, jsx: extensionOf(path) === "tsx" });
    case "py":
      return python();
    case "json":
      return json();
    case "yaml":
    case "yml":
      return yaml();
    case "html":
    case "htm":
      return html();
    case "css":
      return css();
    case "sh":
    case "bash":
    case "zsh":
      return StreamLanguage.define(shell);
    case "toml":
      return StreamLanguage.define(toml);
    default:
      return null;
  }
};

/** The editor's chrome in the app's colours (its CSS variables), so it matches either theme. */
const chrome = (dark: boolean): Extension => [
  EditorView.theme(
    {
      "&": { backgroundColor: "var(--background)", color: "var(--foreground)", height: "100%", fontSize: "0.8125rem" },
      ".cm-scroller": { fontFamily: "var(--font-mono, ui-monospace, monospace)", lineHeight: "1.55" },
      ".cm-content": { caretColor: "var(--foreground)" },
      ".cm-gutters": {
        backgroundColor: "var(--muted)",
        color: "var(--muted-foreground)",
        borderRight: "1px solid var(--border)",
      },
      ".cm-activeLine": { backgroundColor: "color-mix(in oklab, var(--muted) 60%, transparent)" },
      ".cm-activeLineGutter": { backgroundColor: "color-mix(in oklab, var(--accent) 80%, transparent)" },
      "&.cm-focused": { outline: "none" },
      "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
        backgroundColor: "color-mix(in oklab, var(--ring) 35%, transparent)",
      },
      ".cm-cursor": { borderLeftColor: "var(--foreground)" },
    },
    { dark },
  ),
  syntaxHighlighting(dark ? oneDarkHighlightStyle : defaultHighlightStyle, { fallback: true }),
];

export function CodeEditor({
  path,
  value,
  onChange,
  onBlur,
  readOnly = false,
  prose = false,
  placeholder,
  focusAtEnd = false,
  className,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
  "aria-invalid": ariaInvalid,
}: {
  /** Take the focus when it opens, with the cursor at the end of the document. */
  readonly focusAtEnd?: boolean;
  /** The file's path: its extension picks the language. */
  readonly path: string;
  readonly value: string;
  readonly onChange?: ((value: string) => void) | undefined;
  readonly onBlur?: (() => void) | undefined;
  readonly readOnly?: boolean;
  /** Prose (Markdown a person writes, not a file of a skill): no line numbers or folding. */
  readonly prose?: boolean;
  readonly placeholder?: string | undefined;
  readonly className?: string | undefined;
  readonly "aria-labelledby"?: string | undefined;
  /** The field's error, when it has one: read with the text box, which is CodeMirror's content element. */
  readonly "aria-describedby"?: string | undefined;
  readonly "aria-invalid"?: boolean | undefined;
}) {
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const theme = useRef(new Compartment());
  const editable = useRef(new Compartment());
  const aria = useRef(new Compartment());
  // The latest callbacks, so the view made once calls the current ones.
  const callbacks = useRef({ onChange, onBlur });
  useLayoutEffect(() => {
    callbacks.current = { onChange, onBlur };
  });

  // Makes the view once per mount; `value`, theme and read-only changes reach it through the effects below.
  useEffect(() => {
    const parent = host.current;
    if (parent === null) {
      return;
    }
    const language = languageOf(path);
    const created = new EditorView({
      parent,
      state: EditorState.create({
        doc: value,
        extensions: [
          prose ? [] : [lineNumbers(), highlightActiveLineGutter(), foldGutter()],
          placeholder === undefined ? [] : placeholderText(placeholder),
          aria.current.of(ariaAttributes(labelledBy, describedBy, ariaInvalid)),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          prose ? EditorView.theme({ ".cm-content": { padding: "0.5rem 0.25rem" } }) : highlightActiveLine(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          language === null ? [] : language,
          theme.current.of(chrome(dark)),
          editable.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              callbacks.current.onChange?.(update.state.doc.toString());
            }
            if (update.focusChanged && !update.view.hasFocus) {
              callbacks.current.onBlur?.();
            }
          }),
        ],
      }),
    });
    view.current = created;
    if (focusAtEnd) {
      created.dispatch({ selection: { anchor: created.state.doc.length } });
      created.focus();
    }
    return () => {
      created.destroy();
      view.current = null;
    };
    // The view is made once per mount (the parent keys the editor by file); later props go through the effects below.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A value changed outside the editor (a file taken from upstream) replaces the document.
  useEffect(() => {
    const current = view.current;
    if (current !== null && current.state.doc.toString() !== value) {
      current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: theme.current.reconfigure(chrome(dark)) });
  }, [dark]);

  useEffect(() => {
    view.current?.dispatch({
      effects: editable.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    });
  }, [readOnly]);

  useEffect(() => {
    view.current?.dispatch({
      effects: aria.current.reconfigure(ariaAttributes(labelledBy, describedBy, ariaInvalid)),
    });
  }, [labelledBy, describedBy, ariaInvalid]);

  return (
    <div
      ref={host}
      aria-invalid={ariaInvalid}
      className={cn(
        "min-h-0 overflow-hidden rounded-md border aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
        className,
      )}
    />
  );
}

/** The ARIA attributes of the editor's text box, the element that has the focus. */
const ariaAttributes = (
  labelledBy: string | undefined,
  describedBy: string | undefined,
  invalid: boolean | undefined,
) => {
  const attributes = new Map<string, string>();
  if (labelledBy !== undefined) {
    attributes.set("aria-labelledby", labelledBy);
  }
  if (describedBy !== undefined) {
    attributes.set("aria-describedby", describedBy);
  }
  if (invalid === true) {
    attributes.set("aria-invalid", "true");
  }
  return EditorView.contentAttributes.of(Object.fromEntries(attributes));
};
