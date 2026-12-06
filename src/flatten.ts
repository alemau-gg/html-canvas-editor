import { colorAlpha, cssColorValue, isTransparent, parseBorder } from "./color.ts";
import type { AnimationEffect, BorderStyle, Deck, LayerAnimation, Slide, SlideComponent } from "./types.ts";
import {
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  clampComponent,
  emptyDeck,
  emptySlide,
  uid,
} from "./types.ts";

function ownText(el: Element): string {
  return [...el.childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent?.replace(/\s+/g, " ").trim() ?? "")
    .filter(Boolean)
    .join(" ")
    .trim();
}

function visibleText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

/**
 * The element's text with its hard line breaks kept: `<br>` becomes a
 * newline, and so do newlines in the source when `white-space` preserves
 * them. The editor renders text `pre-wrap`, so a two-line heading stays two
 * lines instead of reflowing.
 */
function textWithBreaks(el: Element, style: CSSStyleDeclaration): string {
  const preserveNewlines = /^pre/.test(style.whiteSpace);
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
    } else if (node instanceof Element) {
      if (node.tagName === "BR") parts.push("\n");
      else node.childNodes.forEach(walk);
    }
  };
  el.childNodes.forEach(walk);
  return parts
    .join("")
    .split("\n")
    .map((line) => (preserveNewlines ? line : line.replace(/\s+/g, " ")).trim())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/**
 * Union of the line boxes the element's text occupies. With `ownOnly`, just
 * its direct text nodes (the lines around inline children are left out).
 */
function ownTextRect(el: Element, ownOnly: boolean): DOMRect | null {
  const nodes = ownOnly
    ? [...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
    : [el];
  let union: DOMRect | null = null;
  for (const node of nodes) {
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      union = union
        ? new DOMRect(
            Math.min(union.x, rect.x),
            Math.min(union.y, rect.y),
            Math.max(union.right, rect.right) - Math.min(union.x, rect.x),
            Math.max(union.bottom, rect.bottom) - Math.min(union.y, rect.y),
          )
        : DOMRect.fromRect(rect);
    }
  }
  return union;
}

/**
 * An inline run's text, one piece per rendered line, each with the box of its
 * words. A wrapped `<span>`'s own box covers every line it touches, so one
 * layer made from it re-wraps inside the wrong box and lands on its neighbours.
 */
function inlineLines(el: Element): { text: string; rect: DOMRect }[] {
  const lines: { text: string; rect: DOMRect }[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const rect = range.getBoundingClientRect();
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      const line = lines[lines.length - 1];
      if (line && Math.abs(rect.top - line.rect.top) < rect.height / 2) {
        line.text += ` ${word[0]}`;
        const left = Math.min(line.rect.left, rect.left);
        const top = Math.min(line.rect.top, rect.top);
        line.rect = new DOMRect(left, top, Math.max(line.rect.right, rect.right) - left, Math.max(line.rect.bottom, rect.bottom) - top);
      } else {
        lines.push({ text: word[0], rect: DOMRect.fromRect(rect) });
      }
    }
  }
  return lines;
}

function layerName(text: string): string {
  const flat = text.replace(/\s*\n\s*/g, " ");
  return flat.length > 28 ? `${flat.slice(0, 27)}…` : flat;
}

/** A leaf inline child that only carries text and inherits its parent's type. */
function isPlainInline(child: Element, parent: CSSStyleDeclaration): boolean {
  if (child.tagName === "BR" || child.tagName === "WBR") return true;
  if (child.children.length) return false;
  if (!["SPAN", "B", "STRONG", "I", "EM", "MARK", "SMALL"].includes(child.tagName)) return false;
  const style = getComputedStyle(child);
  if (!style.display.startsWith("inline")) return false;
  return (
    style.color === parent.color &&
    style.fontSize === parent.fontSize &&
    style.fontWeight === parent.fontWeight &&
    style.fontFamily === parent.fontFamily &&
    style.fontStyle === parent.fontStyle &&
    isTransparent(style.backgroundColor)
  );
}

function urlFromCss(value: string): string {
  const match = value.match(/url\((['"]?)(.*?)\1\)/i);
  return match?.[2] ?? "";
}

function isGradient(value: string): boolean {
  return /gradient\(/i.test(value);
}

/**
 * The CSS `background` an element paints with: gradient image if any,
 * otherwise its colour (alpha preserved). Empty when it paints nothing.
 */
function paintedBackground(style: CSSStyleDeclaration): string {
  const image = style.backgroundImage;
  if (image && image !== "none" && isGradient(image)) {
    const color = isTransparent(style.backgroundColor) ? "" : ` ${cssColorValue(style.backgroundColor)}`;
    return `${image}${color}`;
  }
  if (!isTransparent(style.backgroundColor)) return cssColorValue(style.backgroundColor);
  return "";
}

/**
 * Serialise an inline <svg> with its computed colour, fill and stroke baked in
 * (they normally come from CSS/`currentColor`, which a data URI cannot see).
 */
function svgToDataUri(el: SVGSVGElement, style: CSSStyleDeclaration, rect: DOMRect): string {
  const clone = el.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(Math.round(rect.width)));
  clone.setAttribute("height", String(Math.round(rect.height)));
  if (!clone.getAttribute("viewBox")) clone.setAttribute("viewBox", `0 0 ${rect.width} ${rect.height}`);
  clone.removeAttribute("class");
  clone.setAttribute("color", style.color);
  if (!clone.hasAttribute("fill") && style.fill) clone.setAttribute("fill", style.fill);
  if (!clone.hasAttribute("stroke") && style.stroke && style.stroke !== "none") clone.setAttribute("stroke", style.stroke);
  if (!clone.hasAttribute("stroke-width") && style.strokeWidth) clone.setAttribute("stroke-width", style.strokeWidth);
  // Class-styled children lose their CSS in the data URI; bake computed paint in.
  const originals = el.querySelectorAll<SVGElement>("*");
  clone.querySelectorAll<SVGElement>("*").forEach((node, index) => {
    const source = originals[index];
    if (!source || node.tagName === "title" || node.tagName === "desc") return;
    node.removeAttribute("class");
    const computed = getComputedStyle(source);
    for (const prop of ["fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity"] as const) {
      const value = computed.getPropertyValue(prop);
      if (value && !node.hasAttribute(prop)) node.setAttribute(prop, value);
    }
  });
  const markup = new XMLSerializer().serializeToString(clone).replaceAll("currentColor", style.color);
  if (markup.length > 200_000) return "";
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
}

function mapRect(
  rect: DOMRect,
  root: DOMRect,
  scaleX: number,
  scaleY: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: (rect.left - root.left) * scaleX,
    y: (rect.top - root.top) * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  };
}

function measureNaturalBounds(root: Element, rootRect: DOMRect): { width: number; height: number } {
  const htmlEl = root as HTMLElement;
  let maxRight = Math.max(rootRect.width, htmlEl.scrollWidth || 0);
  let maxBottom = Math.max(rootRect.height, htmlEl.scrollHeight || 0);
  root.querySelectorAll("*").forEach((el) => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return;
    const r = el.getBoundingClientRect();
    if (r.width > 0.5 && r.height > 0.5) {
      maxRight = Math.max(maxRight, r.right - rootRect.left);
      maxBottom = Math.max(maxBottom, r.bottom - rootRect.top);
    }
  });
  return {
    width: Math.max(320, Math.round(maxRight || SLIDE_WIDTH)),
    height: Math.max(200, Math.round(maxBottom || SLIDE_HEIGHT)),
  };
}

function flattenSlideEl(root: Element, index: number, isSlideDeck = true): Slide {
  const slide = emptySlide(`Slide ${index + 1}`);
  revealBuildSteps(root);
  const rootRect = root.getBoundingClientRect();
  const natural = measureNaturalBounds(root, rootRect);
  const scaleX = isSlideDeck ? SLIDE_WIDTH / Math.max(rootRect.width, 1) : 1;
  const scaleY = isSlideDeck ? SLIDE_HEIGHT / Math.max(rootRect.height, 1) : 1;
  const scale = scaleX;
  if (!isSlideDeck) {
    slide.width = natural.width;
    slide.height = natural.height;
  } else if (natural.height > rootRect.height * 1.15 && rootRect.height > 0) {
    slide.width = SLIDE_WIDTH;
    slide.height = Math.round(natural.height * scaleX);
  }
  const rootStyle = getComputedStyle(root);
  const rootBackground = paintedBackground(rootStyle);
  if (rootBackground) slide.background = rootBackground;
  // A translucent slide root shows the page behind it; bake that in.
  if (rootBackground && colorAlpha(rootStyle.backgroundColor) < 1 && !isGradient(rootBackground)) {
    const behind = root.parentElement ? paintedBackground(getComputedStyle(root.parentElement)) : "";
    if (behind) slide.background = `linear-gradient(${rootBackground}, ${rootBackground}) ${behind}`;
  }

  const steps = collectSteps(root);
  // Every layer made from the element being visited carries its entrance.
  let animation: LayerAnimation | undefined;
  const add = (component: SlideComponent) => {
    const boxed = clampComponent(animation ? { ...component, animation } : component);
    if (boxed.width < 8 || boxed.height < 4) return;
    slide.components.push(boxed);
  };

  const visit = (el: Element, inheritedOpacity: number) => {
    const style = getComputedStyle(el);
    const ownOpacity = Number.parseFloat(style.opacity);
    const opacity = inheritedOpacity * (Number.isFinite(ownOpacity) ? ownOpacity : 1);
    if (style.display === "none" || style.visibility === "hidden" || opacity <= 0.01) {
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 2) return;
    const box = mapRect(rect, rootRect, scaleX, scaleY);
    const round = (value: number) => Math.round(value * 100) / 100;
    animation = detectAnimation(el, root, steps);

    if (el instanceof HTMLImageElement && el.src) {
      add({
        id: uid("image"),
        type: "image",
        name: el.alt || "Image",
        ...box,
        opacity: round(opacity),
        src: el.src,
        objectFit: (style.objectFit as SlideComponent["objectFit"]) || "cover",
      });
      return;
    }

    // Inline icons/illustrations become image layers; text inside is skipped.
    if (el instanceof SVGSVGElement) {
      const src = svgToDataUri(el, style, rect);
      if (src) {
        add({
          id: uid("image"),
          type: "image",
          name: el.getAttribute("aria-label") || el.querySelector("title")?.textContent?.trim() || "Icon",
          ...box,
          opacity: round(opacity),
          src,
          objectFit: "contain",
        });
      }
      return;
    }

    const bgImage = urlFromCss(style.backgroundImage);
    const background = paintedBackground(style);
    if (bgImage) {
      add({
        id: uid("image"),
        type: "image",
        name: "Background image",
        ...box,
        opacity: round(opacity),
        src: bgImage,
        objectFit: style.backgroundSize === "contain" ? "contain" : "cover",
      });
    } else if (
      el !== root &&
      ((background && background !== slide.background) ||
        (style.borderStyle && style.borderStyle !== "none" && Number.parseFloat(style.borderWidth) > 0 && !isTransparent(style.borderColor)) ||
        (style.boxShadow && style.boxShadow !== "none"))
    ) {
      const hasBorder =
        Boolean(style.borderStyle && style.borderStyle !== "none") &&
        Number.parseFloat(style.borderWidth) > 0 &&
        !isTransparent(style.borderColor);
      const bWidth = hasBorder ? round((Number.parseFloat(style.borderWidth) || 0) * scale) : undefined;
      const bStyle = hasBorder ? ((style.borderStyle as BorderStyle) || "solid") : undefined;
      const bColor = hasBorder ? cssColorValue(style.borderColor) : undefined;
      const borderStr = hasBorder ? `${bWidth}px ${bStyle} ${bColor}` : undefined;
      add({
        id: uid("container"),
        type: "container",
        name: el.getAttribute("data-slot") || (typeof el.className === "string" && el.className.split(/\s+/)[0]) || el.tagName.toLowerCase() || "Frame",
        ...box,
        opacity: round(opacity),
        background: background || "transparent",
        borderRadius: round((Number.parseFloat(style.borderRadius) || 0) * scale),
        border: borderStr,
        borderWidth: bWidth,
        borderStyle: bStyle,
        borderColor: bColor,
        boxShadow: style.boxShadow && style.boxShadow !== "none" ? style.boxShadow : undefined,
      });
    }

    let children = [...el.children];
    // Word-by-word reveal markup (`<h1><span>Make</span> <span>AI</span>…`)
    // is one heading: keep it as one layer so wrapping and order survive.
    // Spans styled differently (an accent word) stay their own layer.
    if (children.length && children.every((child) => isPlainInline(child, style))) children = [];
    // Bake text-transform in: the editor renders the string as-is, and case
    // changes the width, so it must be measured and rendered the same way.
    const withCase = (value: string) =>
      style.textTransform === "uppercase"
        ? value.toUpperCase()
        : style.textTransform === "lowercase"
          ? value.toLowerCase()
          : value;
    const text = withCase(children.length === 0 ? textWithBreaks(el, style) : ownText(el));
    if (text) {
      const letterSpacing = Number.parseFloat(style.letterSpacing) * scale;
      const padding = Math.min(
        Number.parseFloat(style.paddingTop) || 0,
        Number.parseFloat(style.paddingLeft) || 0,
      );
      // Where the text actually sits. Mixed content (`<b>Lead</b><br>body…`)
      // puts the element's own text below its inline children, so the layer
      // takes the lines it occupies rather than the whole element; a
      // shrink-to-fit heading gets a hair of slack so the same font at the
      // same size never wraps one word onto a line that gets clipped.
      const textRect = ownTextRect(el, children.length > 0);
      const textBox = { ...box };
      if (textRect && children.length > 0) {
        const lines = mapRect(textRect, rootRect, scaleX, scaleY);
        // The layer's padding is applied on render too; keep the text where it was.
        textBox.y = lines.y - padding * scale;
        textBox.height = lines.height + 2 * padding * scale;
      }
      if (textRect && textRect.width >= rect.width - 1) textBox.width = Math.ceil(textBox.width) + 2;
      const fontSize = Math.max(8, round((Number.parseFloat(style.fontSize) || 24) * scale));
      const layer: SlideComponent = {
        id: uid("text"),
        type: "text",
        // Layer list shows this; the text itself beats "div"/"span".
        name: el.getAttribute("data-slot") || layerName(text),
        ...textBox,
        opacity: round(opacity),
        text,
        // Not rounded to whole pixels: 63.99 → 64 is enough to push a full
        // line over its measured width.
        fontSize,
        fontWeight: Number.parseInt(style.fontWeight, 10) || 400,
        fontFamily: style.fontFamily,
        fontStyle: style.fontStyle === "italic" || style.fontStyle === "oblique" ? "italic" : undefined,
        textDecoration: (style.textDecorationLine || style.textDecoration || "").includes("underline")
          ? "underline"
          : (style.textDecorationLine || style.textDecoration || "").includes("line-through")
            ? "line-through"
            : undefined,
        color: cssColorValue(style.color),
        textAlign: (style.textAlign as SlideComponent["textAlign"]) || "left",
        lineHeight: Number.parseFloat(style.lineHeight) / Math.max(Number.parseFloat(style.fontSize) || 24, 1) || 1.2,
        letterSpacing: Number.isFinite(letterSpacing) && letterSpacing !== 0 ? round(letterSpacing) : undefined,
        // Text measured from a padded box (card, pill) keeps its inset.
        padding: padding > 0 ? round(padding * scale) : undefined,
      };
      const wrapped = children.length === 0 && style.display === "inline" && el.getClientRects().length > 1;
      const lines = wrapped ? inlineLines(el) : [];
      if (lines.length > 1) {
        // Left-aligned at each line's own position, with slack so the same
        // words never wrap again.
        for (const line of lines) {
          const lineText = withCase(line.text);
          const lineBox = mapRect(line.rect, rootRect, scaleX, scaleY);
          add({
            ...layer,
            id: uid("text"),
            name: layerName(lineText),
            ...lineBox,
            width: Math.ceil(lineBox.width + fontSize / 2),
            text: lineText,
            textAlign: "left",
            padding: undefined,
          });
        }
      } else {
        add(layer);
      }
    }

    for (const child of children) visit(child, opacity);
  };

  const rootOpacity = Number.parseFloat(rootStyle.opacity);
  for (const child of [...root.children]) visit(child, Number.isFinite(rootOpacity) && rootOpacity > 0 ? 1 : 1);
  if (!slide.components.length) {
    const fallback = visibleText(root);
    if (fallback) {
      slide.components.push(
        clampComponent({
          id: uid("text"),
          type: "text",
          name: "Text",
          x: 80,
          y: 80,
          width: 1760,
          height: 200,
          opacity: 1,
          text: fallback,
          fontSize: 36,
          fontWeight: 500,
          fontFamily: "Inter, system-ui, sans-serif",
          color: "#111827",
          textAlign: "left",
          lineHeight: 1.25,
        }),
      );
    }
  }
  return slide;
}

const SLIDE_SELECTOR =
  ".slide, section.slide, [data-slide], section[class*='slide'], div[class*='slide-'], div[class*='-slide']";
const CHROME_SELECTOR =
  "nav, header.controls, .controls, .nav, .navigation, .progress, .progress-bar, .toolbar, .pagination, button";
/** Slide overview rails, minimaps, thumbnails: copies of slides that are not slides. */
const THUMB_ANCESTOR =
  "aside, nav, .rail, .sidebar, .sidenav, .overview, .thumbs, .thumbnails, .minimap, [class*='thumb'], [class*='overview'], [class*='preview'], [class*='minimap'], [class*='mini-'], [class*='-mini']";
/**
 * Decks reveal content with classes their script toggles. Scripts do not run
 * in the import, so give every slide the usual "current" markers up front.
 */
const STATE_CLASSES = [
  "active",
  "is-active",
  "current",
  "is-current",
  "visible",
  "is-visible",
  "show",
  "shown",
  "in-view",
  "revealed",
  "is-revealed",
  "animate",
  "animated",
  "loaded",
  "ready",
];
const PAGE_STATE_CLASSES = ["js", "loaded", "is-loaded", "ready", "is-ready", "fonts-loaded"];

/** Build steps inside a slide (reveal.js fragments, AOS, hand-rolled data-step). */
const FRAGMENT_SELECTOR = [
  ".fragment",
  ".frag",
  ".step",
  ".build",
  ".reveal",
  ".appear",
  ".fade",
  ".fade-in",
  ".fade-up",
  ".slide-in",
  ".slide-up",
  ".anim",
  ".animate",
  ".animated",
  "[data-step]",
  "[data-reveal]",
  "[data-animate]",
  "[data-animation]",
  "[data-aos]",
  "[data-fragment]",
  "[data-build]",
  "[data-delay]",
].join(", ");
const FRAGMENT_STATE_CLASSES = [...STATE_CLASSES, "on", "aos-animate", "fragment-visible", "current-fragment", "past"];

/**
 * A transform an element parks at before it animates in (offset, shrink).
 * Layout transforms — centring with translate(-50%, -50%), rotation, skew —
 * are left alone so revealing does not move things that were placed on
 * purpose.
 */
function isEntranceTransform(value: string): boolean {
  if (!value || value === "none") return false;
  const match = value.match(/^matrix\(([^)]+)\)$/);
  if (!match) return /^matrix3d\(/.test(value);
  const [a, b, c, d, tx, ty] = match[1]!.split(",").map(Number) as [number, number, number, number, number, number];
  const noRotation = Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6;
  const gentleScale = a > 0.4 && a < 1.6 && d > 0.4 && d < 1.6;
  return noRotation && gentleScale && Math.hypot(tx, ty) <= 400;
}

/**
 * Show the slide's final state. The deck's script would reveal build steps
 * one click at a time; without it they sit invisible at their start state.
 * First give known fragment markup its "shown" classes, then treat anything
 * still laid out but invisible as an unfired step and reveal it in place.
 * `display: none` is left alone: that is real hiding, not a pending step.
 */
function revealBuildSteps(root: Element) {
  root.querySelectorAll(FRAGMENT_SELECTOR).forEach((el) => {
    el.classList.add(...FRAGMENT_STATE_CLASSES);
    el.removeAttribute("hidden");
    if (el.getAttribute("aria-hidden") === "true") el.setAttribute("aria-hidden", "false");
  });
  finishMotion(root);
  root.querySelectorAll<HTMLElement>("*").forEach((el) => {
    const style = getComputedStyle(el);
    if (style.display === "none") return;
    const invisible = Number.parseFloat(style.opacity) < 0.05 || style.visibility === "hidden";
    if (!invisible) return;
    const inline = el.style;
    inline.setProperty("opacity", "1", "important");
    inline.setProperty("visibility", "visible", "important");
    inline.setProperty("clip-path", "none", "important");
    inline.setProperty("filter", "none", "important");
    // Undo the offset only for elements that were hidden: a visible element
    // with a small translate is placed there on purpose.
    if (isEntranceTransform(style.transform)) inline.setProperty("transform", "none", "important");
  });
  finishMotion(root);
}

/**
 * Jump every running transition and animation to its end. FREEZE_CSS only
 * wins against plain rules: a deck's own `transition: … !important` that is
 * more specific still runs, and measuring then catches it at opacity 0.
 */
function finishMotion(root: Element) {
  for (const animation of root.getAnimations({ subtree: true })) {
    try {
      animation.finish();
    } catch {
      // Infinite animations cannot finish; they are not entrances.
    }
  }
}

/** Slides in "presentation mode" decks are hidden until active; show them all. */
function forceVisible(el: Element) {
  el.classList.add(...STATE_CLASSES);
  el.removeAttribute("hidden");
  el.removeAttribute("inert");
  if (el.getAttribute("aria-hidden") === "true") el.setAttribute("aria-hidden", "false");
  const style = (el as HTMLElement).style;
  style.display = getComputedStyle(el).display === "none" ? "block" : style.display;
  style.visibility = "visible";
  style.opacity = "1";
  style.transform = "none";
  style.transition = "none";
  style.animation = "none";
  style.position = style.position === "fixed" || style.position === "absolute" ? "relative" : style.position;
  style.left = style.top = "auto";
}

function isSlideSized(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width >= 480 && rect.height >= 200;
}

function isWidescreen(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  const aspect = rect.width / Math.max(rect.height, 1);
  return aspect > 1.5 && aspect < 2.1;
}

function hasExplicitSlides(scope: ParentNode & { children: HTMLCollection }): boolean {
  const matches = [...scope.querySelectorAll(SLIDE_SELECTOR)].filter(
    (el) => !el.matches(CHROME_SELECTOR) && !el.closest(CHROME_SELECTOR) && !el.closest(THUMB_ANCESTOR),
  );
  if (matches.length > 0) return true;
  const children = [...scope.children].filter(
    (el) =>
      !["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(el.tagName) &&
      !el.matches(CHROME_SELECTOR) &&
      !el.matches(THUMB_ANCESTOR),
  );
  const widescreen = children.filter((el) => isSlideSized(el) && isWidescreen(el));
  return widescreen.length >= 2;
}

function collectSlideRoots(scope: ParentNode & { children: HTMLCollection }): Element[] {
  const matches = [...scope.querySelectorAll(SLIDE_SELECTOR)].filter(
    (el) => !el.matches(CHROME_SELECTOR) && !el.closest(CHROME_SELECTOR) && !el.closest(THUMB_ANCESTOR),
  );
  // Outermost matches only: a `.slide` wrapper often contains `.slide-content`.
  const outermost = matches.filter((el) => !matches.some((other) => other !== el && other.contains(el)));
  if (outermost.length) {
    outermost.forEach(forceVisible);
    // Geometry decides between real slides and same-class thumbnails: a slide
    // is big and roughly 16:9. Fall back gently when a deck sizes oddly.
    const sized = outermost.filter(isSlideSized);
    const widescreen = sized.filter(isWidescreen);
    return widescreen.length ? widescreen : sized.length ? sized : outermost;
  }
  const children = [...scope.children].filter(
    (el) =>
      !["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(el.tagName) &&
      !el.matches(CHROME_SELECTOR) &&
      !el.matches(THUMB_ANCESTOR),
  );
  children.forEach(forceVisible);
  // Drop zero-size leftovers (empty wrappers, hidden helpers).
  const sized = children.filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width >= 64 && rect.height >= 36;
  });
  if (sized.length) return sized;
  return [scope as unknown as Element];
}

function settle(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 80)));
}

/**
 * Decks built for presenting animate their content in (staggered fade-ups,
 * slide-ins). Measuring mid-flight yields faint, displaced layers, so every
 * animation jumps to its final keyframe and transitions are off.
 */
const FREEZE_CSS =
  "*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-fill-mode:forwards!important;transition:none!important;scroll-behavior:auto!important}";

/* ---------------------------------------------------------------------------
 * Animation preservation
 *
 * Before anything is frozen or revealed, every element's *start* state is
 * recorded: opacity, transform, and the declared animation/transition timing.
 * Once layers are measured in their final state, the difference tells us the
 * entrance effect (parked 30px below and invisible → fade-up, 200ms delay),
 * which is stored on the layer and re-emitted on export.
 * ------------------------------------------------------------------------- */

type StartState = {
  opacity: number;
  hidden: boolean;
  tx: number;
  ty: number;
  scale: number;
  animationName: string;
  animationDuration: number;
  animationDelay: number;
  transitionDuration: number;
  transitionDelay: number;
};

const startStates = new WeakMap<Element, StartState>();

/** Click-revealed build steps (as opposed to on-load entrances). */
const STEP_SELECTOR = ".fragment, .frag, .step, [data-step], [data-fragment], [data-fragment-index], [data-build]";

/** First time in a comma list, in ms ("0.6s, 0.2s" → 600). */
function msOf(value: string): number {
  const first = value.split(",")[0]?.trim() ?? "";
  const number = Number.parseFloat(first);
  if (!Number.isFinite(number)) return 0;
  return first.endsWith("ms") ? number : number * 1000;
}

function parseTransform(value: string): { tx: number; ty: number; scale: number } {
  const match = value.match(/^matrix\(([^)]+)\)$/);
  if (!match) {
    const m3 = value.match(/^matrix3d\(([^)]+)\)$/);
    if (!m3) return { tx: 0, ty: 0, scale: 1 };
    const v = m3[1]!.split(",").map(Number);
    return { tx: v[12] ?? 0, ty: v[13] ?? 0, scale: v[0] ?? 1 };
  }
  const [a, , , d, tx, ty] = match[1]!.split(",").map(Number) as [number, number, number, number, number, number];
  return { tx, ty, scale: (a + d) / 2 };
}

/** Record the pre-animation state of everything under `scope`. */
function captureStartStates(scope: ParentNode) {
  scope.querySelectorAll("*").forEach((el) => {
    const style = getComputedStyle(el);
    const opacity = Number.parseFloat(style.opacity);
    startStates.set(el, {
      opacity: Number.isFinite(opacity) ? opacity : 1,
      hidden: style.visibility === "hidden",
      ...parseTransform(style.transform),
      animationName: style.animationName,
      animationDuration: msOf(style.animationDuration),
      animationDelay: msOf(style.animationDelay),
      transitionDuration: msOf(style.transitionDuration),
      transitionDelay: msOf(style.transitionDelay),
    });
  });
}

function effectFromName(name: string): AnimationEffect | undefined {
  const lower = name.toLowerCase();
  if (lower === "none" || !lower) return undefined;
  if (/up|rise|bottom/.test(lower)) return "fade-up";
  if (/down|top/.test(lower)) return "fade-down";
  if (/left/.test(lower)) return "fade-left";
  if (/right/.test(lower)) return "fade-right";
  if (/zoom|scale|pop|grow/.test(lower)) return "scale";
  if (/fade|in|appear|reveal|show|enter/.test(lower)) return "fade";
  return undefined;
}

function ownAnimation(el: Element): Omit<LayerAnimation, "step"> | undefined {
  const start = startStates.get(el);
  if (!start) return undefined;
  const cssAnimation = start.animationName !== "none" && start.animationDuration > 0;
  const invisible = start.opacity < 0.05 || start.hidden;
  // Only something that starts hidden or declares an animation counts; a
  // visible element with a small translate is placed there on purpose.
  if (!cssAnimation && !invisible) return undefined;
  const offset = Math.hypot(start.tx, start.ty) > 2;
  const shrunk = Math.abs(start.scale - 1) > 0.02;
  let effect: AnimationEffect | undefined;
  if (offset) {
    effect =
      Math.abs(start.ty) >= Math.abs(start.tx)
        ? start.ty > 0
          ? "fade-up"
          : "fade-down"
        : start.tx > 0
          ? "fade-left"
          : "fade-right";
  } else if (shrunk) {
    effect = "scale";
  } else if (invisible) {
    effect = "fade";
  } else {
    effect = effectFromName(start.animationName);
  }
  if (!effect) return undefined;
  const duration = cssAnimation ? start.animationDuration : start.transitionDuration || 600;
  const delay = cssAnimation ? start.animationDelay : start.transitionDelay;
  return {
    effect,
    delay: Math.max(0, Math.round(delay)),
    duration: Math.round(Math.min(Math.max(duration, 100), 3000)),
  };
}

/**
 * Animation for the layer made from `el`: its own, or the nearest animated
 * ancestor's (a fading card fades its text with it). Build-step order comes
 * from the same ancestor chain.
 */
function detectAnimation(el: Element, root: Element, steps: Map<Element, number>): LayerAnimation | undefined {
  for (let node: Element | null = el; node && node !== root; node = node.parentElement) {
    const own = ownAnimation(node);
    if (!own) continue;
    let step: number | undefined;
    for (let s: Element | null = node; s && s !== root; s = s.parentElement) {
      if (steps.has(s)) {
        step = steps.get(s);
        break;
      }
    }
    return step ? { ...own, step } : own;
  }
  return undefined;
}

function collectSteps(root: Element): Map<Element, number> {
  const steps = new Map<Element, number>();
  let order = 0;
  root.querySelectorAll(STEP_SELECTOR).forEach((el) => {
    const explicit = Number.parseInt(
      el.getAttribute("data-step") ?? el.getAttribute("data-fragment-index") ?? el.getAttribute("data-build") ?? "",
      10,
    );
    order += 1;
    steps.set(el, Number.isFinite(explicit) && explicit > 0 ? explicit : order);
  });
  return steps;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(resolve, ms))]);
}

/** Stylesheets, webfonts and images all move text around; wait for them. */
async function waitForAssets(scope: ParentNode, doc: Document): Promise<void> {
  const loaded = (el: Element, done: boolean) =>
    done
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          el.addEventListener("load", () => resolve(), { once: true });
          el.addEventListener("error", () => resolve(), { once: true });
        });
  await withTimeout(
    Promise.all([
      ...[...scope.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].map((link) => loaded(link, !!link.sheet)),
      ...[...scope.querySelectorAll("img")].map((img) => loaded(img, img.complete)),
    ]),
    2500,
  );
  // Fonts only start loading once text that uses them is laid out, and at this
  // point most slides are still `display:none` (only the active one shows), so
  // `fonts.ready` would resolve before the deck's webfont was even requested
  // and every hidden slide would be measured in the fallback font. Load each
  // declared face outright.
  await settle();
  await withTimeout(
    Promise.all([...doc.fonts].map((face) => face.load().catch(() => undefined))),
    4000,
  );
  await withTimeout(doc.fonts.ready, 2500);
  await settle();
}

/**
 * Slide masters add per-slide chrome at runtime: a `<template>` (footer with
 * deck title and page number) that a boot script clones into every slide.
 * Scripts do not run on import, so replay that here: clone each template's
 * root into slides that lack it and fill the title/page slots.
 */
function applySlideMasterTemplates(scope: ParentNode, docTitle: string) {
  const templates = [...scope.querySelectorAll("template")].filter((template) => {
    const id = `${template.id} ${template.className}`.toLowerCase();
    return /footer|master|chrome|header/.test(id) && template.content.firstElementChild;
  });
  if (!templates.length) return;
  const slides = [...scope.querySelectorAll<HTMLElement>(".slide, section[class*='slide']")].filter(
    (slide) => !slide.closest("template") && !slide.parentElement?.closest(".slide"),
  );
  slides.forEach((slide, index) => {
    const title = slide.dataset.presentationTitle ?? slide.dataset.deckTitle ?? slide.dataset.title ?? docTitle;
    for (const template of templates) {
      const master = template.content.firstElementChild!;
      const marker = master.classList[0];
      if (marker && slide.querySelector(`.${marker}`)) continue;
      const clone = master.cloneNode(true) as HTMLElement;
      (slide.querySelector(":scope > .frame") ?? slide).append(clone);
      clone.querySelectorAll<HTMLElement>("[class*='title']").forEach((el) => (el.textContent = title));
      clone
        .querySelectorAll<HTMLElement>("[class*='page'], [class*='number'], [class*='num']")
        .forEach((el) => (el.textContent = `P. ${String(index + 1).padStart(2, "0")}`));
    }
  });
}

const FONT_HOST =
  /fonts\.googleapis\.com|fonts\.bunny\.net|use\.typekit\.net|api\.fontshare\.com|fonts\.cdnfonts\.com|@fontsource|rsms\.me\/inter/i;

/**
 * The CSS the imported deck's typography depends on: webfont stylesheets and
 * `@font-face` rules. Everything else about the source layout is baked into
 * the flattened layers; this is the one part that has to travel with them.
 */
export function collectFontCss(doc: Document): string {
  const parts: string[] = [];
  doc.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
    const href = link.getAttribute("href") ?? "";
    if (FONT_HOST.test(href)) parts.push(`@import url("${href}");`);
  });
  doc.querySelectorAll("style").forEach((style) => {
    const css = style.textContent ?? "";
    for (const match of css.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)["']?\s*\)?[^;]*;/g)) {
      if (FONT_HOST.test(match[1] ?? "")) parts.push(match[0]);
    }
    for (const match of css.matchAll(/@font-face\s*\{[^}]*\}/g)) parts.push(match[0]);
  });
  return [...new Set(parts)].join("\n");
}

/**
 * Preferred path: a same-origin iframe gives true document semantics
 * (body styles, vw/vh against 1920×1080). Returns null when the host sandbox
 * makes the frame's document inaccessible.
 */
async function flattenViaIframe(html: string): Promise<Deck | null> {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin");
  iframe.style.cssText =
    "position:fixed;left:-10000px;top:0;width:1920px;height:1080px;border:0;opacity:0;pointer-events:none";
  document.body.append(iframe);
  try {
    await new Promise<void>((resolve) => {
      iframe.addEventListener("load", () => resolve(), { once: true });
      iframe.srcdoc = html;
    });
    let imported: Document | null = null;
    try {
      imported = iframe.contentDocument;
    } catch {
      imported = null;
    }
    if (!imported?.body) return null;
    applySlideMasterTemplates(imported.body, imported.title);
    captureStartStates(imported.body);
    const freeze = imported.createElement("style");
    freeze.textContent = FREEZE_CSS;
    imported.head.append(freeze);
    imported.body.classList.add(...PAGE_STATE_CLASSES);
    await waitForAssets(imported, imported);
    const explicitSlides = hasExplicitSlides(imported.body);
    const roots = explicitSlides ? collectSlideRoots(imported.body) : [imported.body];
    const deck = emptyDeck(imported.title || "Imported deck");
    deck.source = "user";
    deck.mode = explicitSlides ? "slide" : "free";
    deck.fontCss = collectFontCss(imported) || undefined;
    deck.slides = roots.map((root, index) => flattenSlideEl(root, index, explicitSlides));
    if (!explicitSlides && deck.slides[0]) {
      deck.width = deck.slides[0].width || SLIDE_WIDTH;
      deck.height = deck.slides[0].height || SLIDE_HEIGHT;
    }
    return deck;
  } finally {
    iframe.remove();
  }
}

/**
 * Scope `:root`/`html`/`body` selectors to the wrapper and pin viewport units
 * to 1920×1080. `:root` matters most: in a shadow tree it matches nothing, so
 * every `var(--…)` a deck defines there would silently fall back (white slide,
 * black text, no accents).
 */
function rewriteCss(css: string): string {
  return css
    .replace(/:root\b/g, ".__body")
    .replace(/(^|[\s,}>~+])(html|body)(?=[\s,{.:#[>~+])/g, "$1.__body")
    .replace(/(\d*\.?\d+)vw\b/g, (_, n: string) => `${(Number(n) * 19.2).toFixed(2)}px`)
    .replace(/(\d*\.?\d+)vh\b/g, (_, n: string) => `${(Number(n) * 10.8).toFixed(2)}px`);
}

/** `rem` resolves against the page, not the wrapper; pin it to the deck's root size. */
function rewriteRem(css: string, rootPx: number): string {
  return css.replace(/(\d*\.?\d+)rem\b/g, (_, n: string) => `${(Number(n) * rootPx).toFixed(2)}px`);
}

/**
 * Fallback used inside MCP host sandboxes (no allow-same-origin, so nested
 * frames are opaque). Renders the import inside a shadow root of this
 * document: styles stay scoped, layout and computed styles still work.
 */
async function flattenViaShadow(html: string): Promise<Deck> {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll("script, noscript, iframe").forEach((el) => el.remove());

  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;left:-20000px;top:0;width:1920px;height:1080px;overflow:visible;pointer-events:none;";
  document.body.append(host);
  try {
    const shadow = host.attachShadow({ mode: "open" });

    const reset = document.createElement("style");
    // The transform makes the wrapper the containing block for `position:
    // fixed` descendants (counters, logos), which would otherwise position
    // against the real viewport and land off-slide.
    reset.textContent =
      ":host{all:initial;display:block}.__body{position:relative;width:1920px;min-height:1080px;margin:0;transform:translateZ(0);font-family:Inter,system-ui,sans-serif}";
    shadow.append(reset);

    parsed.querySelectorAll('link[rel~="stylesheet"]').forEach((link) => {
      const clone = document.createElement("link");
      clone.rel = "stylesheet";
      clone.href = (link as HTMLLinkElement).href;
      shadow.append(clone);
    });
    // Webfonts are document-wide, and @import inside a shadow <style> is
    // ignored, so font CSS goes into the page head (and stays: the editor
    // renders the flattened text with these same fonts).
    const fontCss = collectFontCss(parsed);
    ensureFontStyles(fontCss);
    parsed.querySelectorAll("style").forEach((style) => {
      const clone = document.createElement("style");
      clone.textContent = rewriteCss(style.textContent ?? "");
      shadow.append(clone);
    });
    // The wrapper stands in for both <html> and <body>: theme switches live on
    // either (`<html data-theme="dark">`, `<body class="dark">`).
    const wrapper = document.createElement("div");
    const htmlEl = parsed.documentElement;
    wrapper.className = `__body ${htmlEl.className} ${parsed.body.className}`.trim();
    for (const attr of [...htmlEl.attributes, ...parsed.body.attributes]) {
      if (attr.name === "class" || attr.name === "style" || attr.name === "lang") continue;
      wrapper.setAttribute(attr.name, attr.value);
    }
    const inlineRoot = [htmlEl.getAttribute("style"), parsed.body.getAttribute("style")].filter(Boolean).join(";");
    if (inlineRoot) wrapper.setAttribute("style", rewriteCss(inlineRoot));
    wrapper.innerHTML = parsed.body.innerHTML;
    // Inline vw/vh on elements too.
    wrapper.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
      const inline = el.getAttribute("style") ?? "";
      if (/\d(vw|vh)\b/.test(inline)) el.setAttribute("style", rewriteCss(inline));
    });
    shadow.append(wrapper);

    // Decks that scale type with `html { font-size: … }` + rem: the wrapper now
    // carries the html rules, so its font-size is the intended root size.
    const rootPx = Number.parseFloat(getComputedStyle(wrapper).fontSize) || 16;
    if (Math.abs(rootPx - 16) > 0.05) {
      shadow.querySelectorAll("style").forEach((style) => {
        if (style.textContent?.includes("rem")) style.textContent = rewriteRem(style.textContent, rootPx);
      });
      wrapper.querySelectorAll<HTMLElement>("[style]").forEach((el) => {
        const inline = el.getAttribute("style") ?? "";
        if (/\drem\b/.test(inline)) el.setAttribute("style", rewriteRem(inline, rootPx));
      });
    }

    applySlideMasterTemplates(wrapper, parsed.title);
    // Start state first (what the deck looks like at t=0, nothing revealed),
    // then freeze time and flag the page as booted.
    captureStartStates(wrapper);
    const freeze = document.createElement("style");
    freeze.textContent = FREEZE_CSS;
    shadow.append(freeze);
    wrapper.classList.add(...PAGE_STATE_CLASSES);

    await waitForAssets(shadow, document);
    const explicitSlides = hasExplicitSlides(wrapper);
    const roots = explicitSlides ? collectSlideRoots(wrapper) : [wrapper];
    const deck = emptyDeck(parsed.title || "Imported deck");
    deck.source = "user";
    deck.mode = explicitSlides ? "slide" : "free";
    deck.fontCss = fontCss || undefined;
    deck.slides = roots.map((root, index) => flattenSlideEl(root, index, explicitSlides));
    if (!explicitSlides && deck.slides[0]) {
      deck.width = deck.slides[0].width || SLIDE_WIDTH;
      deck.height = deck.slides[0].height || SLIDE_HEIGHT;
    }
    return deck;
  } finally {
    host.remove();
  }
}

/**
 * Generics and stacks we never isolate. Custom webfonts (Bureau, …) get a
 * per-weight family name so a glyph missing from Medium cannot be borrowed
 * from Bold of the same family — that is what made "SIM cards" look bold
 * while neighbouring words stayed regular in subsetted deck fonts.
 */
const GENERIC_FONT =
  /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-sans-serif|ui-serif|ui-monospace|ui-rounded|emoji|math|fangsong|inherit|initial|unset|Arial|Helvetica|Times|Georgia|Inter)$/i;

function unquoteFamily(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function isIsolatedFamily(family: string): boolean {
  return /-\d{3}$/.test(family);
}

/** `Bureau` + 500 → `Bureau-500` (idempotent). */
export function isolatedFamilyName(family: string, weight: number): string {
  const name = unquoteFamily(family);
  if (!name || GENERIC_FONT.test(name) || isIsolatedFamily(name)) return name;
  const w = Number.isFinite(weight) ? Math.round(weight) : 400;
  return `${name}-${w}`;
}

/**
 * Rewrite each `@font-face` to its own family (`Name-400`, `Name-500`, …).
 * Idempotent: faces already renamed are left alone.
 */
export function isolateFontFacesByWeight(fontCss: string): string {
  if (!fontCss) return fontCss;
  return fontCss.replace(/@font-face\s*\{([\s\S]*?)\}/g, (full, body: string) => {
    const familyMatch = body.match(/font-family\s*:\s*([^;]+)/i);
    if (!familyMatch) return full;
    const family = unquoteFamily(familyMatch[1] ?? "");
    if (!family || GENERIC_FONT.test(family) || isIsolatedFamily(family)) return full;
    const weightMatch = body.match(/font-weight\s*:\s*(\d+)/i);
    const weight = Number(weightMatch?.[1] ?? 400);
    const isolated = isolatedFamilyName(family, weight);
    if (isolated === family) return full;
    const next = body.replace(
      /font-family\s*:\s*[^;]+/i,
      `font-family:${JSON.stringify(isolated)}`,
    );
    return `@font-face{${next}}`;
  });
}

/**
 * Point a text layer's stack at the weight-specific face produced by
 * `isolateFontFacesByWeight`, keeping the rest of the fallback stack.
 */
export function fontFamilyForWeight(
  fontFamily: string | undefined,
  weight: number | undefined,
): string | undefined {
  if (!fontFamily) return fontFamily;
  const parts = fontFamily.split(",").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return fontFamily;
  const primary = unquoteFamily(parts[0] ?? "");
  if (!primary || GENERIC_FONT.test(primary) || isIsolatedFamily(primary)) return fontFamily;
  const isolated = isolatedFamilyName(primary, weight ?? 400);
  const quoted = JSON.stringify(isolated);
  const rest = parts.slice(1);
  return rest.length ? `${quoted}, ${rest.join(", ")}` : `${quoted}, system-ui, sans-serif`;
}

/**
 * Stop subsetted multi-weight families from borrowing glyphs across weights.
 * Safe to call more than once.
 */
export function prepareDeckFonts(deck: Deck): void {
  if (deck.fontCss) deck.fontCss = isolateFontFacesByWeight(deck.fontCss);
  for (const slide of deck.slides) {
    for (const component of slide.components) {
      if (component.type !== "text") continue;
      component.fontFamily = fontFamilyForWeight(component.fontFamily, component.fontWeight);
    }
  }
}

/**
 * Make a deck's font CSS available in this document (idempotent). The editor
 * calls this for whatever deck it shows; the import calls it so measuring
 * and rendering use the same fonts.
 */
export function ensureFontStyles(fontCss: string | undefined) {
  const css = fontCss ?? "";
  let style = document.getElementById("deck-fonts") as HTMLStyleElement | null;
  if (!style) {
    if (!css) return;
    style = document.createElement("style");
    style.id = "deck-fonts";
    document.head.append(style);
  }
  if (style.textContent !== css) style.textContent = css;
}

export async function flattenHtmlDocument(html: string): Promise<Deck> {
  const viaIframe = await flattenViaIframe(html).catch(() => null);
  const deck = viaIframe ?? (await flattenViaShadow(html));
  prepareDeckFonts(deck);
  ensureFontStyles(deck.fontCss);
  if (!deck.slides.length) deck.slides = [emptySlide("Slide 1")];
  return deck;
}

export function needsFlatten(deck: Deck): boolean {
  return Boolean(deck.rawHtml) ||
    deck.slides.some(
      (slide) =>
        slide.components.length === 1 && slide.components[0]?.type === "html",
    );
}
