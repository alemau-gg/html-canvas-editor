import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// zod v4 API: `.meta({ format: "file" })` is how Langdock detects file inputs.
import { z } from "zod/v4";
import { deckToHtml, deckSummary, fileSlug, htmlToDeck } from "./src/html.ts";
import { PPTX_MIME, deckToPptx } from "./src/pptx.ts";
import { isPptx, pptxToDeck } from "./src/pptx-import.ts";
import { deckStore } from "./src/store.ts";
import type { CanvasMode, Deck } from "./src/types.ts";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const CANVAS_URI = "ui://html-canvas/editor.html";
const BASE_URL_MARKER = 'window.__CANVAS_BASE__=""';

export function deckFileUri(deckId: string, ext: "html" | "pptx" = "html"): string {
  return `file:///slides/${deckId}.${ext}`;
}

const modeSchema = z
  .enum(["free", "slide"])
  .describe(
    'Canvas layout mode: "free" (default) for unboxed reports, dashboards, one-pagers, and arbitrary HTML layouts; "slide" for fixed 16:9 presentation slide decks.',
  );

const deckSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  width: z.number(),
  height: z.number(),
  mode: z.enum(["free", "slide"]).optional(),
  revision: z.number().optional(),
  source: z.enum(["sample", "user", "agent"]).optional(),
  updatedAt: z.string().optional(),
  rawHtml: z.string().optional(),
  fontCss: z.string().optional(),
  slides: z.array(z.record(z.string(), z.unknown())),
});

/**
 * Langdock file input. When a user attaches an .html or .pptx file in chat and the
 * model references it, Langdock resolves it into this object before the call
 * reaches us (docs: "File Input in MCP Tools").
 */
const fileSchema = z
  .object({
    fileName: z.string(),
    mimeType: z.string(),
    base64: z.string(),
    size: z.number().optional(),
  })
  .describe("The HTML or slide deck file the user attached in chat, .html or .pptx. Always use this for attachments (reference the attached file here).")
  .meta({ format: "file" });

type FileInput = z.infer<typeof fileSchema>;

const deckIdSchema = z
  .string()
  .describe("Deck id returned by open_slide_canvas (also shown in its result as `deckId`).");

function looksLikeHtml(text: string): boolean {
  return /<\s*(!doctype|html|body|section|main|article|header|footer|div|h[1-6]|p|span|svg|table)\b/i.test(text);
}

type Source = { kind: "html"; html: string; fallbackTitle?: string } | { kind: "pptx"; bytes: Uint8Array; fallbackTitle?: string };

/** Attached file → HTML text or PPTX bytes. The user never has to say which. */
function decodeFile(file: FileInput): Source {
  const bytes = new Uint8Array(Buffer.from(file.base64, "base64"));
  const fallbackTitle = titleFromFile(file);
  if (isPptx(bytes, file.fileName, file.mimeType)) return { kind: "pptx", bytes, fallbackTitle };
  if (/\.pptx?$/i.test(file.fileName) || /powerpoint|presentation/i.test(file.mimeType)) {
    throw new Error(`${file.fileName} is not a .pptx PowerPoint file (legacy .ppt is not supported; save it as .pptx).`);
  }
  const html = Buffer.from(bytes).toString("utf8");
  if (!looksLikeHtml(html)) {
    throw new Error(`${file.fileName} does not look like HTML or PowerPoint (${file.mimeType}). Attach an .html or .pptx file.`);
  }
  return { kind: "html", html, fallbackTitle };
}

function titleFromFile(file: FileInput): string {
  return file.fileName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || "Imported deck";
}

/**
 * Some "HTML files" are just a shell that iframes the real page (preview
 * wrappers do this). Editing the shell gives a blank dark slide, so unwrap:
 * use `srcdoc` when present, fetch an http(s) `src` otherwise.
 */
async function unwrapIframeShell(html: string): Promise<string> {
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  const stripped = body.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const iframes = [...stripped.matchAll(/<iframe\b([^>]*)>/gi)];
  const textOutside = stripped.replace(/<iframe\b[\s\S]*?(?:<\/iframe>|>)/gi, "").replace(/<[^>]+>/g, "").trim();
  if (iframes.length !== 1 || textOutside.length > 40) return html;

  const attrs = iframes[0]![1] ?? "";
  const srcdoc = attrs.match(/\bsrcdoc\s*=\s*"([^"]*)"|\bsrcdoc\s*=\s*'([^']*)'/i);
  if (srcdoc) {
    const raw = srcdoc[1] ?? srcdoc[2] ?? "";
    return raw.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  }
  const src = attrs.match(/\bsrc\s*=\s*"([^"]*)"|\bsrc\s*=\s*'([^']*)'/i);
  const url = src?.[1] ?? src?.[2];
  if (!url || !/^https?:\/\//i.test(url)) return html;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "follow" });
    if (!response.ok) return html;
    const text = await response.text();
    return text.length <= 5_000_000 && looksLikeHtml(text) ? text : html;
  } catch {
    return html;
  }
}

/** A path or filename where markup was expected (e.g. `/mnt/data/deck.html`). */
function looksLikeFileReference(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.includes("<")) return false;
  return (
    trimmed.length < 400 &&
    (/^(\/mnt\/data\/|attachment\/\/|file:\/\/|https?:\/\/|)/i.test(trimmed) && /\.(html?|pptx?)$/i.test(trimmed))
  );
}

async function resolveSource(input: { file?: FileInput; html?: string }): Promise<Source | null> {
  if (input.file) {
    const source = decodeFile(input.file);
    if (source.kind === "pptx") return source;
    return { ...source, html: await unwrapIframeShell(source.html) };
  }
  const inline = input.html?.trim();
  if (!inline) return null;
  if (looksLikeFileReference(inline)) {
    throw new Error(
      `\`html\` received a file reference ("${inline}") instead of HTML markup. Attached files must be passed in the \`file\` parameter (pass the same reference there); \`html\` is only for raw markup.`,
    );
  }
  if (!looksLikeHtml(inline)) {
    throw new Error("`html` does not contain HTML markup. Pass raw HTML, or an attached file in `file`.");
  }
  return { kind: "html", html: await unwrapIframeShell(inline) };
}

/**
 * When an agent reads the exported HTML via `read_canvas` and modifies the
 * `<main class="deck">` markup without updating `<script id="deck-data">`,
 * `htmlToDeck` would otherwise parse the stale JSON blob and ignore the
 * agent's HTML edits. Detect markup divergence and strip the stale JSON tag
 * while preserving fontCss, mode, and component animations by id.
 */
function parseAgentHtml(html: string): Deck {
  const scriptRe = /<script type="application\/json" id="deck-data">([\s\S]*?)<\/script>/i;
  const match = html.match(scriptRe);
  if (!match) return htmlToDeck(html);

  let embedded: Deck | null = null;
  try {
    embedded = JSON.parse(match[1]!) as Deck;
  } catch {
    return htmlToDeck(html.replace(scriptRe, ""));
  }
  if (!embedded?.slides?.length) {
    return htmlToDeck(html.replace(scriptRe, ""));
  }

  const extractMain = (doc: string) => doc.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]?.trim() ?? "";
  const extractTitle = (doc: string) => doc.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim() ?? "";
  const canonical = deckToHtml(embedded);
  if (extractMain(html) === extractMain(canonical) && extractTitle(html) === extractTitle(canonical)) {
    return htmlToDeck(html);
  }

  const parsed = htmlToDeck(html.replace(scriptRe, ""));
  if (!parsed.fontCss && embedded.fontCss) parsed.fontCss = embedded.fontCss;
  if (embedded.mode) parsed.mode = embedded.mode;

  const animationsById = new Map<string, Deck["slides"][number]["components"][number]["animation"]>();
  for (const slide of embedded.slides) {
    for (const comp of slide.components ?? []) {
      if (comp.id && comp.animation) animationsById.set(comp.id, comp.animation);
    }
  }
  if (animationsById.size > 0) {
    for (const slide of parsed.slides) {
      for (const comp of slide.components) {
        if (!comp.animation && animationsById.has(comp.id)) {
          comp.animation = animationsById.get(comp.id);
        }
      }
    }
  }
  return parsed;
}

async function applyDeckUpdate(
  targetId: string,
  input: { file?: FileInput; html?: string; title?: string; mode?: CanvasMode },
): Promise<Deck> {
  const existing = deckStore.get(targetId);
  const source = await resolveSource(input);

  if (source) {
    const parsed =
      source.kind === "pptx"
        ? await pptxToDeck(source.bytes, source.fallbackTitle)
        : parseAgentHtml(source.html);
    const resolvedTitle =
      input.title ??
      (parsed.title && parsed.title !== "Imported deck"
        ? parsed.title
        : source.fallbackTitle ?? existing?.title ?? "Untitled deck");
    const resolvedMode: CanvasMode =
      input.mode ?? existing?.mode ?? parsed.mode ?? (source.kind === "pptx" ? "slide" : "free");
    return deckStore.save(
      {
        ...parsed,
        id: targetId,
        title: resolvedTitle,
        mode: resolvedMode,
        revision: existing?.revision,
      },
      "agent",
    );
  }

  if (!existing) {
    throw new Error(
      `No deck with id "${targetId}" (never created, or expired after 7 days). Call open_slide_canvas to start a new one.`,
    );
  }

  return deckStore.save(
    {
      ...existing,
      title: input.title ?? existing.title,
      mode: input.mode ?? existing.mode ?? "free",
    },
    "agent",
  );
}

function deckResult(deck: Deck, extra?: string) {
  const header = extra ? `${extra}\n\n` : "";
  // Keep the model-facing text small: the deck itself (which can carry inline
  // images) only matters to the canvas, which gets it via structuredContent.
  const slides = deck.slides
    .map((slide, index) => `${index + 1}. ${slide.name} (${slide.components.length} layers)`)
    .join("\n");
  return {
    content: [
      {
        type: "text" as const,
        text: `${header}deckId: ${deck.id}\nmode: ${deck.mode ?? "free"}\nrevision: ${deck.revision ?? 1}\n${deckSummary(deck)}\n${slides}`,
      },
    ],
    structuredContent: {
      deckId: deck.id,
      mode: deck.mode ?? "free",
      revision: deck.revision ?? 1,
      deck,
    },
  };
}

function formatCanvasState(deck: Deck, html: string): string {
  const lines: string[] = [
    `deckId: ${deck.id}`,
    `title: ${deck.title}`,
    `mode: ${deck.mode ?? "free"}`,
    `revision: ${deck.revision ?? 1}`,
    `lastEditedBy: ${deck.source}`,
    `updatedAt: ${deck.updatedAt}`,
    `canvasSize: ${deck.width}x${deck.height}`,
    `pages: ${deck.slides.length}`,
    "",
    "### Layers by Page / Slide",
  ];

  deck.slides.forEach((slide, sIdx) => {
    const w = slide.width ?? deck.width;
    const h = slide.height ?? deck.height;
    lines.push(`${sIdx + 1}. ${slide.name} (id=${slide.id}, ${w}x${h}, bg=${slide.background}, ${slide.components.length} layers)`);
    for (const comp of slide.components) {
      const pos = `@(${Math.round(comp.x)},${Math.round(comp.y)}) ${Math.round(comp.width)}x${Math.round(comp.height)}`;
      const styleBits = [
        comp.color ? `color=${comp.color}` : "",
        comp.background ? `bg=${comp.background}` : "",
        comp.fontSize ? `font=${comp.fontSize}px` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const preview =
        comp.type === "text" || comp.type === "input"
          ? JSON.stringify((comp.text ?? "").slice(0, 140))
          : comp.type === "html"
            ? `html(${(comp.html ?? "").length} chars)`
            : comp.type === "image"
              ? `image(${comp.name})`
              : "container";
      lines.push(`   - [${comp.type}] id=${comp.id} name="${comp.name}" ${pos}${styleBits ? ` (${styleBits})` : ""}: ${preview}`);
    }
  });

  lines.push("", "### Current HTML", html);
  return lines.join("\n");
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function unknownDeck(deckId: string) {
  return errorResult(
    `No deck with id "${deckId}" (never created, or expired after 7 days). Call open_slide_canvas to start a new one.`,
  );
}

async function readCanvasHtml(baseUrl: string): Promise<string> {
  const html = await fs.readFile(path.join(rootDir, "dist", "mcp-app.html"), "utf8");
  // The app runs inside the host's sandbox origin, so it needs to know where
  // this server lives to open download links and live SSE streams.
  return html.replace(BASE_URL_MARKER, `window.__CANVAS_BASE__=${JSON.stringify(baseUrl)}`);
}

export function createServer(baseUrl = ""): McpServer {
  const server = new McpServer(
    { name: "langdock-slide-canvas", version: "0.3.0" },
    {
      instructions: [
        "Interactive HTML & Slide Canvas: a visual drag-and-drop editor for reports, dashboards, one-pagers, infographics, web layouts (`mode: \"free\"`, default), AND 16:9 presentation slide decks (`mode: \"slide\"`). It opens arbitrary HTML pages, slide decks, and PowerPoint (.pptx) files alike, and exports HTML or PowerPoint.",
        "Default to `mode: \"free\"` (unboxed canvas that scales and grows to fit any HTML content) unless the user specifically asks for slides or a presentation (`mode: \"slide\"`).",
        "SINGLE-CANVAS BIDIRECTIONAL WORKFLOW: Call `open_slide_canvas` ONLY ONCE to open the canvas in the conversation and keep its `deckId`. When the user edits elements visually in the canvas, their edits are saved automatically to that `deckId`. Before making follow-up changes to an existing canvas, call `read_canvas` to inspect the user's latest visual edits and HTML. Then call `update_canvas` with the same `deckId` to update the already-open canvas live in place without spawning a duplicate canvas card in chat.",
        "If the user attached an .html or .pptx file, pass it in the `file` parameter directly; never read the file or paste its path into `html`.",
        "Only call `export_slides_html` or `export_slides_pptx` when the user asks for a file download. Do not call `save_deck`; the canvas UI uses it internally.",
      ].join(" "),
    },
  );

  registerAppTool(
    server,
    "open_slide_canvas",
    {
      title: "Open HTML / slide canvas",
      description: [
        "Open the interactive visual canvas for reports, dashboards, one-pagers, arbitrary HTML layouts (`mode: \"free\"`, default), or 16:9 slide decks (`mode: \"slide\"`).",
        "Call this once to open the canvas card. For follow-up edits to an already-open canvas, prefer `read_canvas` + `update_canvas` so the existing canvas updates live in place instead of opening a second canvas card.",
        "If `deckId` is passed along with `html`, `file`, `title`, or `mode`, updates that existing canvas in place. If `deckId` is passed alone, reopens that canvas.",
        "If the user attached an .html or .pptx file, pass it in `file`. Use `html` only for raw HTML markup you wrote yourself.",
      ].join(" "),
      inputSchema: {
        file: fileSchema.optional(),
        html: z
          .string()
          .optional()
          .describe(
            "Raw HTML markup you generated yourself, starting with a tag. NEVER a file path or filename: attached files go in `file`.",
          ),
        deckId: deckIdSchema.optional(),
        title: z.string().optional().describe("Canvas or deck title. Defaults to the file's <title> or filename."),
        mode: modeSchema.optional(),
      },
      _meta: { ui: { resourceUri: CANVAS_URI } },
    },
    async (input) => {
      try {
        if (input.deckId) {
          const hasUpdates = Boolean(input.file || input.html?.trim() || input.title || input.mode);
          if (hasUpdates) {
            const updated = await applyDeckUpdate(input.deckId, input);
            return deckResult(updated, "Updated the canvas in place.");
          }
          const existing = deckStore.get(input.deckId);
          if (!existing) return unknownDeck(input.deckId);
          return deckResult(existing, "Reopened the canvas.");
        }
        const source = await resolveSource(input);
        if (source) {
          let deck: Deck;
          if (source.kind === "pptx") {
            deck = await deckStore.createFromPptx(source.bytes, "agent", source.fallbackTitle, {
              title: input.title,
              mode: input.mode ?? "slide",
            });
          } else {
            const parsed = parseAgentHtml(source.html);
            if (input.title) {
              parsed.title = input.title;
            } else if (parsed.title === "Imported deck" && source.fallbackTitle) {
              parsed.title = source.fallbackTitle;
            }
            if (input.mode) {
              parsed.mode = input.mode;
            }
            deck = deckStore.create(parsed, "agent");
          }
          return deckResult(
            deck,
            input.file
              ? `Opened the canvas with ${input.file.fileName}. The user edits it directly; use read_canvas and update_canvas for follow-up changes.`
              : "Opened the canvas with the provided HTML. Use read_canvas and update_canvas for follow-up changes.",
          );
        }
        const blank = deckStore.createBlank(input.title, input.mode ?? "free");
        return deckResult(blank, "Opened a blank canvas.");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "read_canvas",
    {
      title: "Read canvas state",
      description: [
        "Read the latest state and HTML of an open canvas, including all visual edits the user made directly in the canvas UI (edited text, moved or resized elements, colors, layout mode, added or removed layers).",
        "Pass `deckId` from `open_slide_canvas`, or omit `deckId` to read the most recently active canvas. Always call `read_canvas` before `update_canvas` when refining or building on what is currently on the canvas.",
      ].join(" "),
      inputSchema: {
        deckId: deckIdSchema.optional().describe("Deck id to read. Omit to read the most recently updated canvas."),
      },
    },
    async ({ deckId }) => {
      const deck = deckId ? deckStore.get(deckId) : deckStore.latest();
      if (!deck) {
        return deckId
          ? unknownDeck(deckId)
          : errorResult("No active canvas found. Call open_slide_canvas first to open a canvas.");
      }
      const html = deckToHtml(deck);
      return {
        content: [
          {
            type: "text" as const,
            text: formatCanvasState(deck, html),
          },
        ],
        structuredContent: {
          deckId: deck.id,
          title: deck.title,
          mode: deck.mode ?? "free",
          revision: deck.revision ?? 1,
          source: deck.source,
          updatedAt: deck.updatedAt,
          html,
          deck,
        },
      };
    },
  );

  server.registerTool(
    "update_canvas",
    {
      title: "Update existing canvas in place",
      description: [
        "Update an already-open canvas live in place without opening a duplicate canvas card in chat.",
        "Call `read_canvas` first if you need to preserve visual edits the user made in the canvas UI. Pass the updated `html` (or `file`, `title`, `mode`) and `deckId` (defaults to the most recently active canvas). The open canvas refreshes automatically.",
      ].join(" "),
      inputSchema: {
        deckId: deckIdSchema.optional().describe("Deck id of the open canvas to update. Omit to update the most recently active canvas."),
        file: fileSchema.optional(),
        html: z
          .string()
          .optional()
          .describe(
            "Updated HTML markup for the canvas (either modified HTML from `read_canvas` or new HTML markup). Never pass a file path.",
          ),
        title: z.string().optional().describe("Optional updated title for the canvas."),
        mode: modeSchema.optional(),
      },
    },
    async (input) => {
      try {
        const target = input.deckId ? deckStore.get(input.deckId) : deckStore.latest();
        if (!target?.id) {
          return input.deckId
            ? unknownDeck(input.deckId)
            : errorResult("No active canvas found to update. Call open_slide_canvas first.");
        }
        const hasChanges = Boolean(input.file || input.html?.trim() || input.title || input.mode);
        if (!hasChanges) {
          return errorResult("Provide at least one of `html`, `file`, `title`, or `mode` to update the canvas.");
        }
        const updated = await applyDeckUpdate(target.id, input);
        return deckResult(updated, "Updated the canvas in place (live synced to the open editor).");
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerAppResource(
    server,
    CANVAS_URI,
    CANVAS_URI,
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: CANVAS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readCanvasHtml(baseUrl),
        },
      ],
    }),
  );

  server.registerTool(
    "export_slides_html",
    {
      title: "Export slides as HTML",
      description: [
        "Return the deck as presentable, self-contained HTML. Use only when the user asks for the HTML, the file, or a download.",
        "The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { deckId: deckIdSchema },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck(deckId);
      const html = deckToHtml(deck);
      const id = deckStore.snapshot(deck);
      return {
        content: [
          { type: "text" as const, text: html },
          {
            type: "resource_link" as const,
            uri: deckFileUri(deck.id!),
            name: `${fileSlug(deck.title)}.html`,
            mimeType: "text/html",
            description: "Read this resource to attach the deck as a downloadable file",
          },
        ],
        structuredContent: {
          deckId: deck.id,
          downloadUrl: baseUrl ? `${baseUrl}/download/${id}` : undefined,
        },
      };
    },
  );

  // Per-deck download resource. Langdock turns resources/read contents into
  // an attachment; the last path segment becomes the filename.
  server.registerResource(
    "deck-html",
    new ResourceTemplate("file:///slides/{deckId}.html", { list: undefined }),
    {
      title: "Slide deck HTML file",
      description: "The deck with this id as a downloadable .html file.",
      mimeType: "text/html",
    },
    async (uri, { deckId }) => {
      const deck = deckStore.get(String(deckId));
      if (!deck) throw new Error(`Unknown deck ${String(deckId)}`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/html", text: deckToHtml(deck) }],
      };
    },
  );

  server.registerTool(
    "export_slides_pptx",
    {
      title: "Export slides as PowerPoint",
      description: [
        "Return the deck as a .pptx with native, editable shapes (text boxes, pictures, rectangles) and the entrance animations as PowerPoint animations.",
        "Use only when the user asks for PowerPoint / pptx. The result includes a resource link; read it to hand the user the file as an attachment.",
      ].join(" "),
      inputSchema: { deckId: deckIdSchema },
    },
    async ({ deckId }) => {
      const deck = deckStore.get(deckId);
      if (!deck) return unknownDeck(deckId);
      const id = deckStore.snapshot(deck);
      return {
        content: [
          { type: "text" as const, text: `${deckSummary(deck)}. Read the linked resource to attach the PowerPoint file.` },
          {
            type: "resource_link" as const,
            uri: deckFileUri(deck.id!, "pptx"),
            name: `${fileSlug(deck.title)}.pptx`,
            mimeType: PPTX_MIME,
            description: "Read this resource to attach the deck as a downloadable .pptx",
          },
        ],
        structuredContent: {
          deckId: deck.id,
          downloadUrl: baseUrl ? `${baseUrl}/download/${id}.pptx` : undefined,
        },
      };
    },
  );

  server.registerResource(
    "deck-pptx",
    new ResourceTemplate("file:///slides/{deckId}.pptx", { list: undefined }),
    {
      title: "Slide deck PowerPoint file",
      description: "The deck with this id as a downloadable .pptx.",
      mimeType: PPTX_MIME,
    },
    async (uri, { deckId }) => {
      const deck = deckStore.get(String(deckId));
      if (!deck) throw new Error(`Unknown deck ${String(deckId)}`);
      const bytes = await deckToPptx(deck);
      return {
        contents: [{ uri: uri.href, mimeType: PPTX_MIME, blob: Buffer.from(bytes).toString("base64") }],
      };
    },
  );

  // Called by the canvas UI after edits. Hidden from the model.
  registerAppTool(
    server,
    "save_deck",
    {
      title: "Save deck (internal)",
      description: "Internal: the canvas UI persists its edits with this. Do not call it yourself.",
      inputSchema: { deck: deckSchema },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ deck }) => deckResult(deckStore.save(deck as Deck, "user"), "Saved."),
  );

  return server;
}
