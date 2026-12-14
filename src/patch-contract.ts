import { compileHtmlBlock } from "./block-compiler.ts";
import type { PatchOp, PatchResult } from "./patch.ts";
import { slideSize, type Deck } from "./types.ts";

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
  for (const op of ops) {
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
        if (!op.html?.trim() || !sizes[i]) throw new Error(`Provide a nonempty fragment and valid slideIndex (received ${i}).`);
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
