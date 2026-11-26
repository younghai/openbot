import React, { lazy, Suspense } from "react";
import { api, mediaUrl } from "../api";

/**
 * Bot answers are markdown (bold, lists, fenced code, tables) and used to be printed as plain
 * text: a measured reply showed 14 literal `**` and two ``` fences.
 *
 * `@openuidev/react-ui` is already a direct dependency (Generative UI) and exports a thin
 * wrapper over react-markdown. Its root entry carries every OpenUI component, so it is loaded on
 * first use instead of into the main bundle.
 */
const loadUi = () => import("@openuidev/react-ui");

export const Markdown = lazy(async () => {
  const m = await loadUi();
  return { default: m.MarkDownRenderer };
});

/**
 * The app is dark-only, and OpenUI components follow a `<ThemeProvider>` in the React tree: it
 * decides the theme context (which syntax-highlight palette a code block uses) and installs the
 * `--openui-*` colour variables (cards, tables, charts). Without one above them they come out in
 * the light theme — a code block rendered white on a dark page.
 *
 * Resolves once the chunk is in. The caller keeps rendering meanwhile and wraps its tree as soon
 * as this arrives, so the page is never blank while the chunk loads.
 */
export type OpenUITheme = React.ComponentType<{ children: React.ReactNode }>;

let cachedTheme: OpenUITheme | null = null;

function asDarkTheme(m: typeof import("@openuidev/react-ui")): OpenUITheme {
  cachedTheme ??= function OpenUIDarkTheme({ children }: { children: React.ReactNode }) {
    return <m.ThemeProvider mode="dark">{children}</m.ThemeProvider>;
  };
  return cachedTheme;
}

/**
 * Resolves once the chunk is in. The caller keeps rendering meanwhile and wraps its tree as soon
 * as this arrives, so the page is never blank while the chunk loads.
 */
export function loadOpenUITheme(): Promise<OpenUITheme> {
  return loadUi().then(asDarkTheme);
}

/** The theme if the chunk is already in, else null — lets the first render be the final one. */
export function cachedOpenUITheme(): OpenUITheme | null {
  return cachedTheme;
}

/** Fetches the chunk when the browser is idle, so the first chat opened does not wait for it. */
export function prefetchOpenUI(): () => void {
  const idle = window.requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 200));
  const handle = idle(() => void loadUi().then(asDarkTheme));
  return () => {
    if (typeof handle === "number") cancelIdleCallback(handle);
    else clearTimeout(handle);
  };
}

/** True once answers can be rendered formatted; until then they show a placeholder instead of raw markdown. */
export const MarkdownReadyContext = React.createContext(false);

type MarkdownOptions = NonNullable<React.ComponentProps<typeof Markdown>["options"]>;

/** A model writing "http://localhost:8940/api/media/x.png" only works on the machine running
 *  the server. Point such links back at this origin, access token included. */
function sameOriginMedia(url: string): string {
  const m = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(\/api\/media\/.+)$/i.exec(url);
  return m ? mediaUrl(m[1]) : url;
}

/* ------------------------------------------------------------------ GFM tables */

/** The slice of a markdown AST this file looks at. */
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  [key: string]: unknown;
}
const text = (value: string): MdNode => ({ type: "text", value });

/**
 * GFM tables without remark-gfm. That plugin is not a direct dependency of this app — it is only
 * reachable inside @openuidev/react-ui, which does not re-export it — so a table came out as a
 * paragraph of pipe characters. Without GFM the parser keeps a table as one paragraph of inline
 * nodes; this re-roots those nodes into a table node, which react-markdown already renders.
 *
 * Covers tables only. `~~strike~~` and task lists still need remark-gfm.
 */
function tableFromParagraph(paragraph: MdNode): MdNode | null {
  const rows: MdNode[][][] = [];
  let row: MdNode[][] = [];
  let cell: MdNode[] = [];
  const hasText = (nodes: MdNode[]): boolean => nodes.some((n) => (n.value ?? "").trim() !== "" || n.children?.length);
  // text is split on the two delimiters; every other inline node (bold, code, link) stays whole
  for (const part of paragraph.children ?? []) {
    if (part.type !== "text") { cell.push(part); continue; }
    for (const piece of (part.value ?? "").split(/(\||\n)/)) {
      if (piece === "|") { row.push(cell); cell = []; }
      else if (piece === "\n") { row.push(cell); rows.push(row); row = []; cell = []; }
      else if (piece) cell.push(text(piece));
    }
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }

  const first = rows[0] ?? [];
  const trimEdges = (r: MdNode[][]): MdNode[][] => {
    let out = r;
    // the opening and closing pipes of "| a | b |" bound empty cells that are not columns
    if (out.length > 1 && !hasText(out[0])) out = out.slice(1);
    if (out.length > 1 && !hasText(out[out.length - 1])) out = out.slice(0, -1);
    return out;
  };
  const cells = rows.map(trimEdges);
  if (cells.length < 3 || cells.length > 200) return null;
  const width = cells[0].length;
  if (width < 1 || cells.some((r) => r.length !== width)) return null;
  const plain = (nodes: MdNode[]): string => nodes.map((n) => n.value ?? "").join("").trim();
  // the second row is the |---|:--:| rule; a stray pipe in prose never has one
  if (!cells[1].every((c) => /^:?-{3,}:?$/.test(plain(c)))) return null;

  const alignment = (rule: string): "left" | "center" | "right" | null =>
    rule.startsWith(":") && rule.endsWith(":") ? "center" : rule.endsWith(":") ? "right" : rule.startsWith(":") ? "left" : null;
  // the rule row is the layout instruction, not data: header first, then the body rows
  const body = [cells[0], ...cells.slice(2)];
  return {
    type: "table",
    align: cells[1].map((c) => alignment(plain(c))),
    children: body.map((r) => ({
      type: "tableRow",
      children: r.map((c) => ({ type: "tableCell", children: c.length ? c : [text("")] })),
    })),
  };
}

function remarkTables(): (tree: MdNode) => void {
  return (tree) => {
    if (!Array.isArray(tree.children)) return;
    tree.children = tree.children.map((node) => (node.type === "paragraph" ? tableFromParagraph(node) ?? node : node));
  };
}

const MARKDOWN_OPTIONS: MarkdownOptions = {
  remarkPlugins: [remarkTables as unknown as NonNullable<MarkdownOptions["remarkPlugins"]>[number]],
  // keep web links and relative paths, drop everything else (javascript:, data:, …)
  urlTransform: (url: string): string => {
    const fixed = sameOriginMedia(url);
    return /^(?:[a-z][a-z0-9+.-]*:)/i.test(fixed) && !/^(?:https?:|mailto:)/i.test(fixed) ? "" : fixed;
  },
  components: {
    // links in an answer open beside the app; `node` is react-markdown's AST prop, not a DOM attribute
    a: ({ node, ...rest }: React.ComponentPropsWithoutRef<"a"> & { node?: unknown }) => <a {...rest} target="_blank" rel="noopener noreferrer" />,
  },
};

export function MessageText({ text: source }: { text: string }): JSX.Element {
  const ready = React.useContext(MarkdownReadyContext);
  if (!ready) return <span className="md-loading" aria-busy="true" />;
  return (
    // react-markdown does not render raw HTML (no rehype-raw), so model output stays inert
    <Suspense fallback={<span className="md-loading" aria-busy="true" />}>
      <Markdown textMarkdown={source} options={MARKDOWN_OPTIONS} className="msg-md" />
    </Suspense>
  );
}
