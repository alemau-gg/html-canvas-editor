import { resolveComponentBorder } from "./color.ts";
import { ANIMATION_KEYFRAMES } from "./html.ts";
import type { SlideComponent } from "./types.ts";

const SAFE_INLINE_TAGS = new Set([
  "STRONG",
  "B",
  "EM",
  "I",
  "U",
  "S",
  "MARK",
  "SMALL",
  "SUB",
  "SUP",
  "CODE",
  "A",
  "BR",
  "WBR",
  "SPAN",
]);

const SAFE_INLINE_STYLE_PROPS = new Set([
  "font-weight",
  "font-style",
  "font-size",
  "font-family",
  "color",
  "background",
  "background-color",
  "text-decoration",
  "text-decoration-line",
  "letter-spacing",
  "border-radius",
  "padding",
]);

function normalizeInlineComparableText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripInlineHtmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function sanitizeInlineStyleAttr(rawStyle: string): string {
  const kept: string[] = [];
  for (const part of rawStyle.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!SAFE_INLINE_STYLE_PROPS.has(prop)) continue;
    if (/url\s*\(|expression\s*\(|javascript:/i.test(val)) continue;
    kept.push(`${prop}:${val}`);
  }
  return kept.join(";");
}

function sanitizeInlineNode(node: Node, doc: Document): Node | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return doc.createTextNode(node.textContent ?? "");
  }
  if (!(node instanceof Element)) return null;
  const tag = node.tagName.toUpperCase();
  if (tag === "SCRIPT" || tag === "STYLE") return null;
  if (tag === "BR" || tag === "WBR") {
    return doc.createElement(tag.toLowerCase());
  }
  const frag = doc.createDocumentFragment();
  if ((tag === "DIV" || tag === "P") && node.previousSibling) {
    frag.append(doc.createElement("br"));
  }
  for (const child of [...node.childNodes]) {
    const cleanChild = sanitizeInlineNode(child, doc);
    if (cleanChild) frag.append(cleanChild);
  }
  if (!SAFE_INLINE_TAGS.has(tag)) {
    return frag;
  }
  const el = doc.createElement(tag.toLowerCase());
  const rawStyle = node.getAttribute("style");
  if (rawStyle) {
    const cleanStyle = sanitizeInlineStyleAttr(rawStyle);
    if (cleanStyle) el.setAttribute("style", cleanStyle);
  }
  if (tag === "A") {
    const href = node.getAttribute("href") ?? "";
    if (/^(https?:|mailto:|tel:|#|\/)/i.test(href.trim())) {
      el.setAttribute("href", href.trim());
    }
  }
  el.append(frag);
  return el;
}

export function sanitizeInlineHtmlFragment(rawHtml: string): string | undefined {
  if (!rawHtml || !/<[a-z]/i.test(rawHtml)) return undefined;
  const template = document.createElement("template");
  template.innerHTML = rawHtml;
  const holder = document.createElement("div");
  for (const child of [...template.content.childNodes]) {
    const clean = sanitizeInlineNode(child, document);
    if (clean) holder.append(clean);
  }
  const cleaned = holder.innerHTML.trim();
  return /<(strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(cleaned) ? cleaned : undefined;
}

function canRenderInlineHtml(component: SlideComponent): boolean {
  if (!component.html || !/<[a-z]/i.test(component.html)) return false;
  if (!component.text) return true;
  return (
    normalizeInlineComparableText(stripInlineHtmlToText(component.html)) ===
    normalizeInlineComparableText(component.text)
  );
}

/**
 * DOM for one layer, shared by the editor canvas and the presenter so a slide
 * looks the same in both. Styling comes from `.el` in editor.css.
 *
 * With `fillable` (presenter mode) an input field is a real textarea the
 * presenter types into; in the editor it is plain text like any other layer,
 * so it can be selected, moved and pre-filled without stealing the pointer.
 */
export function componentNode(component: SlideComponent, fillable = false): HTMLElement {
  const el = document.createElement("div");
  el.className = "el";
  el.dataset.id = component.id;
  el.dataset.type = component.type;
  el.style.left = `${component.x}px`;
  el.style.top = `${component.y}px`;
  el.style.width = `${component.width}px`;
  el.style.height = `${component.height}px`;
  el.style.opacity = String(component.opacity);
  el.style.borderRadius = component.borderRadius != null ? `${component.borderRadius}px` : "";
  el.style.background = component.background ?? "";
  el.style.border = resolveComponentBorder(component);
  el.style.padding = component.padding != null ? `${component.padding}px` : "";
  el.style.margin = component.margin != null ? `${component.margin}px` : "";
  el.style.boxShadow = component.boxShadow ?? "";

  if (component.type === "text" || component.type === "input") {
    const isInput = component.type === "input";
    const text = document.createElement(isInput && fillable ? "textarea" : "div");
    text.className = "text";
    if (text instanceof HTMLTextAreaElement) {
      text.value = component.text ?? "";
      text.placeholder = component.placeholder ?? "";
      text.spellcheck = false;
      text.setAttribute("aria-label", component.name);
    } else if (!isInput && canRenderInlineHtml(component)) {
      const template = document.createElement("template");
      template.innerHTML = component.html!;
      for (const child of [...template.content.childNodes]) {
        const clean = sanitizeInlineNode(child, document);
        if (clean) text.append(clean);
      }
    } else {
      text.textContent = component.text ?? "";
      if (isInput) text.dataset.placeholder = component.placeholder ?? "";
    }
    text.style.fontSize = `${component.fontSize ?? 32}px`;
    text.style.fontWeight = String(component.fontWeight ?? 500);
    text.style.fontFamily = component.fontFamily ?? "Inter, system-ui, sans-serif";
    text.style.fontStyle = component.fontStyle ?? "normal";
    text.style.textDecoration = component.textDecoration ?? "none";
    text.style.color = component.color ?? "#111827";
    text.style.textAlign = component.textAlign ?? "left";
    text.style.lineHeight = String(component.lineHeight ?? 1.25);
    text.style.letterSpacing = component.letterSpacing != null ? `${component.letterSpacing}px` : "";
    el.append(text);
  } else if (component.type === "image") {
    if (component.src) {
      const img = document.createElement("img");
      img.src = component.src;
      img.alt = component.name;
      img.style.objectFit = component.objectFit ?? "cover";
      el.append(img);
    } else {
      const ph = document.createElement("div");
      ph.className = "image-ph";
      ph.textContent = "Drop an image";
      el.append(ph);
    }
  } else if (component.type === "html") {
    el.innerHTML = component.html ?? "";
  }
  return el;
}

/** The `ld-*` entrance keyframes, once per document. */
export function ensureAnimationKeyframes() {
  if (document.getElementById("ld-anim-keyframes")) return;
  const style = document.createElement("style");
  style.id = "ld-anim-keyframes";
  style.textContent = ANIMATION_KEYFRAMES;
  document.head.append(style);
}
