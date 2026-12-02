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
  // The GFM plugin arrives with this chunk. Imported at the top of the module it put itself and
  // its parser dependencies — 16 kB (gzip) — into the first load of every page (measured).
  const [{ MarkDownRenderer }, gfm] = await Promise.all([loadUi(), import("remark-gfm")]);
  MARKDOWN_OPTIONS.remarkPlugins = [[gfm.default, { singleTilde: false }]];
  return { default: MarkDownRenderer };
});

/**
 * The app is dark-only, and OpenUI components follow a `<ThemeProvider>` in the React tree: it
 * decides the theme context (which syntax-highlight palette a code block uses) and installs the
 * `--openui-*` colour variables (cards, tables, charts). Without one above them they come out in
 * the light theme — a code block rendered white on a dark page.
 */
export type OpenUITheme = React.ComponentType<{ children: React.ReactNode }>;

let cachedTheme: OpenUITheme | null = null;

function asDynamicTheme(m: typeof import("@openuidev/react-ui")): OpenUITheme {
  cachedTheme ??= function OpenUIAdaptiveTheme({ children }: { children: React.ReactNode }) {
    const [mode, setMode] = React.useState<"dark" | "light">(() =>
      document.documentElement.dataset.theme === "light" ? "light" : "dark"
    );
    React.useEffect(() => {
      const onTheme = () => setMode(document.documentElement.dataset.theme === "light" ? "light" : "dark");
      window.addEventListener("openbot:theme", onTheme);
      return () => window.removeEventListener("openbot:theme", onTheme);
    }, []);
    return <m.ThemeProvider mode={mode}>{children}</m.ThemeProvider>;
  };
  return cachedTheme;
}

/**
 * Resolves once the chunk is in. The caller keeps rendering meanwhile and wraps its tree as soon
 * as this arrives, so the page is never blank while the chunk loads.
 */
export function loadOpenUITheme(): Promise<OpenUITheme> {
  return loadUi().then(asDynamicTheme);
}

/** The theme if the chunk is already in, else null — lets the first render be the final one. */
export function cachedOpenUITheme(): OpenUITheme | null {
  return cachedTheme;
}

/** Fetches the chunk when the browser is idle, so the first chat opened does not wait for it. */
export function prefetchOpenUI(): () => void {
  const idle = window.requestIdleCallback ?? ((fn: () => void) => setTimeout(fn, 200));
  const handle = idle(() => void loadUi().then(asDynamicTheme));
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

const MARKDOWN_OPTIONS: MarkdownOptions = {
  // GitHub-flavoured markdown for what the model writes: tables, strikethrough, task lists,
  // autolink literals, footnotes. The renderer does not switch it on by itself, and without it a
  // table came out as a paragraph of pipe characters and "~~x~~" / "- [ ]" as literal characters.
  // The plugin is attached when the chunk above loads. One tilde is left alone: "~5분~" is prose,
  // not a strike (the setting the library uses itself).
  remarkPlugins: [],
  // keep web links and relative paths, drop everything else (javascript:, data:, …) — autolink
  // literals and footnote links pass through here as well
  urlTransform: (url: string): string => {
    const fixed = sameOriginMedia(url);
    return /^(?:[a-z][a-z0-9+.-]*:)/i.test(fixed) && !/^(?:https?:|mailto:)/i.test(fixed) ? "" : fixed;
  },
  components: {
    // `node` is react-markdown's AST prop, not a DOM attribute.
    a: ({ node, href, children, ...rest }) => {
      // a link the filter above emptied (javascript:, data:…) is shown as text, not as a link to this page
      if (!href) return <a>{children}</a>;
      // footnote references move inside the message; in a new tab they would reload the app
      if (href.startsWith("#")) return <a href={href} {...rest}>{children}</a>;
      return <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>{children}</a>;
    },
    // the footnote list is the one heading the renderer writes itself, and it writes it in English
    h2: ({ node, id, children, ...rest }) => <h2 id={id} {...rest}>{id === "footnote-label" ? "각주" : children}</h2>,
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
