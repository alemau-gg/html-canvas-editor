import { compileHtmlBlock } from "./block-compiler.ts";
import { z } from "zod/v4";
import { OP_EXAMPLES } from "./model-guides.ts";
import { PatchOperationError, patchOpsSchema, type PatchOp, type PatchResult } from "./patch.ts";
import { TargetError, hiddenByInteraction, layerText } from "./patch-layout.ts";
import { landmark } from "./canvas-outline.ts";
import { slideSize, type Deck, type SlideComponent } from "./types.ts";

export const directPatch = "When live context gives deckId, revision and target IDs/bounds, call patch_canvas directly in one call with expectedRevision=revision. Use read_canvas only for missing/off-screen targets, full copy or stale state.";
export const readDescription = `${directPatch} Inspect a paginated index with exact bounds and section bands, e.g. {"deckId":"…","nearComponentId":"cta","role":"heading"} or {"region":{"minY":300,"maxY":600}}. Use {"componentIds":["title"]} for full properties. includeDeck is for editor recovery only.`;
export const patchDescription = [
  directPatch, "Apply 1–100 ordered ops atomically. Examples of ops:",
  '{"op":"move_element","id":"cta","x":40,"y":200} (peers move together); update_element accepts x,y,w,h directly or under set.',
  '{"op":"update_element","id":"title","text":"Welcome to Robin","preserveFormatting":true}',
  '{"op":"add_element","kind":"button","text":"Visit Bolton ↗","href":"https://www.bolton.com/","matchStyleFrom":"cta","place":{"relativeTo":"cta","position":"right_of","gap":12}}',
  '{"op":"find_replace","componentIds":["title"],"find":"Bolton","replace":"Robin","expectedMatches":1}',
  '{"op":"insert_html_block","width":520,"x":40,"y":300,"shiftBelow":true,"html":"<details><summary>FAQ</summary><p>Answer</p></details>"} (script-free, browser layout).',
  "Indices are zero-based. Specify slideIndex outside page 0; omitted update_element, bulk_update and find_replace search all pages. Use align_elements/distribute_elements with ids; update_table with groupId as id. Check final elements and overlaps for suggested positions.",
].join(" ");

/** Project only page sizes through earlier slide ops, never mutate the stored deck. */
export async function prepareBlocks(deck: Deck, ops: PatchOp[]) {
  let sizes = deck.slides.map(slide => slideSize(deck, slide));
  for (const [opIndex, op] of ops.entries()) {
    const i = "slideIndex" in op ? op.slideIndex ?? 0 : 0;
    switch (op.op) {
      case "add_slide": sizes.splice(op.index ?? sizes.length, 0, {
        width: op.width ?? deck.width, height: op.height ?? deck.height }); break;
      case "update_slide":
        if (sizes[i]) sizes[i] = { width: op.width ?? sizes[i].width, height: op.height ?? sizes[i].height };
        break;
      case "delete_slide": sizes.splice(i, 1); break;
      case "duplicate_slide": sizes.splice(op.index ?? i + 1, 0, sizes[i]); break;
      case "reorder_slides": sizes = op.order.map(n => sizes[n]); break;
      case "insert_html_block": {
        if (op.compiledBlock) break;
        if (!op.html?.trim() || !sizes[i]) throw new PatchOperationError(`Provide a nonempty fragment and valid slideIndex (received ${i}).`, opIndex);
        const { width, height } = sizes[i];
        const maxWidth = Math.min(op.maxWidth ?? width, width);
        if (op.width) op.width = Math.min(op.width, maxWidth);
        op.compiledBlock = await compileHtmlBlock({ html: op.html, width: op.width, maxWidth,
          pageWidth: Math.round(width), pageHeight: Math.round(height), fontUrls: deck.customFontUrls });
        break;
      }
    }
  }
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function patchResult(deck: Deck, patch: PatchResult) {
  const { results, elements, overlaps, matches, replacements = [] } = patch;
  let truncated = false;
  // Budget actual escaped UTF-8 bytes, including repeated before/after text.
  function take<T>(items: T[], budget: number) {
    const list: T[] = [];
    for (const item of items) {
      budget -= bytes(item) + 1;
      if (budget < 0) { truncated = true; break; }
      list.push(item);
    }
    return list;
  }
  const compact = results.map(r => ({ op: r.op, createdCount: r.created?.length, updatedCount: r.updated?.length,
    deletedCount: r.deleted?.length, matches: r.matches }));
  const costs = results.map(bytes);
  const large = costs.reduce((sum, n) => sum + n + 1, 2) > 8_000;
  let room = (large ? 5_000 : 8_000) - bytes(compact);
  const ops = results.map((r, i) => {
    const extra = costs[i] - bytes(compact[i]);
    if (extra > room) { truncated = true; return compact[i]; }
    room -= extra;
    return r;
  });
  const structuredContent = { deckId: deck.id, revision: deck.revision, results: ops,
    elements: take(elements, large ? 2700 : 9400), overlaps: take(overlaps, large ? 1300 : 6200),
    matches: take(matches, 3000), replacements: take(replacements, 3000), truncated };
  const first = structuredContent.overlaps[0];
  const suggestion = first?.suggestedPosition;
  const positions = structuredContent.elements.slice(0, 3).map(({ id, x, y, width, height }) =>
    `${id.slice(0, 64)} (${x},${y}) ${width}×${height}`).join("; ");
  const matchCount = results.reduce((n, op) => n + (op.matches ?? 0), 0);
  const text = [`deckId: ${deck.id} · revision: ${deck.revision}. Applied ${ops.length} operations; ${matchCount} matches in ${replacements.length} edited layers.`,
    positions && `Final bounds: ${positions}.`, `Overlaps: ${overlaps.length}.`,
    first && (suggestion ? `Try moving ${first.id.slice(0, 80)} to (${suggestion.x}, ${suggestion.y}).` : "Make room with shift_region."),
    truncated && "Large lists shortened; inspect individual layers with read_canvas."].filter(Boolean).join(" ");
  return { content: [{ type: "text" as const, text }], structuredContent };
}

// Publish the full canonical schema, but perform validation inside the handler:
// the SDK's automatic rejection returns text only and loses the attempted op.
const { $schema, ...opsJson } = z.toJSONSchema(patchOpsSchema, { target: "draft-7", io: "input" });
export const patchOpsInput = z.unknown().meta(opsJson);

function failure(deck: Deck, code: string, message: string, retryHint: string, extra: Record<string, unknown> = {}) {
  const structuredContent = { code, deckId: deck.id, currentRevision: deck.revision ?? 1,
    message: message.slice(0, 600), retryHint, ...extra };
  // Text-only hosts also need enough information to correct the request.
  return { isError: true, structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

export function revisionConflict(deck: Deck, expected?: number) {
  return failure(deck, "revision_conflict", `Revision conflict: current revision ${deck.revision}, expected ${expected}.`,
    `Check changed targets with read_canvas. Reconcile edits, then retry patch_canvas with deckId=${deck.id} and expectedRevision=${deck.revision}.`);
}

function invalidOperation(deck: Deck, index: number, name: unknown, message: string) {
  const example = OP_EXAMPLES.find(op => op.op === name) ?? OP_EXAMPLES[0];
  return failure(deck, "invalid_operation", message, `Correct ops[${index}] using the example and real IDs. Retry the full batch.`,
    { opIndex: index, example });
}

export function parseOperations(deck: Deck, raw: unknown) {
  const parsed = patchOpsSchema.safeParse(raw);
  if (parsed.success) return { ops: parsed.data };
  const issue = parsed.error.issues[0];
  const index = typeof issue.path[0] === "number" ? issue.path[0] : 0;
  return { error: invalidOperation(deck, index, Array.isArray(raw) ? raw[index]?.op : undefined,
    `ops.${issue.path.join(".")}: ${issue.message}`) };
}

// Bounded bigram similarity handles typos in IDs as well as partial labels.
function closest(layers: SlideComponent[], query: string) {
  const normalize = (s: string) => s.slice(0, 120).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const pairs = (s: string) => new Set(Array.from(s, (_, i) => s.slice(i, i + 2)));
  const key = normalize(query);
  if (!key) return layers.slice(0, 5);
  const wanted = pairs(key);
  const score = (value = "") => {
    const text = normalize(value);
    if (text === key) return 2;
    if (text.includes(key)) return 1 + key.length / text.length;
    const tokens = pairs(text);
    let common = 0;
    for (const token of tokens) if (wanted.has(token)) common++;
    return 2 * common / (wanted.size + tokens.size);
  };
  return layers.map(c => ({ c, score: Math.max(score(c.id), score(c.groupId), score(c.anchorId), score(c.name), score(c.text)) }))
    .sort((a, b) => b.score - a.score).slice(0, 5).map(item => item.c);
}

function candidate(c: SlideComponent) {
  const { id, kind, label, groupId, x, y, w, h } = landmark(c);
  return { id, kind, label, groupId, bounds: { x, y, w, h }, visible: !hiddenByInteraction(c) };
}

export function patchFailure(deck: Deck, ops: PatchOp[], error: unknown) {
  const index = error instanceof TargetError || error instanceof PatchOperationError ? error.opIndex : 0;
  const op = ops[index];
  const message = error instanceof Error ? error.message.split(" Candidates: ")[0] : String(error);
  if (!(error instanceof TargetError)) return invalidOperation(deck, index, op.op, message);
  if (error.matchCount !== undefined) {
    const matches = [];
    let room = 14_000;
    for (const layer of error.matches) {
      const text = layerText(layer);
      const offset = Math.max(0, text.toLowerCase().indexOf(error.query.toLowerCase()) - 25);
      const match = { ...candidate(layer), snippet: text.slice(offset, offset + 96) };
      room -= bytes(match) + 1;
      if (room < 0) break;
      matches.push(match);
    }
    return failure(deck, "match_count_mismatch", message,
      "Scope componentIds to the intended matches. Correct expectedMatches or remove count limits and set all:true only if every match is intended.",
      { opIndex: index, matchCount: error.matchCount, matches, truncated: matches.length < error.matches.length });
  }
  const slideIndex = ("slideIndex" in op ? op.slideIndex : undefined) ?? ("selector" in op ? op.selector?.slideIndex : undefined) ?? 0;
  const layers = deck.slides[slideIndex]?.components ?? [];
  const ids = new Set(layers.map(c => c.id));
  const local = error.matches.filter(c => ids.has(c.id));
  const candidates = closest(local.length ? local : layers, error.query).map(candidate);
  if (message.includes("No clear slot")) {
    return failure(deck, "placement_conflict", message,
      "Use the suggested position, reduce the size, or place below the anchor with autoShiftBelow:true.",
      { opIndex: index, slideIndex, candidates });
  }
  return failure(deck, "target_error", message,
    "Choose the intended candidate by label and bounds. Use its exact ID for the target, matchStyleFrom or place.relativeTo. Check slideIndex if missing.",
    { opIndex: index, slideIndex, candidates });
}
