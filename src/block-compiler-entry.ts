import { flattenHtmlDocument as flattenHtmlInBrowser } from "./flatten.ts";
import { extractImportUrls, isAllowedFontUrl } from "./fonts.ts";
import type { SlideComponent } from "./types.ts";

interface BlockInput {
  html: string;
  width?: number;
  maxWidth?: number;
  autoWidth?: boolean;
  fontUrls?: string[];
  fontHosts?: string[];
  baseFontFamily?: string;
  baseStyles?: string | Record<string, string>;
}

declare global {
  interface Window {
    __compileHtmlBlock: typeof compile;
  }
}

/** Shared by both compilers. Hidden panels move too, but do not reserve space. */
export function normalizeBlock(components: SlideComponent[]) {
  let left = Infinity, top = Infinity;
  for (const layer of components) {
    // Native form controls often report inset/outset borders, which have no editor equivalent.
    if (layer.borderStyle && !["none", "solid", "dashed", "dotted"].includes(layer.borderStyle)) layer.borderStyle = "solid";
    if (![layer.x, layer.y, layer.width, layer.height].every(Number.isFinite)) throw new Error("Invalid dimensions");
    left = Math.min(left, layer.x);
    top = Math.min(top, layer.y);
  }
  let width = 1, height = 1;
  for (const c of components) {
    c.x -= left;
    c.y -= top;
    if (c.flow) c.flow.top -= top;
    if (c.x1 != null) c.x1 -= left;
    if (c.x2 != null) c.x2 -= left;
    if (c.y1 != null) c.y1 -= top;
    if (c.y2 != null) c.y2 -= top;
    if (!c.hidden) {
      width = Math.max(width, c.x + c.width);
      height = Math.max(height, c.y + c.height);
    }
  }
  return { components, width, height };
}

async function compile(input: BlockInput) {
  window.__EXTRA_FONT_HOSTS__ = input.fontHosts ?? [];
  const limit = input.maxWidth ?? 1200;
  const width = Math.min(input.width ?? limit, limit);
  const root = document.createElement("div");
  if (typeof input.baseStyles === "string") root.style.cssText = input.baseStyles;
  else for (const [key, value] of Object.entries(input.baseStyles ?? {})) root.style.setProperty(key, value);
  if (input.baseFontFamily) root.style.fontFamily = input.baseFontFamily;
  // Let Chromium shrink-wrap the actual contents (including loaded fonts) in
  // the same layout pass in which the flattener measures the shadow tree.
  root.style.width = input.autoWidth || !input.width ? "fit-content" : `${width}px`;
  root.style.maxWidth = `${width}px`;
  const fontLinks = (input.fontUrls ?? []).filter(isAllowedFontUrl).map(url => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url;
    return link.outerHTML;
  });
  // Declare the containing width for viewport units and responsive rules too.
  const style = root.style.cssText.replaceAll("<", "\\3c ");
  // The page importer normally drops white wrappers against its white slide.
  // A transparent canvas keeps them as movable layers on any destination.
  const html = `${fontLinks.join("")}<style>body{width:${width}px;background:linear-gradient(transparent,transparent);${style}}</style>${input.html}`;
  // about:blank is opaque, so flattenHtmlDocument uses its Shadow DOM path.
  const deck = await flattenHtmlInBrowser(html);
  const layers = deck.slides[0]?.components;
  if (!layers?.length || deck.slides.length !== 1) throw new Error("Expected a single visible block");
  return {
    ...normalizeBlock(layers),
    fontUrls: [...new Set(extractImportUrls(deck.fontCss ?? ""))],
    warnings: [] as string[],
  };
}

if (typeof window !== "undefined") {
  // crypto.randomUUID isn't available on opaque about:blank pages. uid() uses
  // the first eight characters; keep the same random bits in this context.
  if (!crypto.randomUUID) Object.defineProperty(crypto, "randomUUID", {
    value: () => crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0"),
  });
  window.__compileHtmlBlock = compile;
}
