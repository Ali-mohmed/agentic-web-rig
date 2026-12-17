// The Arabic readiness gate: four deterministic checks, no model involved.
// A page is fetched, re-rendered in a sandboxed frame in this browser, and measured.

export const VERSION = "1.0.0";
export const VIEWPORT = { width: 1280, height: 2400 };

const AR = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_TOKEN = /^[\u0620-\u064A\u0640\u066E-\u06D3\u0671-\u06D5\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+$/;
const DIGIT_TOKEN = /^[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9.,:\/\u2013\-\u066B\u066C]*$/;
const ARABIC_LETTERS = /[\u0620-\u064A\u066E-\u06D3\u0671-\u06D5\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

const PROXIES = [
  { name: "allorigins", url: (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u) },
  { name: "codetabs", url: (u) => "https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(u) },
  { name: "corsproxy", url: (u) => "https://corsproxy.io/?url=" + encodeURIComponent(u) },
];

export function normaliseUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

async function getText(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch a page's HTML. Same origin first, then a free public CORS relay. */
export async function fetchDocument(url, opts = {}) {
  const perTry = opts.timeoutMs || 9000;
  const attempts = [];
  const local = typeof location !== "undefined" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  if (local) attempts.push({ name: "local-relay", url: location.origin + "/proxy?url=" + encodeURIComponent(url) });
  attempts.push({ name: "direct", url });
  for (const p of PROXIES) attempts.push({ name: p.name, url: p.url(url) });

  for (const a of attempts) {
    try {
      const html = await getText(a.url, perTry);
      if (!html || html.length < 40) throw new Error("empty body");
      return { html, via: a.name, finalUrl: url, bytes: html.length };
    } catch (err) {
      attempts.push; // keep going
      a.error = String(err && err.message ? err.message : err);
    }
  }
  const detail = attempts.map((a) => a.name + ": " + (a.error || "failed")).join("; ");
  throw new Error("Could not fetch the page. " + detail);
}

function sanitise(html, baseUrl) {
  let out = html;
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  out = out.replace(/<script\b[^>]*\/?>/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*'[^']*'/gi, "");
  out = out.replace(/<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
  const base = '<base href="' + baseUrl.replace(/"/g, "&quot;") + '">';
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + base);
  else out = base + out;
  return out;
}

async function renderFrame(html, baseUrl, viewport) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText =
    "position:fixed;left:-20000px;top:0;border:0;visibility:visible;width:" +
    viewport.width + "px;height:" + viewport.height + "px;";
  frame.srcdoc = sanitise(html, baseUrl);
  document.body.appendChild(frame);
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    frame.addEventListener("load", finish, { once: true });
    setTimeout(finish, 12000);
  });
  const doc = frame.contentDocument;
  if (!doc || !doc.body) throw new Error("The page could not be rendered for measurement.");
  try {
    if (doc.fonts && doc.fonts.ready) await Promise.race([doc.fonts.ready, new Promise((r) => setTimeout(r, 4000))]);
  } catch {}
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 400));
  return { frame, doc };
}

// ---------- measurement helpers ----------

function charRect(doc, node, start, end) {
  const r = doc.createRange();
  try { r.setStart(node, start); r.setEnd(node, end); } catch { return null; }
  const rects = r.getClientRects();
  for (const rect of rects) if (rect.width > 0 || rect.height > 0) return rect;
  return rects[0] || null;
}

function firstLineEnd(doc, node, limit) {
  const first = charRect(doc, node, 0, 1);
  if (!first) return 0;
  let end = 1;
  for (let i = 1; i < Math.min(node.length, limit); i += 1) {
    const rect = charRect(doc, node, i, i + 1);
    if (!rect) break;
    if (Math.abs(rect.top - first.top) > 3) break;
    end = i + 1;
  }
  return end;
}

function visible(el) {
  const cs = el.ownerDocument.defaultView.getComputedStyle(el);
  if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
  return el.getClientRects().length > 0;
}

function collectText(doc, max) {
  const out = [];
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "TITLE", "OPTION", "SVG"]);
  while (walker.nextNode() && out.length < max) {
    const node = walker.currentNode;
    const text = node.nodeValue || "";
    if (!text.trim()) continue;
    const hasArabic = AR.test(text);
    if (!hasArabic && !/[0-9\u0660-\u0669\u06F0-\u06F9]/.test(text)) continue;
    const el = node.parentElement;
    if (!el || skip.has(el.tagName) || !visible(el)) continue;
    out.push({ node, el, text, hasArabic });
  }
  return out;
}

function cssPath(el) {
  const parts = [];
  let cur = el;
  for (let i = 0; i < 4 && cur && cur.nodeType === 1 && cur.tagName !== "HTML"; i += 1) {
    let part = cur.tagName.toLowerCase();
    if (cur.id) { part += "#" + cur.id; parts.unshift(part); break; }
    const cls = (cur.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean)[0];
    if (cls) part += "." + cls;
    const parent = cur.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
      if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
    }
    parts.unshift(part);
    cur = parent;
  }
  return parts.join(" > ");
}

function friendlyWhere(el, doc) {
  const label = [];
  if (el.id) label.push("#" + el.id);
  const aria = el.getAttribute("aria-label");
  let heading = null;
  let cur = el;
  while (cur && cur !== doc.body) {
    if (!heading) {
      const h = cur.querySelector && cur.querySelector("h1,h2,h3,[role=heading]");
      if (h && h.textContent.trim()) heading = h.textContent.trim().replace(/\s+/g, " ").slice(0, 70);
    }
    cur = cur.parentElement;
  }
  const snippet = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 70);
  let where = el.tagName.toLowerCase();
  if (aria) where += ' (labelled "' + aria.slice(0, 40) + '")';
  if (snippet) where += ' showing "' + snippet + '"';
  if (heading) where += " — inside the section headed \"" + heading + '"';
  return where;
}

// ---------- check 1: right-to-left layout ----------

function checkRtl(doc, samples) {
  const htmlDir = doc.documentElement.getAttribute("dir");
  const bodyDir = doc.body.getAttribute("dir");
  const htmlCs = doc.defaultView.getComputedStyle(doc.documentElement);
  const bodyCs = doc.defaultView.getComputedStyle(doc.body);
  const declared = (htmlDir || "").toLowerCase() === "rtl" || htmlCs.direction === "rtl";
  const findings = [];
  let rtl = 0, ltr = 0;
  const evidence = [
    { label: "html dir attribute", value: htmlDir === null ? "(none)" : '"' + htmlDir + '"' },
    { label: "body dir attribute", value: bodyDir === null ? "(none)" : '"' + bodyDir + '"' },
    { label: "computed direction on <html>", value: htmlCs.direction },
    { label: "computed direction on <body>", value: bodyCs.direction },
  ];

  const measured = [];
  for (const s of samples.filter((x) => x.hasArabic).slice(0, 40)) {
    if (s.text.trim().length < 8) continue;
    const whole = doc.createRange();
    whole.setStart(s.node, 0);
    whole.setEnd(s.node, s.node.length);
    const lines = Array.from(whole.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (!lines.length) continue;
    const line = lines[lines.length - 1];
    if (lines.length === 1 && line.width > 0 && s.el.getBoundingClientRect().width - line.width < 24) continue; // a single full-width line tells nothing
    const block = s.el.getBoundingClientRect();
    const fromLeft = Math.round(line.left - block.left);
    const fromRight = Math.round(block.right - line.right);
    const blockWidth = block.width;
    if (Math.max(fromLeft, fromRight) < 0.5 * blockWidth || Math.min(fromLeft, fromRight) > 0.25 * blockWidth) continue; // full, centred or narrow box: tells nothing
    const order = fromLeft > fromRight ? "rtl" : "ltr";
    if (order === "rtl") rtl += 1; else ltr += 1;
    measured.push({ where: friendlyWhere(s.el, doc), fromRight, fromLeft, order });
  }
  const total = rtl + ltr;
  const layoutOk = total === 0 ? declared : rtl / total >= 0.8;
  evidence.push({
    label: "measured reading direction of Arabic text",
    value: total + " blocks measured: " + rtl + " run right to left, " + ltr + " run left to right",
  });
  for (const m of measured.filter((x) => x.order === "ltr").slice(0, 5)) {
    evidence.push({
      label: "runs left to right",
      value: m.where + " (empty space: " + m.fromLeft + "px left, " + m.fromRight + "px right)",
    });
  }
  if (!declared) {
    findings.push({
      where: "<html> element",
      what: "The document is not declared right to left: there is no dir=\"rtl\" on <html> and its computed direction is " + htmlCs.direction + ".",
      cost: "Screen readers, the browser's own text selection and search all treat the page as left to right, so Arabic content is announced and navigated in the wrong order.",
      evidence: 'html dir = ' + (htmlDir === null ? "(none)" : htmlDir) + ", computed direction = " + htmlCs.direction,
    });
  }
  for (const m of measured.filter((x) => x.order === "ltr").slice(0, 4)) {
    findings.push({
      where: m.where,
      what: "This Arabic line sits against the left edge of its box: " + m.fromLeft + "px of empty space on its left and " + m.fromRight + "px on its right, so the line starts on the wrong side for Arabic.",
      cost: "The visitor's eye starts at the wrong end of the sentence. The text is still there, but every line takes effort to read.",
      evidence: "empty space left " + m.fromLeft + "px, right " + m.fromRight + "px (viewport " + VIEWPORT.width + "px)",
    });
  }
  const verdict = declared && layoutOk ? "pass" : "fail";
  const plain = verdict === "pass"
    ? "The page is declared right to left and its Arabic text really does run right to left (" + rtl + " of " + total + " measured blocks)."
    : !declared
      ? "The page is not declared right to left."
      : "Arabic text on this page runs left to right in " + ltr + " of " + total + " measured blocks, so lines read backwards.";
  return {
    id: "rtl",
    name: "Right-to-left layout",
    verdict,
    plain,
    cost: verdict === "pass"
      ? "Nothing to fix here."
      : "Arabic readers start at the wrong end of every line, and assistive technology reads the page in the wrong order.",
    evidence,
    findings,
  };
}

// ---------- check 2: Arabic fonts ----------

const canvas = () => {
  if (!checkRtl._canvas) checkRtl._canvas = document.createElement("canvas");
  return checkRtl._canvas.getContext("2d");
};

function measure(text, family, weight) {
  const ctx = canvas();
  ctx.font = (weight || 400) + " 32px " + family;
  return ctx.measureText(text).width;
}

const TOFU_CHAR = "\uFFFD"; // never drawn with a real glyph in a normal font stack
const ARABIC_PROBE = "عربيتنا"; // Arabic letters, joined
const PAIR = "بب";
const SINGLE = "ب";

const LATIN_PROBE = "mmmmmmmmmm";

function quoteStack(stack) {
  return String(stack).split(",").map((n) => {
    const name = n.trim().replace(/^["']|["']$/g, "");
    if (!name) return "";
    return /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif)$/i.test(name) ? name : '"' + name + '"';
  }).filter(Boolean).join(", ");
}

function fontProbe(declaredFamily) {
  const missing = "__gate_missing_font__";
  // A family is present when it changes Latin text width; whether it draws Arabic is a separate question.
  const present = Math.abs(measure(LATIN_PROBE, declaredFamily) - measure(LATIN_PROBE, missing)) > 0.5;
  const tofu = measure(TOFU_CHAR, declaredFamily);
  const perChar = measure(SINGLE, declaredFamily);
  const pair = measure(PAIR, declaredFamily);
  const twoSingles = 2 * perChar;
  return {
    present,
    tofuLike: Math.abs(perChar - tofu) < 0.5,
    shaped: pair < twoSingles - 0.5,
    width: Math.round(measure(ARABIC_PROBE, declaredFamily) * 100) / 100,
  };
}

/** Families the page ships as webfonts, and whether each loaded. */
function webfonts(doc) {
  const map = new Map();
  try {
    for (const face of Array.from(doc.fonts || [])) {
      const fam = String(face.family || "").replace(/^["']|["']$/g, "");
      const prev = map.get(fam);
      const status = face.status;
      if (!prev || (prev !== "loaded" && status === "loaded")) map.set(fam, status);
    }
  } catch {}
  return map;
}

function checkFonts(doc, samples) {
  const families = new Map();
  for (const s of samples.filter((x) => x.hasArabic)) {
    const cs = doc.defaultView.getComputedStyle(s.el);
    const fam = cs.fontFamily || "";
    if (!fam) continue;
    if (!families.has(fam)) families.set(fam, { fam, weight: cs.fontWeight, count: 0, el: s.el });
    families.get(fam).count += 1;
  }
  const findings = [];
  const evidence = [{ label: "distinct font stacks used for Arabic text", value: String(families.size) }];
  const faces = webfonts(doc);
  const shipped = Array.from(faces.keys());
  if (shipped.length) {
    evidence.push({
      label: "font files the page ships",
      value: shipped.slice(0, 5).join(", ") + " (" + Array.from(faces.values()).slice(0, 5).join(", ") + ")",
    });
  }
  let unverified = 0;
  let noFontFile = 0;

  for (const entry of Array.from(families.values()).slice(0, 6)) {
    const names = entry.fam.split(",").map((n) => n.trim().replace(/^["']|["']$/g, ""));
    let resolved = null;
    for (const name of names) {
      if (/^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif)$/i.test(name)) continue;
      const probe = fontProbe('"' + name.replace(/"/g, "") + '", __gate_missing_font__');
      if (probe.present && !probe.tofuLike) { resolved = { name, probe }; break; }
    }
    const anyProbe = fontProbe(quoteStack(entry.fam));
    const pageFont = names.find((n) => faces.has(n));
    const pageFontFailed = pageFont ? faces.get(pageFont) !== "loaded" : false;
    const tofu = anyProbe.tofuLike;
    const detail = resolved
      ? 'the font "' + resolved.name + '" draws it here'
      : pageFont
        ? 'the page ships "' + pageFont + '", which did not load in this test browser'
        : "none of the named fonts is installed in this test browser, so the browser's default draws it";
    evidence.push({
      label: "font stack",
      value: entry.fam.slice(0, 120) + " — used on " + entry.count + " Arabic block(s); " + detail +
        (tofu ? "; Arabic draws as missing-glyph boxes" : "; Arabic draws with real glyphs") +
        (anyProbe.shaped ? "; letters join (shaping works)" : "; letters do not join"),
    });
    if (tofu) {
      findings.push({
        where: friendlyWhere(entry.el, doc),
        what: "Arabic text here has no Arabic glyphs: every character is drawn as a missing-glyph box, the same shape the browser uses for a character no font has.",
        cost: "The visitor sees a row of boxes instead of words. The page is unusable for them.",
        evidence: "font-family: " + entry.fam,
      });
    } else if (!anyProbe.shaped) {
      findings.push({
        where: friendlyWhere(entry.el, doc),
        what: "The font drawing this Arabic does not join the letters: they appear in isolated forms instead of joined words.",
        cost: "Arabic looks like separate letters instead of words, which reads as broken or foreign to an Arabic speaker.",
        evidence: "font-family: " + entry.fam,
      });
    } else if (!pageFont) {
      // The page names no font file of its own. That is worth saying, but it is not a rendering
      // fault: a visitor's device may well have the font. Reported as a warning, never a fail.
      noFontFile += 1;
    } else if (!resolved && pageFontFailed) {
      unverified += 1;
    }
  }
  if (noFontFile) {
    evidence.push({
      label: "no font file from the page",
      value: noFontFile + " font stack(s) name no font the page ships, so the visitor's device supplies the Arabic typeface. Not counted as a failure: the page cannot control it, and the glyphs it draws here are real.",
    });
  }
  if (unverified) {
    evidence.push({
      label: "not confirmed",
      value: unverified + " font stack(s) name no font file the page ships, or a file that did not load here, so this check cannot say how they draw on a visitor's device. Arabic that draws from a system font is not counted as a failure: the visitor's device decides that, not the page.",
    });
  }
  const verdict = findings.length === 0 ? "pass" : "fail";
  const plain = verdict === "pass"
    ? (unverified
        ? "Arabic draws with real glyphs and the letters join. The page's own font file did not load in this test browser, so this check could not confirm it here."
        : noFontFile
          ? "Arabic draws with real glyphs and the letters join, in a font the visitor's device supplies: the page ships no Arabic font file of its own."
          : "Arabic draws with a font that has real Arabic glyphs, and the letters join.")
    : findings.length + " font problem(s): Arabic draws as missing glyphs, or the letters do not join.";
  return {
    id: "fonts",
    name: "Arabic fonts",
    verdict,
    plain,
    cost: verdict === "pass" ? "Nothing to fix here." : "Arabic either cannot be read at all, or looks different on every device than the design intends.",
    evidence,
    findings,
  };
}

// ---------- check 3: number direction ----------

function tokensOf(text) {
  const tokens = [];
  const re = /[0-9\u0660-\u0669\u06F0-\u06F9][0-9\u0660-\u0669\u06F0-\u06F9.,:\/\u2013\-\u066B\u066C]*|[\u0620-\u064A\u0640\u066E-\u06D3\u0671-\u06D5\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+|[A-Za-z]+/g;
  let m;
  while ((m = re.exec(text))) {
    const kind = ARABIC_TOKEN.test(m[0]) ? "arabic" : DIGIT_TOKEN.test(m[0]) ? "digit" : "latin";
    tokens.push({ text: m[0], kind, index: m.index });
  }
  return tokens;
}

// Numbers, measured across the whole block so a number split into several elements is still caught.
function checkNumberOrder(doc, samples) {
  const findings = [];
  const evidence = [];
  let pairsChecked = 0, pairsOk = 0, numbersSeen = 0;
  const blocks = new Map();
  for (const s of samples) {
    let el = s.el;
    while (el && el !== doc.body && /^(inline|contents)$/.test(doc.defaultView.getComputedStyle(el).display)) el = el.parentElement;
    if (!el) continue;
    if (!blocks.has(el)) blocks.set(el, []);
    blocks.get(el).push(s);
  }
  for (const [block, list] of blocks) {
    list.sort((a, b) => (a.node.compareDocumentPosition(b.node) & 4 ? -1 : 1));
    const seq = [];
    for (const s of list) {
      const toks = tokensOf(s.text);
      if (!toks.some((t) => t.kind === "digit")) continue;
      numbersSeen += 1;
      for (const t of toks) {
        const rect = charRect(doc, s.node, t.index, t.index + t.text.length);
        if (!rect || rect.width === 0) continue;
        seq.push({ ...t, left: rect.left, right: rect.right, top: rect.top, el: s.el, node: s.node, sample: s });
      }
    }
    const blockDir = doc.defaultView.getComputedStyle(block).direction;
    for (let i = 0; i + 1 < seq.length && findings.length < 6; i += 1) {
      const a = seq[i], b = seq[i + 1];
      if (a.kind === "latin" || b.kind === "latin") continue;
      if (a.kind !== "digit" && b.kind !== "digit") continue;
      if (Math.abs(a.top - b.top) > 3) continue;
      let expectRightToLeft;
      if (a.kind === "digit" && b.kind === "digit") {
        const digits = [];
        for (let j = i + 1; j >= 0; j -= 1) { if (seq[j].kind !== "digit") break; digits.unshift(seq[j]); }
        const digitCount = digits.reduce((n, t) => n + (t.text.match(/[0-9\u0660-\u0669\u06F0-\u06F9]/g) || []).length, 0);
        const hasSeparator = digits.some((t) => /[.,:\/\u2013\-\u066B\u066C]/.test(t.text));
        if (digits.length < 2 || (digitCount < 5 && !hasSeparator)) continue; // two separate numbers in a sentence, not one number
        const gap = a.node === b.node ? a.sample.text.slice(a.index + a.text.length, b.index) : " ";
        if (/^\s*$/.test(gap) && digits.length < 3) continue; // a year and a time side by side are two numbers, not one
        expectRightToLeft = false; // the groups of one number always read in numeric order, left to right
      } else {
        expectRightToLeft = blockDir === "rtl" || a.node === b.node; // an Arabic word is strong right-to-left, so the number after it sits to its left
      }
      const observedRightToLeft = a.left > b.left;
      pairsChecked += 1;
      if (expectRightToLeft === observedRightToLeft) { pairsOk += 1; continue; }
      findings.push({
        where: friendlyWhere(a.sample.el, doc),
        what: 'In "' + a.sample.text.trim().replace(/\s+/g, " ").slice(0, 80) + '", "' + a.text + '" and "' + b.text + '" come out in the wrong order: "' + a.text + '" sits at x=' + Math.round(a.left) + " and \"" + b.text + '" at x=' + Math.round(b.left) + ".",
        cost: "A price, phone number or date is read in the wrong order, so the visitor takes the wrong amount or calls the wrong number.",
        evidence: "expected " + (expectRightToLeft ? b.text + " to the left of " + a.text : a.text + " to the left of " + b.text) + "; measured x: " + a.text + "=" + Math.round(a.left) + ", " + b.text + "=" + Math.round(b.left) + "; block direction " + blockDir,
      });
    }
  }
  evidence.push({ label: "blocks with a number beside Arabic text", value: String(numbersSeen) });
  evidence.push({ label: "neighbour order checks", value: pairsChecked + " checked, " + pairsOk + " in the correct order" });
  if (numbersSeen === 0) evidence.push({ label: "note", value: "This page shows no numbers next to Arabic text, so this check had nothing to measure." });
  const verdict = findings.length === 0 ? "pass" : "fail";
  const plain = verdict === "pass"
    ? (numbersSeen === 0 ? "No numbers appear next to Arabic text on this page." : "All " + pairsChecked + " number/word neighbour pairs keep their reading order.")
    : findings.length + " place(s) where a number and its neighbour come out in the wrong order.";
  return {
    id: "numbers",
    name: "Number direction",
    verdict,
    plain,
    cost: verdict === "pass" ? "Nothing to fix here." : "Prices, phone numbers and dates are read in the wrong order, so the visitor takes away the wrong figure.",
    evidence,
    findings,
  };
}

// ---------- check 4: clipped text ----------

function checkClipping(doc, samples) {
  const findings = [];
  const evidence = [];
  const seen = new Set();
  let tightLines = 0;
  const ctx = canvas();
  for (const s of samples.filter((x) => x.hasArabic).slice(0, 80)) {
    const el = s.el;
    if (seen.has(el)) continue;
    seen.add(el);
    const cs = doc.defaultView.getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (box.width < 8 || box.height < 4) continue;
    const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0, padB = parseFloat(cs.paddingBottom) || 0;
    const clipX = /hidden|clip/.test(cs.overflowX);
    const clipY = /hidden|clip/.test(cs.overflowY);

    const end = Math.min(s.node.length, 400);
    const range = doc.createRange();
    range.setStart(s.node, 0); range.setEnd(s.node, end);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) continue;
    const textRight = Math.max(...rects.map((r) => r.right));
    const textLeft = Math.min(...rects.map((r) => r.left));
    const textBottom = Math.max(...rects.map((r) => r.bottom));
    const textTop = Math.min(...rects.map((r) => r.top));

    if (clipX && (textRight > box.right - padR + 5 || textLeft < box.left + padL - 5)) {
      findings.push({
        where: friendlyWhere(el, doc),
        what: "Arabic text is cut off at the side: the letters run to x=" + Math.round(textRight) + " but the box stops at x=" + Math.round(box.right - padR) + " and hides the rest.",
        cost: "Words are chopped mid-letter, so the visitor reads a broken sentence and may miss the offer or the price.",
        evidence: "overflow-x: " + cs.overflowX + "; text edge x=" + Math.round(textRight) + ", box edge x=" + Math.round(box.right - padR),
      });
    }
    if (clipY && (textBottom > box.bottom - padB + 5 || textTop < box.top + padT - 5)) {
      findings.push({
        where: friendlyWhere(el, doc),
        what: "Arabic text is cut off top or bottom: the text reaches y=" + Math.round(textBottom) + " but the box stops at y=" + Math.round(box.bottom - padB) + ", so descenders and marks are clipped.",
        cost: "Letters lose their tails and dots. Arabic that is missing its dots reads as different letters, so the word can change meaning.",
        evidence: "overflow-y: " + cs.overflowY + "; text bottom y=" + Math.round(textBottom) + ", box bottom y=" + Math.round(box.bottom - padB),
      });
    }
    const deliberate = /ellipsis/.test(cs.textOverflow) || /\d/.test(cs.webkitLineClamp || "") || /\d/.test(cs.getPropertyValue("-webkit-line-clamp") || "");
    if (el.scrollWidth > el.clientWidth + 1 && clipX && !deliberate) {
      findings.push({
        where: friendlyWhere(el, doc),
        what: "The text is wider than its box (" + el.scrollWidth + "px of text in a " + el.clientWidth + "px box) and the box hides the overflow.",
        cost: "Part of every line disappears instead of wrapping, so the visitor sees a truncated sentence.",
        evidence: "scrollWidth " + el.scrollWidth + " > clientWidth " + el.clientWidth + "; overflow-x: " + cs.overflowX,
      });
    }
    const lineHeight = parseFloat(cs.lineHeight);
    if (Number.isFinite(lineHeight) && lineHeight > 0) {
      ctx.font = (cs.fontWeight || 400) + " " + (parseFloat(cs.fontSize) || 16) + "px " + (cs.fontFamily || "sans-serif");
      const m = ctx.measureText(ARABIC_PROBE);
      const need = (m.fontBoundingBoxAscent || 0) + (m.fontBoundingBoxDescent || 0);
      if (need > 0 && lineHeight < need - 4) {
        tightLines += 1;
        if (tightLines <= 3) {
          findings.push({
            where: friendlyWhere(el, doc),
            what: "The line height (" + Math.round(lineHeight) + "px) is smaller than the font's own height (" + Math.round(need) + "px), so Arabic marks above and descenders below the line can be clipped.",
            cost: "Dots and diacritics sit outside the line box. Clipped dots turn one Arabic letter into another, so words can read as the wrong word.",
            evidence: "line-height " + lineHeight + "px vs font ascent+descent " + need + "px",
          });
        }
      }
    }
    if (findings.length >= 8) break;
  }
  const docOverflow = doc.documentElement.scrollWidth > doc.documentElement.clientWidth + 2;
  evidence.push({ label: "elements measured for clipping", value: String(seen.size) });
  evidence.push({ label: "line boxes tighter than the font", value: String(tightLines) });
  if (docOverflow) evidence.push({ label: "page width", value: "the document is " + doc.documentElement.scrollWidth + "px wide in a " + doc.documentElement.clientWidth + "px viewport, so the page scrolls sideways" });
  const verdict = findings.length === 0 ? "pass" : "fail";
  const plain = verdict === "pass"
    ? "No Arabic text was found cut off inside its box, and no line box is shorter than the font it holds."
    : findings.length + " place(s) where Arabic text is clipped or its line box is too tight.";
  return {
    id: "clipping",
    name: "Clipped text",
    verdict,
    plain,
    cost: verdict === "pass" ? "Nothing to fix here." : "Letters lose their dots and tails, and Arabic that loses dots reads as a different word.",
    evidence,
    findings,
  };
}

// ---------- the audit ----------

export async function auditUrl(input, opts = {}) {
  const url = normaliseUrl(input);
  if (!url) throw new Error("That is not a web address. Give a full URL such as https://example.com/");
  const fetched = await fetchDocument(url, opts);
  return auditHtml(fetched.html, { ...fetched, url }, opts);
}

export async function auditHtml(html, meta, opts = {}) {
  const viewport = VIEWPORT;
  const { frame, doc } = await renderFrame(html, meta.finalUrl || meta.url, viewport);
  try {
    const samples = collectText(doc, 400);
    const checks = [checkRtl(doc, samples), checkFonts(doc, samples), checkNumberOrder(doc, samples), checkClipping(doc, samples)];
    const failed = checks.filter((c) => c.verdict !== "pass");
    const report = {
      version: VERSION,
      url: meta.url,
      finalUrl: meta.finalUrl || meta.url,
      fetchedVia: meta.via || "pasted HTML",
      bytes: meta.bytes || html.length,
      viewport: viewport.width + "x" + viewport.height,
      page: {
        title: (doc.title || "").slice(0, 120),
        lang: doc.documentElement.getAttribute("lang") || "",
        dir: doc.documentElement.getAttribute("dir") || "",
        arabicBlocks: samples.length,
      },
      verdict: failed.length === 0 ? "pass" : "fail",
      checks,
      limits: [
        "The page is fetched and re-rendered here with its scripts switched off, so content that only appears after JavaScript runs is not measured.",
        "Fonts are measured with this browser's own fonts; a font file that only loads on the site's own domain can show as unavailable.",
        "Measurements are taken at " + viewport.width + " x " + viewport.height + " CSS pixels, which is a desktop layout.",
        "Every result comes from measuring the rendered page. No model is asked for an opinion, so the same page gives the same report.",
      ],
    };
    return report;
  } finally {
    frame.remove();
  }
}

export function reportToText(report) {
  const lines = [];
  lines.push("Arabic readiness report for " + report.url);
  lines.push("Verdict: " + report.verdict.toUpperCase() + " (" + report.checks.filter((c) => c.verdict === "pass").length + "/4 checks pass)");
  for (const c of report.checks) {
    lines.push("");
    lines.push((c.verdict === "pass" ? "[PASS] " : "[FAIL] ") + c.name + " — " + c.plain);
    for (const f of c.findings) lines.push("   * " + f.where + ": " + f.what);
  }
  return lines.join("\n");
}
