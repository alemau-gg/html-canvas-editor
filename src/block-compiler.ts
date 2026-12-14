import { readFileSync } from "node:fs";
import puppeteer, { type Browser, type HTTPRequest } from "puppeteer-core";
import { normalizeBlock } from "./block-compiler-entry.ts";
import { extractImportUrls, getCustomFontUrls, getExtraFontHosts, isAllowedFontUrl } from "./fonts.ts";
import { decodeHtmlEntities, htmlToDeck } from "./html.ts";
import { findChromiumExecutable } from "./pdf.ts";
import { safeHref, type CompiledHtmlBlock } from "./types.ts";
export type { CompiledHtmlBlock } from "./types.ts";

export interface CompileHtmlBlockOptions {
  html: string;
  width?: number;
  maxWidth?: number;
  pageWidth?: number;
  pageHeight?: number;
  fontUrls?: string[];
  baseFontFamily?: string;
  timeoutMs?: number;
  disableChromium?: boolean;
}

// First pass before either parser. The browser additionally parses into an
// inert document and removes active nodes/attributes before mounting them.
function cleanFragment(html: string): string {
  return html
    .replace(/<(script|iframe|object|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<\/?(?:script|iframe|object|embed|base|meta)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, "")
    .replace(/<[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag =>
      tag.replace(/([\s/]+)([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
        (attr, _, raw, d, s, u) => {
          const key = raw.toLowerCase();
          if (key.startsWith("on") || key === "srcdoc") return "";
          if (["href", "xlink:href", "data-href", "formaction", "action"].includes(key)) {
            if (!safeHref(decodeHtmlEntities(d ?? s ?? u ?? ""))) return "";
          }
          return attr;
        }));
}

let browser: Promise<Browser> | undefined;
let harness: string | undefined;
let idle: NodeJS.Timeout | undefined;
let queue = Promise.resolve();

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const job = queue.then(work);
  queue = job.then(() => {}, () => {});
  return job;
}

async function getBrowser() {
  if (!browser) {
    browser = puppeteer.launch({
      executablePath: findChromiumExecutable(), headless: true, pipe: true,
      handleSIGTERM: false, handleSIGINT: false,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none",
        "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    // Keep the pending launch shared even if the first caller times out.
    const pending = browser;
    const reset = () => { if (browser === pending) browser = undefined; };
    void pending.then(instance => instance.once("disconnected", reset), reset);
  }
  return browser;
}

export function closeBlockCompiler(): Promise<void> {
  return enqueue(async () => {
    clearTimeout(idle);
    const current = await browser?.catch(() => undefined);
    browser = undefined;
    await current?.close().catch(() => current.process()?.kill("SIGKILL"));
  });
}

function allowedFont(url: string, hosts: string[]) {
  if (!isAllowedFontUrl(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password && hosts.includes(parsed.hostname);
  } catch {
    return false;
  }
}

// No browser network access: fulfill only allowlisted styles/fonts here. One
// shared deadline covers stylesheet imports, font files and slow response bodies.
async function intercept(req: HTTPRequest, hosts: string[], signal: AbortSignal, warnings: Set<string>) {
  const url = req.url();
  if (/^(data|blob):/.test(url)) return req.continue();
  if (!["stylesheet", "font"].includes(req.resourceType()) || !allowedFont(url, hosts)) return req.abort();
  try {
    const response = await fetch(url, {
      redirect: "error", signal, headers: { "User-Agent": req.headers()["user-agent"] },
    });
    if (!response.ok) throw new Error("Font unavailable");
    await req.respond({
      status: 200, body: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? undefined,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch {
    warnings.add("Some fonts were unavailable. Similar fonts were used instead.");
    if (!req.isInterceptResolutionHandled()) await req.abort();
  }
}

async function measure(options: CompileHtmlBlockOptions, hosts: string[], signal: AbortSignal) {
  harness ??= readFileSync(new URL("../dist/block-compiler.iife.js", import.meta.url), "utf8");
  const instance = await getBrowser();
  signal.throwIfAborted();
  const context = await instance.createBrowserContext();
  let closing: Promise<void> | undefined;
  const dispose = () => closing ??= context.close().catch(() => {});
  signal.addEventListener("abort", dispose, { once: true });
  try {
    signal.throwIfAborted();
    const page = await context.newPage();
    if (options.pageWidth && options.pageHeight) {
      await page.setViewport({ width: options.pageWidth, height: options.pageHeight });
    }
    const warnings = new Set<string>();
    await page.setRequestInterception(true);
    const sources = hosts.filter(h => /^[a-z0-9.-]+$/.test(h)).map(h => `http://${h}:* https://${h}:*`).join(" ");
    const csp = `default-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob:; ` +
      `style-src 'unsafe-inline' data: blob: ${sources}; font-src data: blob: ${sources}`;
    await page.setContent(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><body>`);
    await page.evaluate(harness);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(800)]);
    page.on("request", req => { void intercept(req, hosts, deadline, warnings).catch(() => {}); });
    const block = await page.evaluate(input => window.__compileHtmlBlock(input), { ...options, fontHosts: hosts });
    block.fontUrls = block.fontUrls.filter(url => allowedFont(url, hosts));
    block.warnings.push(...warnings);
    return { ...block, compiler: "chromium" as const };
  } finally {
    signal.removeEventListener("abort", dispose);
    await dispose();
  }
}

function fallback(options: CompileHtmlBlockOptions, hosts: string[], warning: string): CompiledHtmlBlock {
  const width = options.width ?? options.maxWidth;
  try {
    const deck = htmlToDeck(`<body style="width:${width}px"><div style="position:absolute;left:0;top:0;width:${width}px">${options.html}</div></body>`);
    const components = deck.slides[0]?.components ?? [];
    for (const c of components) if (c.html) c.html = cleanFragment(c.html);
    const urls = [...(options.fontUrls ?? []), ...extractImportUrls(deck.fontCss ?? "")];
    return { ...normalizeBlock(components), compiler: "fallback", warnings: [warning],
      fontUrls: [...new Set(urls.filter(url => allowedFont(url, hosts)))] };
  } catch {
    return { ...normalizeBlock([]), compiler: "fallback", warnings: [warning, "No content could be imported."] };
  }
}

export async function compileHtmlBlock(options: CompileHtmlBlockOptions): Promise<CompiledHtmlBlock> {
  const hosts = ["fonts.googleapis.com", "fonts.gstatic.com", ...getExtraFontHosts()];
  const urls = [...getCustomFontUrls(), ...(options.fontUrls ?? [])];
  const maxWidth = options.maxWidth && options.maxWidth > 0 ? options.maxWidth : 1200;
  const input = {
    ...options, html: cleanFragment(options.html), maxWidth,
    width: options.width && options.width > 0 ? Math.min(options.width, maxWidth) : undefined,
    fontUrls: [...new Set(urls.filter(url => allowedFont(url, hosts)))],
  };
  if (options.disableChromium) return fallback(input, hosts, "Browser layout was disabled. Spacing is approximate.");
  return enqueue(async () => {
    clearTimeout(idle);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4000);
    const { signal } = controller;
    try {
      return await Promise.race([
        measure(input, hosts, signal),
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      ]);
    } catch {
      return fallback(input, hosts, signal.aborted
        ? "Browser layout took too long. Spacing is approximate."
        : "Browser layout was unavailable. Spacing is approximate.");
    } finally {
      clearTimeout(timer);
      idle = setTimeout(() => void closeBlockCompiler(), 300_000).unref();
    }
  });
}
