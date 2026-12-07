export const SLIDE_WIDTH = 1920;
export const SLIDE_HEIGHT = 1080;

/** `input` is a field the audience-facing deck lets you type into (presenter mode and the exported file). */
export type ComponentType = "text" | "image" | "container" | "html" | "input";
export type TextAlign = "left" | "center" | "right" | "justify";
export type ObjectFit = "cover" | "contain" | "fill";
export type DeckSource = "sample" | "user" | "agent";
export type CanvasMode = "free" | "slide";
export type BorderStyle = "none" | "solid" | "dashed" | "dotted";

export type SlideComponent = {
  id: string;
  type: ComponentType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  /** Text of a text layer; for an input field, what has been typed into it. */
  text?: string;
  /** Input fields only: shown while the field is empty. */
  placeholder?: string;
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
  fontStyle?: "normal" | "italic";
  textDecoration?: "none" | "underline" | "line-through" | "underline line-through" | string;
  color?: string;
  textAlign?: TextAlign;
  lineHeight?: number;
  /** px */
  letterSpacing?: number;
  /** Entrance animation, preserved from the imported deck and re-emitted on export. */
  animation?: LayerAnimation;
  src?: string;
  objectFit?: ObjectFit;
  background?: string;
  borderRadius?: number;
  border?: string;
  borderWidth?: number;
  borderStyle?: BorderStyle;
  borderColor?: string;
  padding?: number;
  margin?: number;
  boxShadow?: string;
  html?: string;
  /** Optional group identifier so grouped items select and move together. */
  groupId?: string;
};

/**
 * The small declarative model we keep of an animation. Deliberately not CSS:
 * a handful of entrance effects plus timing is what LLM-written decks use,
 * and it survives the round trip through the canvas. Anything richer
 * (custom keyframes, script-driven motion) is imported in its final state.
 */
export type AnimationEffect = "fade" | "fade-up" | "fade-down" | "fade-left" | "fade-right" | "scale";

export type LayerAnimation = {
  effect: AnimationEffect;
  /** ms after the slide (or the previous build step) starts */
  delay: number;
  /** ms */
  duration: number;
  /** 1-based build step when the source revealed this on click; undefined = with the slide */
  step?: number;
};

export const ANIMATION_EFFECTS: AnimationEffect[] = ["fade", "fade-up", "fade-down", "fade-left", "fade-right", "scale"];

export type Slide = {
  id: string;
  name: string;
  background: string;
  width?: number;
  height?: number;
  components: SlideComponent[];
};

export type Deck = {
  /** Server-assigned. Every tool call and save is scoped to this id; there is
   *  no global "current deck", so sessions never see each other's work. */
  id?: string;
  title: string;
  width: number;
  height: number;
  /** `free` (default) allows unboxed, arbitrary HTML sizing and overflow; `slide` clips to slide bounds. */
  mode?: CanvasMode;
  /** Monotonically increasing revision number, incremented on each create or save. */
  revision?: number;
  slides: Slide[];
  source: DeckSource;
  updatedAt: string;
  rawHtml?: string;
  /** `@import`/`@font-face` CSS the slides' text depends on. Carried along so
   *  the editor and the export wrap text exactly like the original did. */
  fontCss?: string;
};

export function uid(prefix = "id"): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function defaultComponent(
  type: ComponentType,
  x: number,
  y: number,
): SlideComponent {
  const base = {
    id: uid(type),
    type,
    name: type[0].toUpperCase() + type.slice(1),
    x,
    y,
    opacity: 1,
  };

  if (type === "text") {
    return {
      ...base,
      width: 560,
      height: 96,
      text: "Double-click to edit",
      fontSize: 48,
      fontWeight: 600,
      fontFamily: "Inter, system-ui, sans-serif",
      color: "#111827",
      textAlign: "left",
      lineHeight: 1.2,
    };
  }

  if (type === "input") {
    return {
      ...base,
      name: "Input field",
      width: 720,
      height: 200,
      text: "",
      placeholder: "Type here…",
      fontSize: 32,
      fontWeight: 500,
      fontFamily: "Inter, system-ui, sans-serif",
      color: "#111827",
      textAlign: "left",
      lineHeight: 1.3,
      background: "#ffffff",
      border: "2px solid #d1d5db",
      borderRadius: 12,
      padding: 20,
    };
  }

  if (type === "image") {
    return {
      ...base,
      width: 480,
      height: 320,
      src: "",
      objectFit: "cover",
      background: "#e5e7eb",
      borderRadius: 12,
    };
  }

  if (type === "html") {
    return {
      ...base,
      width: SLIDE_WIDTH,
      height: SLIDE_HEIGHT,
      x: 0,
      y: 0,
      html: "<div>Imported HTML</div>",
    };
  }

  return {
    ...base,
    width: 420,
    height: 260,
    background: "#ffffff",
    borderRadius: 16,
    border: "1px solid #e5e7eb",
  };
}

/** Layers that carry text and its typography: text layers and input fields. */
export function isTextual(component: SlideComponent | undefined): component is SlideComponent {
  return component?.type === "text" || component?.type === "input";
}

export function emptySlide(name = "Slide"): Slide {
  return {
    id: uid("slide"),
    name,
    background: "#ffffff",
    components: [],
  };
}

export function emptyDeck(title = "Untitled deck"): Deck {
  return {
    title,
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    mode: "free",
    slides: [emptySlide("Slide 1")],
    source: "user",
    updatedAt: new Date().toISOString(),
  };
}

export function slideSize(deck: Deck, slide?: Slide): { width: number; height: number } {
  const width = Math.max(64, Math.round(slide?.width || deck.width || SLIDE_WIDTH));
  const height = Math.max(64, Math.round(slide?.height || deck.height || SLIDE_HEIGHT));
  return { width, height };
}

export function contentBounds(
  slide: Slide,
  baseWidth = SLIDE_WIDTH,
  baseHeight = SLIDE_HEIGHT,
): { x: number; y: number; width: number; height: number } {
  const w = Math.max(64, slide.width || baseWidth);
  const h = Math.max(64, slide.height || baseHeight);
  if (!slide.components.length) {
    return { x: 0, y: 0, width: w, height: h };
  }
  let minX = 0;
  let minY = 0;
  let maxX = w;
  let maxY = h;
  for (const c of slide.components) {
    minX = Math.min(minX, c.x);
    minY = Math.min(minY, c.y);
    maxX = Math.max(maxX, c.x + c.width);
    maxY = Math.max(maxY, c.y + c.height);
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(64, maxX - minX),
    height: Math.max(64, maxY - minY),
  };
}

export type ClampOptions = boolean | { boxed?: boolean; maxWidth?: number; maxHeight?: number };

/**
 * Normalizes a component's size and opacity.
 * By default (`boxed = false`), components are unboxed so arbitrary HTML layouts
 * and overflowing elements are never forcibly clipped into 1920×1080.
 * When `options === true` or `options.boxed === true`, coordinates and dimensions
 * are clamped to the slide bounds.
 */
export function clampComponent(component: SlideComponent, options?: ClampOptions): SlideComponent {
  const boxed = typeof options === "boolean" ? options : Boolean(options?.boxed);
  const maxWidth = (typeof options === "object" && options?.maxWidth) || SLIDE_WIDTH;
  const maxHeight = (typeof options === "object" && options?.maxHeight) || SLIDE_HEIGHT;
  const opacity = Math.max(0, Math.min(Number.isFinite(component.opacity) ? component.opacity : 1, 1));
  if (!boxed) {
    const minW = component.type === "container" ? 1 : 8;
    const minH = component.type === "container" ? 1 : 4;
    return {
      ...component,
      width: Math.max(minW, component.width),
      height: Math.max(minH, component.height),
      opacity,
    };
  }
  const width = Math.max(24, Math.min(component.width, maxWidth));
  const height = Math.max(24, Math.min(component.height, maxHeight));
  return {
    ...component,
    width,
    height,
    x: Math.max(0, Math.min(component.x, maxWidth - width)),
    y: Math.max(0, Math.min(component.y, maxHeight - height)),
    opacity,
  };
}
