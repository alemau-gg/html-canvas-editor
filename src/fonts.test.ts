import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fontFamilyForWeight,
  isolateFontFacesByWeight,
  isolatedFamilyName,
  prepareDeckFonts,
} from "./flatten.ts";
import type { Deck } from "./types.ts";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./types.ts";

test("isolates each @font-face family by weight", () => {
  const css = [
    "@font-face{font-family:BrandSans;src:url(a);font-weight:400;font-style:normal}",
    "@font-face{font-family:BrandSans;src:url(b);font-weight:500;font-style:normal}",
    "@font-face{font-family:BrandSans;src:url(c);font-weight:700;font-style:normal}",
  ].join("\n");
  const out = isolateFontFacesByWeight(css);
  assert.match(out, /font-family:"BrandSans-400"/);
  assert.match(out, /font-family:"BrandSans-500"/);
  assert.match(out, /font-family:"BrandSans-700"/);
  assert.equal(out.includes("font-family:BrandSans;"), false);
  // Idempotent.
  assert.equal(isolateFontFacesByWeight(out), out);
});

test("points text stacks at the weight-specific face", () => {
  assert.equal(isolatedFamilyName("BrandSans", 500), "BrandSans-500");
  assert.equal(isolatedFamilyName("BrandSans-500", 500), "BrandSans-500");
  assert.equal(isolatedFamilyName("Inter", 700), "Inter");
  assert.equal(
    fontFamilyForWeight("BrandSans, Arial, sans-serif", 500),
    '"BrandSans-500", Arial, sans-serif',
  );
  assert.equal(fontFamilyForWeight("Inter, system-ui, sans-serif", 600), "Inter, system-ui, sans-serif");
});

test("prepareDeckFonts remaps subsetted custom fonts on the deck", () => {
  const deck: Deck = {
    title: "Survey",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    source: "user",
    updatedAt: new Date().toISOString(),
    fontCss:
      "@font-face{font-family:BrandSans;src:url(a);font-weight:500;font-style:normal}",
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#fff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Quarterly Overview",
            x: 0,
            y: 0,
            width: 200,
            height: 24,
            opacity: 1,
            text: "Quarterly Overview",
            fontWeight: 500,
            fontFamily: "BrandSans, Arial, sans-serif",
          },
        ],
      },
    ],
  };
  prepareDeckFonts(deck);
  assert.match(deck.fontCss ?? "", /font-family:"BrandSans-500"/);
  assert.equal(deck.slides[0]?.components[0]?.fontFamily, '"BrandSans-500", Arial, sans-serif');
  prepareDeckFonts(deck);
  assert.equal(deck.slides[0]?.components[0]?.fontFamily, '"BrandSans-500", Arial, sans-serif');
});

import { rewriteInlineHtmlFonts } from "./flatten.ts";

test("isolateFontFacesByWeight maps keyword weights and preserves variable font ranges", () => {
  const css = [
    "@font-face{font-family:CorpSans;src:url(a);font-weight:normal;font-style:normal}",
    "@font-face{font-family:CorpSans;src:url(b);font-weight:bold;font-style:normal}",
    "@font-face{font-family:VarSans;src:url(c);font-weight:100 900;font-style:normal}",
  ].join("\n");
  const out = isolateFontFacesByWeight(css);
  assert.match(out, /font-family:"CorpSans-400"/);
  assert.match(out, /font-family:"CorpSans-700"/);
  assert.match(out, /font-family:VarSans;/);
  assert.equal(out.includes("VarSans-"), false);
  assert.equal(isolateFontFacesByWeight(out), out);
});

test("rewriteInlineHtmlFonts maps inline bold/weight runs to isolated weight-specific faces idempotently", () => {
  const available = new Map<string, Set<number>>([
    ["BrandSans", new Set([400, 700])],
    ["SemiOnly", new Set([400, 600])],
  ]);
  const variableFamilies = new Set(["varsans"]);

  const input = 'Regular <strong>Bold</strong> and <b>B</b> and <span style="color:#111;font-weight:700">SpanBold</span>';
  const once = rewriteInlineHtmlFonts(input, '"BrandSans-400", Arial, sans-serif', 400, available, variableFamilies);
  assert.match(once, /<strong style="font-family:'BrandSans-700', Arial, sans-serif">Bold<\/strong>/);
  assert.match(once, /<b style="font-family:'BrandSans-700', Arial, sans-serif">B<\/b>/);
  assert.match(once, /<span style="color:#111;font-weight:700;font-family:'BrandSans-700', Arial, sans-serif">SpanBold<\/span>/);
  // Idempotent on second call
  const twice = rewriteInlineHtmlFonts(once, '"BrandSans-400", Arial, sans-serif', 400, available, variableFamilies);
  assert.equal(twice, once);

  // Closest same-band weight when 700 is absent (uses 600)
  const semi = rewriteInlineHtmlFonts("Text <strong>Semi</strong>", '"SemiOnly-400", sans-serif', 400, available, variableFamilies);
  assert.match(semi, /font-family:'SemiOnly-600', sans-serif/);

  // Variable families are untouched
  const varOut = rewriteInlineHtmlFonts("Text <strong>Var</strong>", "VarSans, sans-serif", 400, available, variableFamilies);
  assert.equal(varOut, "Text <strong>Var</strong>");
});

test("prepareDeckFonts rewrites both component fontFamily and inline strong html", () => {
  const deck: Deck = {
    title: "Inline Bold Test",
    width: SLIDE_WIDTH,
    height: SLIDE_HEIGHT,
    source: "user",
    updatedAt: new Date().toISOString(),
    fontCss: [
      "@font-face{font-family:BrandSans;src:url(reg);font-weight:400;font-style:normal}",
      "@font-face{font-family:BrandSans;src:url(bold);font-weight:700;font-style:normal}",
    ].join("\n"),
    slides: [
      {
        id: "s1",
        name: "Slide 1",
        background: "#fff",
        components: [
          {
            id: "t1",
            type: "text",
            name: "Body",
            x: 20,
            y: 20,
            width: 400,
            height: 40,
            opacity: 1,
            text: "Normal Bold",
            html: "Normal <strong>Bold</strong>",
            fontWeight: 400,
            fontFamily: "BrandSans, Arial, sans-serif",
          },
        ],
      },
    ],
  };

  prepareDeckFonts(deck);
  assert.equal(deck.slides[0]?.components[0]?.fontFamily, '"BrandSans-400", Arial, sans-serif');
  assert.match(deck.slides[0]?.components[0]?.html ?? "", /font-family:'BrandSans-700', Arial, sans-serif/);
});
