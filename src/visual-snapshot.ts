import { FONT_DEADLINE_MS, withBrowserContext } from "./block-compiler.ts";
import { isAllowedFontUrl } from "./fonts.ts";
import { deckToHtml } from "./html.ts";
import { slideSize, type Deck } from "./types.ts";

type Rect = { x: number; y: number; w: number; h: number };

export interface SnapshotOptions {
  slideIndex?: number;
  mode?: "full" | "region" | "component";
  region?: Rect;
  componentIds?: string[];
  padding?: number;
  maxWidth?: number;
  maxHeight?: number;
  timeoutMs?: number;
}

export interface SnapshotDiagnostics {
  overflows: Array<{ id: string; scrollW: number; clientW: number; scrollH: number; clientH: number; preview: string }>;
  lowContrast: Array<{ id: string; textColor: string; bgColor: string; ratio: number; preview: string }>;
  outOfBounds: Array<{ id: string } & Rect>;
}

export interface CanvasSnapshotResult {
  pngBase64: string;
  mimeType: "image/png";
  width: number;
  height: number;
  byteLength: number;
  clip: Rect;
  scale: number;
  diagnostics: SnapshotDiagnostics;
  elapsedMs: number;
  warnings: string[];
}

function clampClip({ x, y, w, h }: Rect, width: number, height: number): Rect {
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
    throw new Error("Choose a capture area with finite coordinates and positive width and height.");
  }
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const right = Math.min(width, Math.ceil(x + w));
  const bottom = Math.min(height, Math.ceil(y + h));
  if (right <= left || bottom <= top) throw new Error("The capture area does not intersect the page.");
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function outputLimit(value: number | undefined, defaultValue: number) {
  if (value === undefined) return defaultValue;
  if (!Number.isFinite(value) || value < 1) throw new Error("Snapshot size limits must be positive.");
  return Math.min(4096, Math.floor(value));
}

/** Runs in Chromium after the isolated, script-free document is mounted. */
function measurePage({ width, height }: { width: number; height: number }) {
  const surface = document.querySelector<HTMLElement>("main > section.slide")!;
  const diagnostics: SnapshotDiagnostics = { overflows: [], lowContrast: [], outOfBounds: [] };
  const bounds: Array<{ id: string } & Rect> = [];
  const surfaceRect = surface.getBoundingClientRect();
  type Rgba = [number, number, number, number];
  const colors = new Map<string, Rgba>();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const rgb = (css: string): Rgba => {
    const cached = colors.get(css);
    if (cached) return cached;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    const value: Rgba = [r, g, b, a / 255];
    colors.set(css, value);
    return value;
  };
  const composite = (fg: Rgba, bg: Rgba): Rgba => [
    fg[0] * fg[3] + bg[0] * (1 - fg[3]),
    fg[1] * fg[3] + bg[1] * (1 - fg[3]),
    fg[2] * fg[3] + bg[2] * (1 - fg[3]), 1,
  ];
  const luminance = ([r, g, b]: Rgba) => {
    const lin = (value: number) => {
      const n = value / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const effectiveBackground = (text: Element, owner: HTMLElement, rect: DOMRect) => {
    const x = Math.max(0.5, Math.min(width - 0.5, rect.left + rect.width / 2));
    const y = Math.max(0.5, Math.min(height - 0.5, rect.top + rect.height / 2));
    const stack = document.elementsFromPoint(x, y);
    const at = stack.findIndex(node => node === owner || owner.contains(node));
    if (at < 0) return undefined;
    const layers = [...new Set([text, ...stack.slice(at)])];
    const colorsInFront: Rgba[] = [];
    let opaque: Rgba = [255, 255, 255, 1];
    for (const layer of layers) {
      if (layer !== surface && !surface.contains(layer)) continue;
      const style = getComputedStyle(layer);
      if (Number(style.opacity) === 0) continue;
      // Do not guess contrast against a photo, gradient, or arbitrary raster.
      if (style.backgroundImage !== "none" || /^(IMG|SVG|CANVAS|VIDEO)$/i.test(layer.tagName)) return undefined;
      const [r, g, b, a] = rgb(style.backgroundColor);
      const alpha = a * Number(style.opacity);
      if (alpha >= 1) { opaque = [r, g, b, 1]; break; }
      if (alpha > 0) colorsInFront.push([r, g, b, alpha]);
    }
    return colorsInFront.reduceRight((bg, fg) => composite(fg, bg), opaque);
  };

  for (const element of surface.querySelectorAll<HTMLElement>(":scope > [data-component-id]")) {
    const id = element.dataset.componentId!;
    const style = getComputedStyle(element);
    if (element.hidden || style.display === "none" || style.visibility === "hidden") continue;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const box = { id, x: rect.x - surfaceRect.x, y: rect.y - surfaceRect.y, w: rect.width, h: rect.height };
    bounds.push(box);
    if (box.x < -0.5 || box.y < -0.5 || box.x + box.w > width + 0.5 || box.y + box.h > height + 0.5) {
      diagnostics.outOfBounds.push(box);
    }
    if (Number(style.opacity) === 0) continue;
    const kind = element.dataset.component;
    const text = kind === "text" || kind === "input" ? element.firstElementChild
      : kind === "arrow" ? element.querySelector(".arrow-label") : undefined;
    if (!text) continue;
    const value = text instanceof HTMLTextAreaElement || text instanceof HTMLInputElement
      ? (text.type === "password" ? "" : text.value || text.placeholder) : text.textContent;
    const preview = (value ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
    if (!preview) continue;
    if (kind !== "arrow") {
      const isField = kind === "input";
      const scrollW = Math.max(text.scrollWidth, element.scrollWidth);
      const scrollH = Math.max(text.scrollHeight, element.scrollHeight);
      const clientW = isField ? text.clientWidth : element.clientWidth;
      const clientH = isField ? text.clientHeight : element.clientHeight;
      if (scrollH > clientH + 3 || scrollW > clientW + 3) {
        diagnostics.overflows.push({ id, scrollW, clientW, scrollH, clientH, preview });
      }
    }
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    let first = walker.nextNode();
    while (first && !first.textContent?.trim()) first = walker.nextNode();
    const colorNode = first?.parentElement ?? text;
    const bg = effectiveBackground(colorNode, element, rect);
    if (bg) {
      const textColor = getComputedStyle(colorNode).color;
      const fg = [...rgb(textColor)] as Rgba;
      fg[3] *= Number(style.opacity);
      const l1 = luminance(composite(fg, bg));
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 3) diagnostics.lowContrast.push({ id, textColor,
        bgColor: `rgb(${bg.slice(0, 3).map(Math.round).join(", ")})`, ratio: Math.round(ratio * 100) / 100, preview });
    }
  }
  return { diagnostics, bounds };
}

/** Render the supplied revision only; never reread or write a deck in this function. */
export async function renderCanvasSnapshot(deck: Deck, options: SnapshotOptions = {}): Promise<CanvasSnapshotResult> {
  const start = performance.now();
  const index = options.slideIndex ?? 0;
  const slide = deck.slides[index];
  if (!Number.isInteger(index) || !slide) throw new Error(`Page ${index + 1} does not exist.`);
  const { width, height } = slideSize(deck, slide);
  if (![width, height].every(Number.isFinite) || width > 32768 || height > 32768 || width * height > 64_000_000) {
    throw new Error("This page is too large to capture safely.");
  }
  const mode = options.mode ?? "full";
  let clip: Rect = { x: 0, y: 0, w: width, h: height };
  if (mode === "region") {
    if (!options.region) throw new Error("Choose an area of the page to capture.");
    clip = clampClip(options.region, width, height);
  }
  const componentIds = [...new Set(options.componentIds ?? [])];
  if (mode === "component" && !componentIds.length) throw new Error("Choose at least one layer to capture.");
  const padding = options.padding ?? 48;
  if (!Number.isFinite(padding) || padding < 0) throw new Error("Capture padding must be zero or more.");
  const maxWidth = outputLimit(options.maxWidth, 1024);
  const maxHeight = outputLimit(options.maxHeight, 1440);
  const deadline = options.timeoutMs ?? 5000;
  // Export synchronously, before waiting for a browser slot. The renderer may
  // normalize its fontCss argument, so give it a copy rather than the live deck.
  const html = deckToHtml({ ...deck, slides: [slide] });
  const needsInter = slide.components.some(c => /\bInter\b/i.test(c.fontFamily ?? "Inter") &&
    (c.type === "text" || c.type === "input" || c.type === "arrow" || Boolean(c.controlMeta)));
  const customFonts = (deck.customFontUrls ?? []).filter(isAllowedFontUrl);

  return withBrowserContext(async ({ page, warnings }) => {
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    // tsx/esbuild adds __name to functions with inferred names. Puppeteer
    // sends their bodies without module helpers; naming is irrelevant here.
    await page.evaluate(() => { Reflect.set(globalThis, "__name", (value: unknown) => value); });
    const fontWaitExpired = await page.evaluate(async ({ html, customFonts, needsInter, fontMs }) => {
      // The parsed document is inert; the export's presentation program is
      // never attached. The context additionally enforces a script-free CSP
      // and guarded resource interception before any content is parsed.
      const parsed = new DOMParser().parseFromString(html, "text/html");
      const slide = parsed.querySelector<HTMLElement>("main.deck > section.slide")!;
      slide.querySelectorAll("script, iframe, object, embed, base, meta, link, template").forEach(el => el.remove());
      for (const el of [slide, ...slide.querySelectorAll("*")]) {
        for (const { name } of [...el.attributes]) {
          if (/^on/i.test(name) || name === "srcdoc" || name === "autofocus") el.removeAttribute(name);
        }
      }
      for (const el of slide.querySelectorAll<HTMLElement>(":scope > [data-component][data-id]")) {
        el.dataset.componentId = el.dataset.id;
      }
      const assets: Promise<void>[] = [];
      const mountStyles = (node: HTMLStyleElement | HTMLLinkElement, wait: boolean) => {
        if (wait) assets.push(new Promise(resolve => {
          node.addEventListener("load", () => resolve(), { once: true });
          node.addEventListener("error", () => resolve(), { once: true });
        }));
        document.head.append(node);
      };
      for (const css of parsed.head.querySelectorAll<HTMLStyleElement>(":scope > style")) {
        mountStyles(css, /@import\b/i.test(css.textContent ?? ""));
      }
      const fontUrls = new Set(customFonts);
      if (needsInter) for (const link of parsed.head.querySelectorAll<HTMLLinkElement>(":scope > link[rel=stylesheet]")) {
        fontUrls.add(link.href);
      }
      for (const url of fontUrls) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = url;
        mountStyles(link, true);
      }
      const restyle = document.createElement("style");
      restyle.textContent = `html,body{background:#fff;margin:0;overflow:hidden}
        main.snapshot{position:relative;margin:0;padding:0}
        main.snapshot>section.slide{display:block;position:relative;inset:auto;transform:none;box-shadow:none;margin:0}
        *,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}`;
      document.head.append(restyle);
      const main = document.createElement("main");
      main.className = "snapshot";
      main.append(slide);
      document.body.replaceChildren(main);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          (async () => {
            await Promise.all(assets);
            // Force layout so document.fonts.ready includes faces used by this page.
            slide.getBoundingClientRect();
            await Promise.all([document.fonts.ready,
              ...Array.from(slide.querySelectorAll("img"), image => image.decode().catch(() => {}))]);
            return false;
          })(),
          new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), fontMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }, { html, customFonts, needsInter, fontMs: Math.min(FONT_DEADLINE_MS + 50, Math.max(1, deadline / 2)) });
    if (fontWaitExpired) warnings.add("Some page assets were still loading when the image was captured.");
    const { diagnostics, bounds } = await page.evaluate(measurePage, { width, height });
    if (mode === "component") {
      const byId = new Map(bounds.map(box => [box.id, box]));
      const found = componentIds.flatMap(id => byId.get(id) ?? []);
      const missing = componentIds.filter(id => !byId.has(id));
      if (!found.length) throw new Error(`None of the requested layers are visible on this page: ${missing.join(", ")}.`);
      if (missing.length) warnings.add(`Layers not visible on this page: ${missing.join(", ")}.`);
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const box of found) {
        left = Math.min(left, box.x); top = Math.min(top, box.y);
        right = Math.max(right, box.x + box.w); bottom = Math.max(bottom, box.y + box.h);
      }
      clip = clampClip({ x: left - padding, y: top - padding, w: right - left + 2 * padding,
        h: bottom - top + 2 * padding }, width, height);
    }
    const scale = Math.min(1, maxWidth / clip.w, maxHeight / clip.h);
    const png = Buffer.from(await page.screenshot({ type: "png", captureBeyondViewport: true,
      clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale } }));
    return { pngBase64: png.toString("base64"), mimeType: "image/png" as const, width: png.readUInt32BE(16),
      height: png.readUInt32BE(20), byteLength: png.length, clip, scale, diagnostics,
      elapsedMs: performance.now() - start, warnings: [...warnings] };
  }, { timeoutMs: deadline, queueTimeoutMs: deadline });
}
