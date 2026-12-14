import { componentAction, slideSize, type Deck, type Slide, type SlideComponent } from "./types.ts";

export function hasRole(c: SlideComponent, role: string) {
  switch (role) {
    case "heading": return c.type === "text" && (/^(heading|title|h[1-6])\b/i.test(c.name) || (c.fontSize ?? 0) >= 28);
    case "button": return c.interaction?.kind === "button" || /\bbutton\b/i.test(c.name) || !!(c.interaction && c.background);
    case "link": return !!c.href || c.interaction?.kind === "link" || c.interaction?.kind === "scroll";
    case "card": return c.type === "container";
    case "table": return c.groupId?.startsWith("grp-table") || /^Table\b/.test(c.name);
    case "disclosure": return c.interaction?.kind === "toggle" || !!c.disclosure;
    case "tab": return c.interaction?.kind === "tab" || !!c.tabPanel;
    case "control": return c.type === "input" || !!c.controlMeta || !!c.controlDecoration;
    default: return c.interaction?.kind === role || c.type === role;
  }
}

export function layerRole(c: SlideComponent) {
  return ["tab", "disclosure", "control", "table", "button", "link", "heading", "card"]
    .find(role => hasRole(c, role)) ?? c.interaction?.kind ?? c.type;
}

export function landmark(c: SlideComponent) {
  return { id: c.id, kind: c.type, role: layerRole(c), groupId: c.groupId,
    label: (c.text || c.placeholder || c.name).slice(0, 80).replace(/\s+/g, " ").slice(0, 44),
    x: c.x, y: c.y, w: c.width, h: c.height };
}

/** Heading-to-heading bands; fall back to the first visible layer for unlabelled pages. */
export function sectionBands(slide: Slide, height: number) {
  const visible = slide.components.filter(c => !c.hidden && c.opacity !== 0 && c.tabPanel?.active !== false);
  const headings = visible.filter(c => layerRole(c) === "heading").sort((a, b) => a.y - b.y || a.x - b.x);
  const starts = headings.filter((c, i) => !i || c.y !== headings[i - 1].y);
  if (!starts.length && visible.length) starts.push(visible[0]);
  return starts.slice(0, 12).map((c, i) => ({ id: c.id, label: landmark(c).label,
    y: c.y, endY: starts[i + 1]?.y ?? Math.max(c.y + c.height, height) }));
}

export function selectionDetails(c: SlideComponent) {
  const { id, kind, groupId, x, y, w, h } = landmark(c);
  const a = componentAction(c);
  const action = a?.kind === "link" ? { kind: a.kind, href: a.href.slice(0, 200) }
    : a?.kind === "scroll" ? { kind: a.kind, targetAnchor: a.targetAnchor.slice(0, 80) }
    : a?.kind === "tab" ? { kind: a.kind, tabId: a.tabId, active: a.active }
    : a?.kind === "toggle" ? { kind: a.kind, open: a.open }
    : a?.kind === "slide" ? a : a ? { kind: a.kind } : null;
  return { id, kind, groupId, bounds: { x, y, w, h }, text: (c.text ?? c.placeholder ?? "").slice(0, 160), action };
}

/** Share the same measured landmarks between the live app and the outline resource. */
export function pageOutline(deck: Deck, slideIndex: number, selection: string[] = [], limit = 36) {
  const slide = deck.slides[slideIndex];
  const { width, height } = slideSize(deck, slide);
  const selected = new Set(selection);
  const visible = slide.components.filter(c => !c.hidden && c.opacity !== 0 && c.tabPanel?.active !== false);
  const priority = (c: SlideComponent) => selected.has(c.id) ? 0 :
    ["heading", "button", "tab", "disclosure", "link", "control"].includes(layerRole(c)) ? 1 : 2;
  const landmarks = visible.map(c => ({ c, rank: priority(c) }))
    .sort((a, b) => a.rank - b.rank || a.c.y - b.c.y || a.c.x - b.c.x)
    .slice(0, limit).map(({ c }) => landmark(c));
  const interactive = visible.filter(c => c.interaction || c.href || c.controlMeta || c.type === "input")
    .slice(0, Math.min(12, limit)).map(c => ({ id: c.id, action: componentAction(c)?.kind ?? c.controlMeta?.controlKind ?? "input" }));
  return { slideIndex, width, height, sections: sectionBands(slide, height).slice(0, limit), landmarks,
    interactive, visibleCount: visible.length };
}
