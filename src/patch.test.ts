import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.ts";
import { applyCanvasPatch, type Layer, type PatchOp } from "./patch.ts";
import { defaultComponent, emptyDeck, emptySlide, type Deck } from "./types.ts";
import { deckStore } from "./store.ts";
import { htmlToDeck } from "./html.ts";
import { resolveHostedDeckFromToolResult } from "./hosted-bridge.ts";

function fixture(n = 4) {
  const deck = emptyDeck("Quarterly report");
  deck.slides[0].components = Array.from({ length: n }, (_, i) => ({
    ...defaultComponent("text", 50, i * 100), id: `t${i}`, text: `Revenue ${i}`, color: "#ABC", name: `Heading ${i}`,
  }));
  return deck;
}
const layers = (d: Deck, page = 0) => d.slides[page].components as Layer[];
const ids = (d: Deck, page = 0) => layers(d, page).map(c => c.id);
const patch = (deck: Deck, ...ops: PatchOp[]) => applyCanvasPatch(deck, ops).deck;

test("update_element clears stale inline formatting and optional fields without dropping other metadata", () => {
  const input = fixture();
  input.rawHtml = "<h1>stale</h1>";
  Object.assign(layers(input)[0], { html: "<b>original</b>", richHtml: "<b>original</b>", href: "#a", groupId: "g", background: "red", boxShadow: "none", paddingTop: 13, custom: { keep: true } });
  const before = structuredClone(input);
  const deck = patch(input, { op: "update_element", id: "t0", set: { text: "Edited", x: 4, padding: 5, groupId: null, href: null, background: null, boxShadow: null }, delta: { dx: 8, dy: 7, dw: -20, dh: 6 } });
  const c = layers(deck)[0];
  assert.deepEqual([c.text, c.x, c.y, c.width, c.height], ["Edited", 12, 7, 420, 70]);
  for (const key of ["html", "richHtml", "background", "groupId", "href", "boxShadow", "paddingTop"]) assert.ok(!(key in c));
  assert.equal(deck.rawHtml, undefined);
  assert.deepEqual(Reflect.get(c, "custom"), { keep: true });
  assert.deepEqual(input, before);
  assert.deepEqual(layers(deck)[1], layers(input)[1]);
  const rich = patch(deck, { op: "update_element", id: "t0", set: { text: "Bold", richHtml: "<b>Bold</b>" } });
  assert.equal(layers(rich)[0].html, "<b>Bold</b>");
});

test("bulk_update combines substring, style, region and group across pages; slideIndex restricts scope", () => {
  const input = fixture();
  input.slides.push(emptySlide());
  layers(input, 1).push({ ...layers(input)[2], id: "other" });
  for (const c of input.slides.flatMap(s => s.components)) c.groupId = "g";
  const { deck, results } = applyCanvasPatch(input, [{ op: "bulk_update", where: { color: "#abc", types: ["text"], groupId: "g", minFontSize: 36, maxFontSize: 38, region: { minY: 201, maxY: 220 }, query: "REVENUE" }, set: { color: "red" }, delta: { dy: 10 } },
    { op: "bulk_update", slideIndex: 1, where: { fontFamily: layers(input)[0].fontFamily }, set: { fontSize: 40 } }]);
  assert.deepEqual(results.map(r => r.updated), [["t2", "other"], ["other"]]);
  assert.equal(layers(deck)[2].y, 210);
  assert.equal(layers(deck, 1)[0].fontSize, 40);
});

test("find_replace counts visible matches once, preserves tags, attributes and comments and escapes replacement text", () => {
  const input = fixture(2);
  const markup = '<a href="/old" title="old > old"><b>OLD</b></a> old folder<!--old-->';
  Object.assign(layers(input)[0], { text: "OLD old folder", richHtml: markup });
  layers(input)[1].text = "old";
  const { deck, results } = applyCanvasPatch(input, [{ op: "find_replace", find: "old", replace: "A&B <x>", wholeWord: true }]);
  assert.equal(results[0].matches, 3);
  assert.deepEqual(results[0].updated, ["t0", "t1"]);
  assert.equal(layers(deck)[0].richHtml, '<a href="/old" title="old > old"><b>A&amp;B &lt;x&gt;</b></a> A&amp;B &lt;x&gt; folder<!--old-->');
  assert.equal(layers(deck)[0].text, "A&B <x> A&B <x> folder");
  const regex = applyCanvasPatch(fixture(), [{ op: "find_replace", find: "Revenue ([12])", replace: "Total $1", regex: true, caseSensitive: true }]);
  assert.equal(regex.results[0].matches, 2);
  assert.equal(layers(regex.deck)[2].text, "Total 2");
});

test("add_element creates editor-native defaults, maps box and preserves requested IDs and ordering", () => {
  const { deck, results } = applyCanvasPatch(emptyDeck(), [
    { op: "add_element", element: { type: "image", src: "photo.jpg" } },
    { op: "add_element", index: 0, element: { id: "frame", type: "box", x: 12, shadow: "0 1px 5px black" } },
    { op: "add_element", element: { type: "input", placeholder: "Notes" } },
    { op: "add_element", element: { type: "html", html: "<p>OK</p><script>gone()</script>" } },
  ]);
  assert.deepEqual(layers(deck).map(c => c.type), ["container", "image", "input", "html"]);
  assert.equal(layers(deck)[0].boxShadow, "0 1px 5px black");
  assert.equal(layers(deck)[3].html, "<p>OK</p>");
  assert.equal(results[0].created![0], layers(deck)[1].id);
  assert.equal(new Set(ids(deck)).size, 4);
});

test("shift_region moves endpoints and bounds together, honors exclusions, range and free mode sizing", () => {
  const input = fixture();
  const arrow = defaultComponent("arrow", 100, 120);
  layers(input).push(arrow);
  const op: PatchOp = { op: "shift_region", fromY: 100, toY: 200, dy: 40, dx: -5, excludeIds: ["t1"] };
  const deck = patch(input, op);
  const after = layers(deck).at(-1)!;
  for (const k of ["x", "x1", "x2"] as const) assert.equal(after[k], arrow[k]! - 5);
  for (const k of ["y", "y1", "y2"] as const) assert.equal(after[k], arrow[k]! + 40);
  assert.deepEqual(layers(deck).slice(0, 4).map(c => c.y), [0, 100, 240, 300]);
  assert.equal(deck.slides[0].height, 1120);
  assert.equal(patch(input, { ...op, adjustPageHeight: false }).slides[0].height, undefined);
  assert.equal(patch({ ...input, mode: "slide" }, op).slides[0].height, undefined);
});

test("insert_html_block lays out styled grid at given origin, retains fonts, strips scripts and shifts below once", () => {
  const input = fixture();
  input.fontCss = "/* original */";
  const html = `<style>@import url("https://fonts.googleapis.com/css2?family=Inter");.band{display:grid;grid-template-columns:repeat(3,1fr);background:#123456}</style>
    <script type="application/json" id="deck-data">bad()</script><div class="band"><p>One</p><p>Two</p><p>Three</p></div><SCRIPT>bad()</SCRIPT>`;
  const { deck, results } = applyCanvasPatch(input, [{ op: "insert_html_block", x: 20, y: 100, width: 600, groupId: "band", html, shiftBelow: true }]);
  const inserted = layers(deck).slice(4);
  assert.equal(inserted.length, 4);
  assert.deepEqual([inserted[0].x, inserted[0].y, inserted[0].width], [20, 100, 600]);
  assert.ok(inserted.every(c => c.groupId === "band"));
  assert.ok(inserted[1].x < inserted[2].x && inserted[2].x < inserted[3].x);
  const shift = results[0].blockHeight! + 24;
  assert.equal(layers(deck)[0].y, 0);
  assert.equal(layers(deck)[1].y, 100 + shift);
  assert.equal(deck.slides[0].height, 1080 + shift);
  assert.match(deck.fontCss!, /family=Inter[\s\S]*original/);
  assert.doesNotMatch(JSON.stringify(deck), /bad\(\)|<script/i);
});

test("group, duplicate with remapped groups, ungroup, delete by ids/group/region", () => {
  const { deck, results } = applyCanvasPatch(fixture(), [
    { op: "group_elements", ids: ["t0", "t1"], groupId: "pair" },
    { op: "add_slide" },
    { op: "duplicate_elements", ids: ["t0", "t1", "t2"], dx: 10, dy: 20, targetSlideIndex: 1 },
    { op: "ungroup_elements", ids: ["t0"] },
    { op: "delete_elements", groupId: "pair" },
    { op: "delete_elements", region: { minY: 280 } },
    { op: "delete_elements", ids: ["t2"] },
  ]);
  assert.deepEqual(ids(deck), ["t0"]);
  assert.equal(layers(deck)[0].groupId, undefined);
  assert.deepEqual(ids(deck, 1), results[2].created);
  const [a, b, c] = layers(deck, 1);
  assert.ok(a.groupId && a.groupId !== "pair" && a.groupId === b.groupId);
  assert.equal(c.groupId, undefined);
  assert.deepEqual([b.x, b.y], [60, 120]);
});

test("reorder_elements moves runs without changing relative order", () => {
  for (const [action, order] of [["bring_forward", "0312"], ["send_backward", "1203"], ["bring_to_front", "0312"], ["send_to_back", "1203"], ["move_to", "0123"]] as const) {
    assert.deepEqual(ids(patch(fixture(), { op: "reorder_elements", ids: ["t2", "t1"], action, index: 1 })), [...order].map(i => `t${i}`));
  }
});

test("update_table edits native cells and inserts/removes at specified row and column indices", () => {
  const input = patch(emptyDeck(), { op: "add_element", element: { type: "table", id: "table1", table: [["A", "B"], [1, 2]] } });
  const changed = patch(input,
    { op: "update_table", id: "table1", action: "set_cell", row: 1, col: 1, value: 3 },
    { op: "update_table", id: "table1", action: "set_cells", cells: [{ row: 0, col: 1, value: "New" }, { row: 0, col: 0, value: "Old" }] },
    { op: "update_table", id: "table1", action: "add_row", index: 1, values: [4, 5] },
    { op: "update_table", id: "table1", action: "add_col", index: 0, values: ["First", 6, 7] });
  const read = (d: Deck) => layers(d).filter(c => c.type === "text").sort((a,b) => a.y - b.y || a.x - b.x).map(c => c.text);
  assert.deepEqual(read(changed), ["First", "Old", "New", "6", "4", "5", "7", "1", "3"]);
  const reduced = patch(changed, { op: "update_table", id: "table1", action: "remove_row", index: 1 },
    { op: "update_table", id: layers(changed)[0].groupId!, action: "remove_col", index: 0 },
    { op: "find_replace", find: "New", replace: "Total" });
  assert.deepEqual(read(reduced), ["Old", "Total", "1", "3"]);
  assert.deepEqual(ids(reduced), ids(input));
  assert.equal(layers(reduced)[0].height, layers(input)[0].height);
  assert.equal(layers(reduced)[0].width, layers(input)[0].width);
  assert.throws(() => patch(input, { op: "update_table", id: "table1", action: "set_cell", row: 2, col: 0, value: "bad" }), /outside/);
});

test("update_table supports imported HTML tables and standalone editor cell groups", () => {
  const input = htmlToDeck("<body><table><tr><td>One</td><td>Two</td></tr></table></body>");
  const [frame, a, b] = layers(input);
  const updated = patch(input, { op: "update_element", id: frame.id, set: { table: [[1,2]] } });
  assert.equal(layers(updated)[1].text, "1");
  input.slides[0].components = [a,b];
  assert.equal(layers(patch(input, { op: "update_table", id: a.id, action: "set_cell", row: 0, col: 1, value: "new" }))[1].text, "new");
});

test("slide and deck operations preserve content with fresh layer and slide IDs", () => {
  const deck = patch(fixture(), { op: "update_deck", mode: "slide", title: "Deck" },
    { op: "update_slide", name: "First", width: 1000, height: 600, background: "blue" },
    { op: "add_slide", index: 0, name: "Blank" }, { op: "duplicate_slide", slideIndex: 1, name: "Copy" },
    { op: "reorder_slides", order: [2, 0, 1] }, { op: "delete_slide", slideIndex: 1 });
  assert.equal(deck.title, "Deck");
  assert.equal(deck.mode, "slide");
  assert.deepEqual(deck.slides.map(s => s.name), ["Copy", "First"]);
  assert.notEqual(deck.slides[0].id, deck.slides[1].id);
  assert.equal(deck.slides[0].background, "blue");
  assert.equal(new Set([...ids(deck), ...ids(deck, 1)]).size, 8);
});

test("failed operations and invalid selectors roll back atomically", () => {
  const input = fixture(), before = structuredClone(input);
  const failures: PatchOp[] = [
    { op: "delete_slide", slideIndex: 0 }, { op: "delete_elements" }, { op: "add_element", element: { id: "t0", type: "text" } },
    { op: "update_element", id: "t0", delta: { dw: -999 } }, { op: "delete_elements", ids: ["t0", "missing"] },
    { op: "bulk_update", where: { ids: ["missing"] }, set: { color: "red" } }, { op: "reorder_slides", order: [0, 0] },
    { op: "find_replace", find: "[", replace: "", regex: true }, { op: "update_slide", slideIndex: 1, name: "oops" },
    { op: "reorder_elements", ids: ["t0"], action: "move_to", index: 4 },
  ];
  for (const op of failures) {
    assert.throws(() => patch(input, { op: "update_element", id: "t0", set: { text: "failed" } }, op), /ops\[1\]/);
    assert.deepEqual(input, before);
  }
  assert.throws(() => patch(input));
  assert.throws(() => applyCanvasPatch(input, Array(101).fill({ op: "update_deck", title: "Title" })));
});

async function connect(t: import("node:test").TestContext) {
  const server = createServer();
  const client = new Client({ name: "patch-tests", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => { await Promise.all([server.close(), client.close()]); });
  return (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }).then(result => CallToolResultSchema.parse(result));
}
const bytes = (result: unknown) => Buffer.byteLength(JSON.stringify(result));

test("MCP read_canvas stays compact and paginates 250 layers without losing records", async t => {
  const call = await connect(t);
  const input = fixture(250);
  for (const c of layers(input)) c.text += " live report ".repeat(100);
  const { id: deckId } = deckStore.create(input, "user");
  const response = await call("read_canvas");
  assert.ok(!response.isError);
  assert.equal(response.structuredContent?.deckId, deckId);
  assert.equal(response.structuredContent?.total, 250);
  assert.equal(response.structuredContent?.lastEditedBy, "user");
  assert.equal(response.structuredContent?.nextOffset, 120);
  assert.ok(!("html" in response.structuredContent!));
  assert.ok(!("deck" in response.structuredContent!));
  assert.ok(bytes(response) < 25_000);
  t.diagnostic(`250 layers: ${bytes(response)} bytes`);
  const last = await call("read_canvas", { deckId, offset: 240, limit: 10 });
  assert.equal(last.structuredContent?.returned, 10);
  assert.equal(last.structuredContent?.nextOffset, undefined);
  assert.match(JSON.stringify(last.content), /id=t249/);
  assert.doesNotMatch(JSON.stringify(last.content), /id=t239/);
  const html = await call("read_canvas", { deckId, includeHtml: true });
  assert.ok(bytes(html) < 40_000);
  assert.equal(html.structuredContent?.htmlTruncated, true);
  assert.match(JSON.stringify(html.content), /export_slides_html/);
});

test("MCP read_canvas combines filters, returns full requested layer JSON and preserves hosted recovery", async t => {
  const call = await connect(t);
  const input = fixture();
  input.slides.push(emptySlide());
  const detail = { ...layers(input)[0], id: "precise", groupId: "chapter", text: "rich".repeat(140), richHtml: "<b>special</b>", href: "#details", interaction: { action: "jump" }, borderColor: "#000", boxShadow: "0 0 1px #fff" };
  layers(input, 1).push(detail, defaultComponent("image", 10, 10));
  const deck = deckStore.create(input, "user");
  const deckId = deck.id!;
  for (const query of ["SPECIAL", "Details", "CHAPTER", "Precise"]) {
    const result = await call("read_canvas", { deckId, slideIndex: 1, types: ["text"], region: { minX: 70, minY: 20, maxY: 40 }, query, componentIds: ["precise"] });
    assert.equal(result.structuredContent?.total, 1);
    assert.deepEqual(result.structuredContent?.components, [detail]);
  }
  const miss = await call("read_canvas", { deckId, slideIndex: 1, region: { minY: 70 }, types: ["text"] });
  assert.equal(miss.structuredContent?.total, 0);
  const outcome = await resolveHostedDeckFromToolResult({
    result: { structuredContent: { deckId } }, serverBase: "", hostConnected: true,
    fetchDeckById: async () => null,
    callReadCanvasTool: async id => {
      const read = await call("read_canvas", { deckId: id, includeDeck: true });
      return { structuredContent: read.structuredContent };
    },
  });
  assert.deepEqual(outcome, { status: "loaded", deck });
});

test("MCP patch_canvas checks expectedRevision, rejects invalid batches and emits exactly one live event on success", async t => {
  const call = await connect(t);
  const initial = deckStore.create(fixture(), "user");
  const deckId = initial.id!;
  const events: Deck[] = [];
  t.after(deckStore.subscribe(deckId, deck => events.push(deck)));
  const ops = [{ op: "update_element", id: "t1", set: { text: "new text" } }];
  const stale = await call("patch_canvas", { deckId, expectedRevision: 0, ops });
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale.content), /current revision 1.*read_canvas/);
  for (const bad of [
    { op: "delete_elements", ids: ["missing"] }, { op: "update_slide", slideIndex: 100, name: "Oops" },
    { op: "bulk_update", where: { typo: "bad" }, set: { color: "red" } },
    { op: "update_element", id: "t1", set: { opacity: 2 } },
  ]) {
    const failed = await call("patch_canvas", { deckId, ops: [...ops, bad] });
    assert.equal(failed.isError, true);
    assert.strictEqual(deckStore.get(deckId), initial);
  }
  assert.equal(events.length, 0);
  const success = await call("patch_canvas", { expectedRevision: 1, ops: [...ops, { op: "find_replace", find: "new", replace: "final" }] });
  assert.ok(!success.isError, JSON.stringify(success.content));
  assert.equal(success.structuredContent?.deckId, deckId);
  assert.equal(success.structuredContent?.revision, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "agent");
  assert.equal(layers(events[0])[1].text, "final text");
  assert.deepEqual(success.structuredContent?.results, [{ op: "update_element", updated: ["t1"] }, { op: "find_replace", matches: 1, updated: ["t1"] }]);
});

test("MCP patch_canvas caps a 100-operation response with 25,000 affected layer references", async t => {
  const call = await connect(t);
  const { id: deckId } = deckStore.create(fixture(250), "user");
  const ops = Array.from({ length: 100 }, () => ({ op: "bulk_update", where: {}, delta: { dy: 1 } }));
  const response = await call("patch_canvas", { deckId, ops });
  assert.ok(!response.isError, JSON.stringify(response.content));
  assert.ok(bytes(response) < 10_000);
  assert.equal((response.structuredContent?.results as PatchOp[]).length, 100);
  assert.equal(layers(deckStore.get(deckId)!)[0].y, 100);
  t.diagnostic(`100 operations: ${bytes(response)} bytes`);
});

test("MCP reads oversized Unicode component details without truncation or Chat V2 offloading", async t => {
  const call = await connect(t);
  const input = fixture(1);
  layers(input)[0].text = '“Résumé”\n"🖼️"'.repeat(5000);
  const { id: deckId } = deckStore.create(input, "user");
  let json = "", detailOffset: unknown = 0;
  do {
    const result = await call("read_canvas", { deckId, componentIds: ["t0"], detailOffset });
    assert.ok(bytes(result) < 40_000);
    const chunk = result.structuredContent?.detailChunk;
    assert.ok(typeof chunk === "string" && chunk.length);
    json += chunk;
    detailOffset = result.structuredContent?.nextDetailOffset;
    if (detailOffset !== undefined) assert.equal(detailOffset, json.length);
  } while (detailOffset !== undefined);
  assert.deepEqual(JSON.parse(json), layers(input)[0]);
});
