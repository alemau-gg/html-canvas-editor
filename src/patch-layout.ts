import { stripInlineTags } from "./html.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH, type Slide, type SlideComponent } from "./types.ts";

export type Bounds = Pick<SlideComponent, "x" | "y" | "width" | "height">;
type Point = Pick<Bounds, "x" | "y">;
export interface PlaceSpec {
  relativeTo: string | string[];
  position: "right_of" | "left_of" | "below" | "above" | "inside_top" | "inside_bottom" | "replace";
  align?: "start" | "center" | "end";
  gap?: number;
  avoidOverlap?: boolean;
  autoShiftBelow?: boolean;
}
export interface ElementSelector {
  text?: string;
  exactText?: string;
  kind?: string;
  role?: string;
  groupId?: string;
  region?: Bounds;
  slideIndex?: number;
}
export interface OverlapWarning {
  id: string;
  overlapsWith: Array<Bounds & { id: string; text: string; overlapArea: number }>;
  suggestedPosition?: Point;
}

const right = (b: Bounds) => b.x + b.width;
const bottom = (b: Bounds) => b.y + b.height;
const area = (b: Bounds) => b.width * b.height;
const rect = ({ x, y, width, height }: Bounds) => ({ x, y, width, height });
const contains = (a: Bounds, b: Bounds) => a.x <= b.x && a.y <= b.y && right(a) >= right(b) && bottom(a) >= bottom(b);
export function overlapArea(a: Bounds, b: Bounds) {
  return Math.max(0, Math.min(right(a), right(b)) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y));
}
export function bounds(items: Bounds[]): Bounds {
  if (!items.length) throw new Error("Cannot measure an empty selection");
  let x = Infinity, y = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of items) {
    x = Math.min(x, c.x); y = Math.min(y, c.y);
    maxX = Math.max(maxX, right(c)); maxY = Math.max(maxY, bottom(c));
  }
  return { x, y, width: maxX - x, height: maxY - y };
}
export function hiddenByInteraction(c: SlideComponent) {
  return c.hidden || c.opacity === 0 || c.tabPanel?.active === false || Reflect.get(c, "hiddenByInteraction") === true;
}
export function layerText(c: SlideComponent & { richHtml?: string }) {
  return c.text ?? stripInlineTags(c.html ?? c.richHtml ?? "");
}
export function describeLayer(c: SlideComponent) {
  return { id: c.id, kind: c.type, text: layerText(c).slice(0, 100), ...rect(c), groupId: c.groupId };
}
export class TargetError extends Error {
  candidates: ReturnType<typeof describeLayer>[];
  constructor(message: string, matches: SlideComponent[]) {
    const candidates = matches.slice(0, 8).map(describeLayer);
    super(`${message} Candidates: ${JSON.stringify(candidates)}`);
    this.candidates = candidates;
  }
}

function hasRole(c: SlideComponent, role: string) {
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
const comparable = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
export function resolveSelector(slides: Slide[], selector: ElementSelector, id?: string): SlideComponent {
  if (!id && !Object.values(selector).some(v => v !== undefined)) throw new TargetError("Supply an id or selector.", []);
  const matches = slides.flatMap((s, i) => selector.slideIndex != null && i !== selector.slideIndex ? [] : s.components.filter(c => {
    if (id && c.id !== id || selector.groupId && selector.groupId !== c.groupId) return false;
    if (selector.region && !overlapArea(c, selector.region)) return false;
    const kind = selector.kind === "box" ? "container" : selector.kind;
    if (kind && c.type !== kind && !(["button", "table"].includes(kind) && hasRole(c, kind))) return false;
    if (selector.role && !hasRole(c, selector.role)) return false;
    const text = comparable(layerText(c));
    return (!selector.text || text.includes(comparable(selector.text)))
      && (selector.exactText === undefined || text === comparable(selector.exactText));
  }));
  if (matches.length !== 1) throw new TargetError(`Found ${matches.length} layers. Check the id or narrow by slideIndex, groupId or region.`, matches);
  return matches[0];
}

export function move(c: SlideComponent, dx: number, dy: number) {
  c.x += dx; c.y += dy;
  if (c.flow) c.flow.top += dy;
  if (c.x1 != null) c.x1 += dx;
  if (c.x2 != null) c.x2 += dx;
  if (c.y1 != null) c.y1 += dy;
  if (c.y2 != null) c.y2 += dy;
  if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) throw new Error("Position out of range");
}

/** Visible foreground defines the local origin; keep all other layers in register. */
export function normalizeBlockOrigin(components: SlideComponent[]) {
  const visible = components.filter(c => !hiddenByInteraction(c));
  const ink = visible.filter(c => c.type !== "container");
  const content = ink.length ? bounds(ink) : undefined;
  const foreground = content ? visible.filter(c => !isFrame(c, content)) : visible;
  const box = bounds(foreground.length ? foreground : components);
  for (const c of components) move(c, -box.x, -box.y);
  return { ...box, x: 0, y: 0 };
}

/** A painted action can bridge groups. Walk both kinds of edges transitively. */
export function peerSets(items: SlideComponent[]): SlideComponent[][] {
  const links = new Map<string, SlideComponent[]>();
  const keys = (c: SlideComponent) => [c.groupId && `g:${c.groupId}`, c.interactionId && `a:${c.interactionId}`];
  for (const c of items) for (const k of keys(c)) if (k) {
    const list = links.get(k) ?? [];
    list.push(c); links.set(k, list);
  }
  const seen = new Set<SlideComponent>();
  const groups: SlideComponent[][] = [];
  for (const c of items) {
    if (seen.has(c)) continue;
    const group = [c]; seen.add(c);
    for (const member of group) for (const k of keys(member)) if (k) {
      for (const peer of links.get(k) ?? []) if (!seen.has(peer)) {
        group.push(peer); seen.add(peer);
      }
      links.delete(k);
    }
    groups.push(group);
  }
  return groups;
}

function isFrame(c: SlideComponent, child: Bounds) {
  return c.type === "container" && !c.interaction && !c.href && contains(c, child) && area(c) > 4 * area(child);
}
export interface ShiftSpec {
  fromY: number; toY?: number; dy: number; dx?: number; xRange?: [number, number]; excludeIds?: string[];
}
export function shiftRegion(slide: Slide, spec: ShiftSpec): string[] {
  const { fromY, toY = Infinity, dy, dx = 0, xRange = [-Infinity, Infinity] } = spec;
  if (toY < fromY || xRange[0] > xRange[1]) throw new Error("Invalid shift range; use minimum then maximum");
  const excluded = new Set(spec.excludeIds);
  const groups = peerSets(slide.components).filter(group => {
    const box = bounds(group);
    return box.y >= fromY && box.y <= toY && !group.some(c => excluded.has(c.id))
      && group.some(c => right(c) > xRange[0] && c.x < xRange[1]);
  });
  const moved = new Set(groups.flat());
  // Measure containment before translating any children, including nested frames.
  const frames = slide.components.filter(c => !moved.has(c) && !excluded.has(c.id) && c.type === "container" && c.y < fromY);
  const changed = new Set(moved);
  if (dy > 0) for (const frame of frames.sort((a, b) => area(b) - area(a))) {
    let edge = bottom(frame);
    for (const c of moved) if (!hiddenByInteraction(c) && contains(frame, c)) edge = Math.max(edge, bottom(c) + dy);
    if (edge > bottom(frame)) { frame.height = edge - frame.y; changed.add(frame); }
  }
  for (const c of moved) move(c, dx, dy);
  return [...changed].map(c => c.id);
}

function obstacles(slide: Slide, ignored: Set<string>, anchor: Bounds, box: Bounds) {
  const page = { x: 0, y: 0, width: slide.width ?? SLIDE_WIDTH, height: slide.height ?? SLIDE_HEIGHT };
  return slide.components.filter(c => !ignored.has(c.id) && !hiddenByInteraction(c)
    && !((c.type === "container" || c.type === "image") && contains(c, page))
    && !(c.type === "container" && !c.interaction && !c.href && contains(c, anchor) && area(c) > 4 * area(box)));
}

/** Prefer the requested row/column, then try edges of nearby obstacles. Bound
 * the search even for large reports with thousands of individual text runs. */
function clearSlot(slide: Slide, anchor: Bounds, box: Bounds, blockers: SlideComponent[], gap: number, inside?: Bounds, maxY = Infinity) {
  const valid = (b: Bounds) => b.x >= 0 && b.y >= 0 && bottom(b) <= maxY && right(b) <= (slide.width ?? SLIDE_WIDTH)
    && (!inside || contains(inside, b)) && !blockers.some(c => overlapArea(c, b));
  if (valid(box)) return box;
  const distance = (b: Bounds) => Math.abs(b.x - box.x) + Math.abs(b.y - box.y);
  const nearby = [...blockers].sort((a, b) => distance(a) - distance(b)).slice(0, 32);
  const options: Bounds[] = [];
  for (const c of [anchor, ...nearby]) for (const g of new Set([gap, Math.min(4, gap)])) {
    for (const x of [right(c) + g, c.x - box.width - g]) {
      for (const y of [box.y, c.y, bottom(c) - box.height]) options.push({ ...box, x, y });
    }
    for (const y of [bottom(c) + g, c.y - box.height - g]) {
      for (const x of [box.x, anchor.x, right(anchor) - box.width]) options.push({ ...box, x, y });
    }
  }
  return options.sort((a, b) => distance(a) - distance(b)).find(valid);
}

export function resolvePlacement(slide: Slide, size: Pick<Bounds, "width" | "height">, place: PlaceSpec, excludeIds: string[] = [], maxY = Infinity) {
  const { relativeTo, position, align = "start", gap = 12 } = place;
  const refs = (Array.isArray(relativeTo) ? relativeTo : [relativeTo]).flatMap(key => {
    const matches = slide.components.filter(c => c.id === key || c.groupId === key);
    if (!matches.length) throw new TargetError(`Unknown anchor '${key}'. Check the layer or group id on this slide.`, []);
    return matches;
  });
  const anchor = bounds(refs);
  const inside = position.startsWith("inside_");
  const factor = align === "center" ? 0.5 : align === "end" ? 1 : 0;
  const inset = inside ? gap : 0;
  let x = anchor.x + inset + (anchor.width - size.width - 2 * inset) * factor;
  let y = anchor.y + (anchor.height - size.height) * factor;
  switch (position) {
    case "right_of": x = right(anchor) + gap; break;
    case "left_of": x = anchor.x - size.width - gap; break;
    case "below": y = bottom(anchor) + gap; break;
    case "above": y = anchor.y - size.height - gap; break;
    case "inside_top": y = anchor.y + gap; break;
    case "inside_bottom": y = bottom(anchor) - size.height - gap; break;
  }
  const box = { ...size, x, y };
  if (place.avoidOverlap === false || position === "replace" || (place.autoShiftBelow && (inside || position === "below"))) return box;
  const ignored = new Set(excludeIds);
  if (inside) for (const c of refs) if (c.type === "container") ignored.add(c.id);
  const blockers = obstacles(slide, ignored, anchor, box);
  const frame = inside ? anchor : slide.components.filter(c => isFrame(c, anchor) && !ignored.has(c.id) && !hiddenByInteraction(c)
    && !(c.x <= 0 && c.y <= 0 && right(c) >= (slide.width ?? SLIDE_WIDTH) && bottom(c) >= (slide.height ?? SLIDE_HEIGHT)))
    .sort((a, b) => area(a) - area(b))[0];
  const slot = clearSlot(slide, anchor, box, blockers, gap, frame, maxY);
  if (slot) return slot;
  const suggestion = clearSlot(slide, anchor, box, blockers, gap, undefined, maxY);
  throw new TargetError(`No clear slot. ${suggestion ? `Try x=${suggestion.x}, y=${suggestion.y}.` : "Reduce the size or set avoidOverlap:false to allow overlaps."}`,
    blockers.filter(c => overlapArea(c, box)));
}

export function detectOverlaps(slide: Slide, changedIds: Iterable<string>): OverlapWarning[] {
  const changed = new Set(changedIds);
  const warnings: OverlapWarning[] = [];
  for (const group of peerSets(slide.components)) {
    const ignored = new Set(group.map(c => c.id));
    for (const c of group) {
      if (!changed.has(c.id) || hiddenByInteraction(c)) continue;
      const blockers = obstacles(slide, ignored, c, c).filter(other => !isFrame(c, other));
      const collisions = blockers.filter(other => overlapArea(c, other) > 0);
      if (!collisions.length) continue;
      const slot = clearSlot(slide, c, rect(c), blockers, 12);
      warnings.push({ id: c.id, overlapsWith: collisions.slice(0, 5).map(other => ({
        id: other.id, text: layerText(other).slice(0, 80), ...rect(other), overlapArea: overlapArea(c, other),
      })), suggestedPosition: slot && { x: slot.x, y: slot.y } });
      if (warnings.length >= 12) return warnings;
    }
  }
  return warnings;
}
