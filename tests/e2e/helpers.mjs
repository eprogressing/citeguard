// Shared test helpers, browser/DOM/WebComponent shims, MessageChannel bridge shim,
// and isolated workspace utilities for the opaque-box 4-tier CiteGuard E2E suite.
// Pure Node 22+ built-ins only; zero external dependencies.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(E2E_DIR, "../..");
export const REF_AGENTIC_WEB_DIR = process.env.AGENTIC_WEB_DIR
  ? path.resolve(process.env.AGENTIC_WEB_DIR)
  : path.resolve(ROOT, "../ref-agentic-web");

export const SKILL_DIR = path.join(REF_AGENTIC_WEB_DIR, "skills/agentify-website");
export const BUILD_NETWORK_SCRIPT = path.join(SKILL_DIR, "scripts/build_network.mjs");
export const SERVE_SITE_SCRIPT = path.join(SKILL_DIR, "scripts/serve_site.mjs");
export const CHECK_PARTNER_SCRIPT = path.join(SKILL_DIR, "scripts/check_partner.mjs");
export const TEMPLATE_NETWORK_HOCON = path.join(SKILL_DIR, "templates/network.hocon");
export const REF_RUNTIME_DIR = path.join(SKILL_DIR, "runtime");

export const CALL_BUDGET = 16000;

/**
 * Resolve a path relative to the citeguard repository root and assert it exists.
 */
export function assertFileExists(relOrAbsPath) {
  const abs = path.isAbsolute(relOrAbsPath)
    ? relOrAbsPath
    : path.resolve(ROOT, relOrAbsPath);
  assert.ok(existsSync(abs), `Required file or module does not exist yet: ${relOrAbsPath} (resolved: ${abs})`);
  return abs;
}

/**
 * Dynamically import a workspace module without top-level parse failure if M1-M4 haven't created it yet.
 * NEVER appends ?t= cache-busters by default so runtime/trusted-types.js and App.page singletons stay clean.
 */
export async function requireModule(relOrAbsPath, { cacheBust = false } = {}) {
  const abs = assertFileExists(relOrAbsPath);
  const url = pathToFileURL(abs).href;
  return import(cacheBust ? `${url}?t=${Date.now()}-${Math.random().toString(36).slice(2)}` : url);
}

export async function readWorkspaceFile(relPath) {
  const abs = assertFileExists(relPath);
  return readFile(abs, "utf8");
}

export async function readWorkspaceJson(relPath) {
  const text = await readWorkspaceFile(relPath);
  return JSON.parse(text);
}

/**
 * Execute a Node script using process.execPath (safe even when /opt/homebrew/bin is not in PATH).
 */
export async function runNode(scriptPath, args = [], { cwd = ROOT, env = process.env, timeout = 30000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd,
      env,
      timeout,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { code: 0, stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout || ""),
      stderr: String(err.stderr || err.message || ""),
    };
  }
}

/**
 * Run an inline ESM module in a fresh Node subprocess (useful for testing module-init URL params
 * like ?query=, ?doi=, ?issn= without polluting the main process App.page singleton).
 */
export async function runInlineNode(sourceCode, { cwd = ROOT, env = process.env, timeout = 25000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", sourceCode],
      { cwd, env, timeout, maxBuffer: 10 * 1024 * 1024 },
    );
    return { code: 0, stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout || ""),
      stderr: String(err.stderr || err.message || ""),
    };
  }
}

/**
 * Recursively compare two directories byte-for-byte.
 */
export function diffDirectoriesRecursive(dirA, dirB) {
  const diffs = [];
  if (!existsSync(dirA)) {
    diffs.push(`Missing directory: ${dirA}`);
    return { identical: false, diffs };
  }
  if (!existsSync(dirB)) {
    diffs.push(`Missing directory: ${dirB}`);
    return { identical: false, diffs };
  }

  function walk(curA, curB, prefix = "") {
    const entriesA = new Map(readdirSync(curA, { withFileTypes: true }).map((e) => [e.name, e]));
    const entriesB = new Map(readdirSync(curB, { withFileTypes: true }).map((e) => [e.name, e]));
    const allNames = new Set([...entriesA.keys(), ...entriesB.keys()]);
    for (const name of [...allNames].sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const a = entriesA.get(name);
      const b = entriesB.get(name);
      if (!a) {
        diffs.push(`Extra in ${dirB}: ${rel}`);
        continue;
      }
      if (!b) {
        diffs.push(`Missing in ${dirB}: ${rel}`);
        continue;
      }
      const pA = path.join(curA, name);
      const pB = path.join(curB, name);
      if (a.isDirectory() && b.isDirectory()) {
        walk(pA, pB, rel);
      } else if (a.isDirectory() !== b.isDirectory()) {
        diffs.push(`Type mismatch at ${rel}`);
      } else {
        const bufA = readFileSync(pA);
        const bufB = readFileSync(pB);
        if (!bufA.equals(bufB)) {
          diffs.push(`Content mismatch at ${rel} (${bufA.length} vs ${bufB.length} bytes)`);
        }
      }
    }
  }

  walk(dirA, dirB);
  return { identical: diffs.length === 0, diffs };
}

/**
 * Create an isolated temporary copy of citeguard/ (plus optional sibling ref-agentic-web symlink)
 * so switch_env.mjs and ephemeral-port live servers never mutate the real workspace.
 */
export function createTempWorkspace({ symlinkRef = true } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "citeguard-e2e-"));
  try {
    const repoDir = path.join(tmpRoot, "citeguard");
    cpSync(ROOT, repoDir, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(ROOT, src);
        if (!rel) return true;
        const parts = rel.split(path.sep);
        if (parts.includes(".git") || parts.includes("node_modules")) return false;
        if (parts[0] === "tests" && parts[1] === "e2e") return false;
        return true;
      },
    });
    if (symlinkRef && existsSync(REF_AGENTIC_WEB_DIR)) {
      symlinkSync(REF_AGENTIC_WEB_DIR, path.join(tmpRoot, "ref-agentic-web"), "dir");
    }
    return {
      tmpRoot,
      repoDir,
      refDir: REF_AGENTIC_WEB_DIR,
      cleanup() {
        rmSync(tmpRoot, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(tmpRoot, { recursive: true, force: true });
    throw err;
  }
}

// =============================================================================
// Browser DOM, Dialog, Option, Event, ShadowDOM & Web Component Shims
// =============================================================================

export class StubTextNode {
  constructor(text) {
    this.nodeType = 3;
    this._text = String(text ?? "");
    this.parentNode = null;
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v ?? "");
  }
  toString() {
    return this._text;
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeHtml(str) {
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

function parseHtmlFragmentInto(container, htmlStr) {
  const src = String(htmlStr ?? "");
  const stack = [container];
  const tokenRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
  let lastIdx = 0;
  let match;

  while ((match = tokenRe.exec(src)) !== null) {
    if (match.index > lastIdx) {
      const text = unescapeHtml(src.slice(lastIdx, match.index));
      if (text) {
        stack[stack.length - 1].appendChild(new StubTextNode(text));
      }
    }
    lastIdx = tokenRe.lastIndex;

    const full = match[0];
    if (full.startsWith("<!--")) continue;
    const isClose = full.startsWith("</");
    const tagName = match[1];
    if (!tagName) continue;

    if (isClose) {
      const lower = tagName.toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag.toLowerCase() === lower) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const rawAttrs = match[2] || "";
    const selfClosing = match[3] === "/" || VOID_HTML_TAGS.has(tagName.toLowerCase());
    const child = new StubElement(tagName);
    child.ownerDocument = container.ownerDocument || null;

    const attrRe = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      const attrName = am[1];
      const attrVal = am[2] ?? am[3] ?? am[4] ?? "";
      child.setAttribute(attrName, unescapeHtml(attrVal));
    }

    stack[stack.length - 1].appendChild(child);
    if (!selfClosing) {
      stack.push(child);
    }
  }

  if (lastIdx < src.length) {
    const tail = unescapeHtml(src.slice(lastIdx));
    if (tail) {
      stack[stack.length - 1].appendChild(new StubTextNode(tail));
    }
  }
}

function parseSimpleSelectorPart(part) {
  let rem = part.trim();
  const checks = [];
  const tagMatch = rem.match(/^([a-zA-Z*][a-zA-Z0-9_-]*)/);
  if (tagMatch) {
    const tag = tagMatch[1].toLowerCase();
    if (tag !== "*") {
      checks.push((el) => el.tag.toLowerCase() === tag);
    }
    rem = rem.slice(tagMatch[0].length);
  }
  while (rem.length > 0) {
    if (rem.startsWith("#")) {
      const m = rem.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m) return null;
      const idVal = m[1];
      checks.push((el) => el.id === idVal || el.getAttribute("id") === idVal);
      rem = rem.slice(m[0].length);
    } else if (rem.startsWith(".")) {
      const m = rem.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) return null;
      const cls = m[1];
      checks.push((el) => el.classList.contains(cls));
      rem = rem.slice(m[0].length);
    } else if (rem.startsWith("[")) {
      const m = rem.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) return null;
      const attr = m[1];
      const expected = m[2] ?? m[3] ?? m[4];
      checks.push((el) => {
        const val = el.getAttribute(attr);
        if (val === null) return false;
        return expected === undefined ? true : val === expected;
      });
      rem = rem.slice(m[0].length);
    } else if (rem === ":checked") {
      checks.push((el) => Boolean(el.checked));
      rem = "";
    } else {
      return null;
    }
  }
  return checks.length ? (el) => checks.every((fn) => fn(el)) : null;
}

function matchDescendantChain(root, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  const predicates = parts.map(parseSimpleSelectorPart);
  if (!predicates.length || predicates.some((p) => p === null)) return null;

  const collectMatching = (node, predIdx, out) => {
    for (const child of node.children) {
      if (!(child instanceof StubElement)) continue;
      if (predicates[predIdx](child)) {
        if (predIdx === predicates.length - 1) {
          out.push(child);
          collectMatching(child, predIdx, out);
        } else {
          collectMatching(child, predIdx + 1, out);
        }
      } else {
        collectMatching(child, predIdx, out);
      }
    }
  };
  const out = [];
  collectMatching(root, 0, out);
  return out;
}

class StubClassList {
  constructor(el) {
    this._el = el;
  }
  _list() {
    return String(this._el._className || "").split(/\s+/).filter(Boolean);
  }
  add(...names) {
    const set = new Set(this._list());
    for (const n of names) if (n) set.add(n);
    this._el._className = [...set].join(" ");
    this._el.attributes.class = this._el._className;
  }
  remove(...names) {
    const drop = new Set(names);
    this._el._className = this._list().filter((n) => !drop.has(n)).join(" ");
    this._el.attributes.class = this._el._className;
  }
  contains(name) {
    return this._list().includes(name);
  }
  toggle(name, force) {
    const has = this.contains(name);
    const shouldAdd = force !== undefined ? Boolean(force) : !has;
    if (shouldAdd) this.add(name);
    else this.remove(name);
    return shouldAdd;
  }
}

export class StubElement {
  constructor(tag) {
    const raw = String(tag || "div");
    this.tag = raw.startsWith("#") ? "div" : raw;
    this.tagName = this.tag.toUpperCase();
    this.nodeType = 1;
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.children = [];
    this.attributes = {};
    this.handlers = {};
    this.dataset = {};
    this.style = {};
    this._text = "";
    this._className = "";
    this._id = raw.startsWith("#") ? raw.slice(1) : "";
    if (this._id) this.attributes.id = this._id;
    this.classList = new StubClassList(this);
    this.value = "";
    this.defaultValue = "";
    this.checked = false;
    this.defaultChecked = false;
    this.open = false;
    this.hidden = false;
    this.disabled = false;
    this.required = false;
    this.validationMessage = "";
    this.elements = {};
    this.provided = new Map();
    this.parentNode = null;
    this.ownerDocument = null;
    this.focused = false;
    this.removed = false;
    this.tabIndex = 0;
    this.autofocus = false;
    this._href = "";
    this._src = "";
    this._type = "";
    this._name = "";
    this._title = "";
    this._target = "";
    this._rel = "";
  }

  get href() {
    return this._href;
  }
  set href(v) {
    const s = String(v ?? "");
    this._href = s;
    this.attributes.href = s;
  }

  get src() {
    return this._src;
  }
  set src(v) {
    const s = String(v ?? "");
    this._src = s;
    this.attributes.src = s;
  }

  get target() {
    return this._target;
  }
  set target(v) {
    const s = String(v ?? "");
    this._target = s;
    this.attributes.target = s;
  }

  get rel() {
    return this._rel;
  }
  set rel(v) {
    const s = String(v ?? "");
    this._rel = s;
    this.attributes.rel = s;
  }

  get type() {
    return this._type;
  }
  set type(v) {
    const s = String(v ?? "");
    this._type = s;
    this.attributes.type = s;
  }

  get name() {
    return this._name;
  }
  set name(v) {
    const s = String(v ?? "");
    this._name = s;
    this.attributes.name = s;
  }

  get title() {
    return this._title;
  }
  set title(v) {
    const s = String(v ?? "");
    this._title = s;
    this.attributes.title = s;
  }

  get id() {
    return this._id;
  }
  set id(v) {
    this._id = String(v ?? "");
    this.attributes.id = this._id;
  }

  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v ?? "");
    this.attributes.class = this._className;
  }

  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? "");
  }

  get innerHTML() {
    const parts = [];
    if (this._text) parts.push(escapeHtml(this._text));
    for (const c of this.children) {
      if (typeof c === "string") {
        parts.push(escapeHtml(c));
      } else if (c instanceof StubTextNode) {
        parts.push(escapeHtml(c.textContent));
      } else if (c instanceof StubElement) {
        const attrs = Object.entries(c.attributes)
          .map(([k, val]) => ` ${k}="${escapeHtml(val)}"`)
          .join("");
        parts.push(`<${c.tag}${attrs}>${c.innerHTML}</${c.tag}>`);
      }
    }
    return parts.join("");
  }
  set innerHTML(html) {
    this.children = [];
    this._text = "";
    const str = String(html ?? "");
    if (!str) return;
    if (str.includes("<")) {
      parseHtmlFragmentInto(this, str);
    } else {
      this._text = str;
    }
  }

  get childNodes() {
    return this.children;
  }

  provide(selector, elements) {
    this.provided.set(selector, elements);
  }

  _adopt(node) {
    if (node instanceof StubElement || node instanceof StubTextNode) {
      node.parentNode = this;
      return node;
    }
    return new StubTextNode(String(node));
  }

  append(...nodes) {
    for (const node of nodes) {
      this.children.push(this._adopt(node));
    }
  }

  appendChild(node) {
    const adopted = this._adopt(node);
    this.children.push(adopted);
    return node;
  }

  prepend(...nodes) {
    const adopted = nodes.map((n) => this._adopt(n));
    this.children.unshift(...adopted);
  }

  replaceChildren(...nodes) {
    this.children = [];
    this._text = "";
    this.append(...nodes);
  }

  removeChild(node) {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      if (node && typeof node === "object") node.parentNode = null;
    }
    return node;
  }

  setAttribute(name, value) {
    const str = String(value);
    const oldVal = Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    this.attributes[name] = str;
    if (name === "id") this._id = str;
    if (name === "class") this._className = str;
    if (name === "hidden") this.hidden = true;
    if (name === "href") this._href = str;
    if (name === "src") this._src = str;
    if (name === "target") this._target = str;
    if (name === "rel") this._rel = str;
    if (name === "type") this._type = str;
    if (name === "name") this._name = str;
    if (name === "title") this._title = str;
    if (
      typeof this.attributeChangedCallback === "function" &&
      this.isConnected &&
      Array.isArray(this.constructor?.observedAttributes) &&
      this.constructor.observedAttributes.includes(name) &&
      oldVal !== str
    ) {
      this.attributeChangedCallback(name, oldVal, str);
    }
  }

  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  hasAttribute(name) {
    return Object.hasOwn(this.attributes, name);
  }

  removeAttribute(name) {
    const oldVal = Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    delete this.attributes[name];
    if (name === "hidden") this.hidden = false;
    if (name === "href") this._href = "";
    if (name === "src") this._src = "";
    if (name === "target") this._target = "";
    if (name === "rel") this._rel = "";
    if (name === "type") this._type = "";
    if (name === "name") this._name = "";
    if (name === "title") this._title = "";
    if (
      typeof this.attributeChangedCallback === "function" &&
      this.isConnected &&
      Array.isArray(this.constructor?.observedAttributes) &&
      this.constructor.observedAttributes.includes(name) &&
      oldVal !== null
    ) {
      this.attributeChangedCallback(name, oldVal, null);
    }
  }

  addEventListener(name, handler) {
    if (!this.handlers[name]) this.handlers[name] = [];
    this.handlers[name].push(handler);
  }

  removeEventListener(name, handler) {
    const list = this.handlers[name];
    if (!list) return;
    const idx = list.indexOf(handler);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(event) {
    const name = event?.type || "";
    const handlers = this.handlers[name] || [];
    if (event && typeof event === "object" && !event.target) {
      event.target = this;
      event.currentTarget = this;
    }
    if (event && typeof event === "object" && !event.preventDefault) {
      event.preventDefault = () => {};
    }
    for (const h of [...handlers]) {
      h(event);
    }
    const propHandler = this[`on${name}`];
    if (typeof propHandler === "function") propHandler(event);
    return true;
  }

  dispatch(name, event = {}) {
    const ev = { ...event, type: name };
    this.dispatchEvent(ev);
    return (this.handlers[name] || []).length;
  }

  click() {
    return this.dispatch("click");
  }

  setCustomValidity(message) {
    this.validationMessage = message;
  }

  reportValidity() {
    for (const element of Object.values(this.elements)) {
      if (element.validationMessage || (element.required && !element.value)) {
        return false;
      }
    }
    return !this.validationMessage;
  }

  querySelectorAll(selector) {
    if (this.provided.has(selector)) {
      return [...this.provided.get(selector)];
    }
    const groups = String(selector).split(",").map((s) => s.trim()).filter(Boolean);
    const results = [];
    const seen = new Set();
    for (const g of groups) {
      const found = matchDescendantChain(this, g);
      if (found === null) {
        throw new Error(`StubElement cannot parse selector "${selector}". Use element.provide(selector, elements) if needed.`);
      }
      for (const el of found) {
        if (!seen.has(el)) {
          seen.add(el);
          results.push(el);
        }
      }
    }
    return results;
  }

  querySelector(selector) {
    const found = this.querySelectorAll(selector);
    return found.length ? found[0] : null;
  }

  closest(selector) {
    const pred = parseSimpleSelectorPart(selector);
    if (!pred) return null;
    let cur = this;
    while (cur instanceof StubElement) {
      if (pred(cur)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  contains(node) {
    if (node === this) return true;
    for (const child of this.children) {
      if (child instanceof StubElement && child.contains(node)) return true;
    }
    return false;
  }

  insertRow() {
    const row = new StubElement("tr");
    this.appendChild(row);
    return row;
  }

  insertCell() {
    const cell = new StubElement("td");
    this.appendChild(cell);
    return cell;
  }

  remove() {
    this.removed = true;
    if (this.parentNode && typeof this.parentNode.removeChild === "function") {
      this.parentNode.removeChild(this);
    }
  }

  focus() {
    this.focused = true;
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    } else if (globalThis.document && typeof globalThis.document === "object") {
      globalThis.document.activeElement = this;
    }
  }

  reset() {
    const elements = Object.values(this.elements);
    if (elements.length === 0) {
      throw new Error(`The stub form ${this.tag} has no recorded elements, so reset() would clear nothing.`);
    }
    for (const element of elements) {
      if (element.type === "checkbox" || element.type === "radio") {
        element.checked = Boolean(element.defaultChecked);
      } else {
        element.value = element.defaultValue === undefined ? "" : element.defaultValue;
      }
    }
  }
}

export class StubDialog extends StubElement {
  constructor() {
    super("dialog");
    this.open = false;
    this.returnValue = "";
  }
  showModal() {
    this.open = true;
  }
  close(returnValue = "") {
    this.returnValue = String(returnValue);
    this.open = false;
    this.dispatch("close");
  }
  pressEscape() {
    let prevented = false;
    this.dispatch("cancel", {
      preventDefault() {
        prevented = true;
      },
    });
    if (!prevented) this.close();
  }
  remove() {
    this.open = false;
    super.remove();
  }
}

export class StubOption extends StubElement {
  constructor(text = "", value = text) {
    super("option");
    this.text = String(text);
    this.textContent = this.text;
    this.value = String(value);
  }
}

export class StubDocument {
  static START_TAG = /<[a-z][a-z0-9-]*((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/gi;

  static fromHtml(html, url = "http://127.0.0.1:8080/") {
    const ids = new Set();
    for (const match of html.matchAll(/\sid="([^"]+)"/g)) {
      ids.add(match[1]);
    }
    const hidden = new Set();
    const attrsById = new Map();
    for (const tag of html.matchAll(StubDocument.START_TAG)) {
      const rawAttrs = tag[1] || "";
      const names = rawAttrs.replace(/"[^"]*"|'[^']*'/g, '""');
      const idMatch = rawAttrs.match(/\sid="([^"]+)"/);
      if (idMatch) {
        const id = idMatch[1];
        if (/\shidden(?=[\s=]|$)/.test(names)) {
          hidden.add(id);
        }
        const attrs = {};
        for (const am of rawAttrs.matchAll(/\s([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
          attrs[am[1]] = am[2];
        }
        attrsById.set(id, attrs);
      }
    }
    return new StubDocument(ids, hidden, url, attrsById);
  }

  constructor(knownIds = null, hiddenIds = new Set(), url = "http://127.0.0.1:8080/", attrsById = new Map()) {
    this.knownIds = knownIds;
    this.hiddenIds = hiddenIds;
    this.attrsById = attrsById;
    this.elements = new Map();
    this.provided = new Map();
    this.body = new StubElement("body");
    this.body.ownerDocument = this;
    this.head = new StubElement("head");
    this.head.ownerDocument = this;
    this.activeElement = null;
    this.forms = [];
    this.URL = url;
    this.baseURI = this.URL;
    this.readyState = "complete";
  }

  provide(selector, elements) {
    this.provided.set(selector, elements);
  }

  getElementById(id) {
    if (this.knownIds !== null && !this.knownIds.has(id)) {
      throw new Error(`The page has no element #${id}.`);
    }
    if (!this.elements.has(id)) {
      const el = new StubElement(`#${id}`);
      el.ownerDocument = this;
      el.hidden = this.hiddenIds.has(id);
      const attrs = this.attrsById.get(id);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          el.setAttribute(k, v);
        }
      }
      this.elements.set(id, el);
    }
    return this.elements.get(id);
  }

  querySelector(selector) {
    if (this.provided.has(selector)) {
      const found = this.provided.get(selector);
      return found.length ? found[0] : null;
    }
    if (/^#[\w-]+$/.test(selector)) {
      return this.getElementById(selector.slice(1));
    }
    const all = this.querySelectorAll(selector);
    return all.length ? all[0] : null;
  }

  querySelectorAll(selector) {
    if (this.provided.has(selector)) {
      return [...this.provided.get(selector)];
    }
    if (/^#[\w-]+$/.test(selector)) {
      try {
        return [this.getElementById(selector.slice(1))];
      } catch {
        return [];
      }
    }

    const results = [];
    const seen = new Set();
    const addUnique = (el) => {
      if (el && !seen.has(el)) {
        seen.add(el);
        results.push(el);
      }
    };

    for (const el of this.body.querySelectorAll(selector)) {
      addUnique(el);
    }

    if (this.knownIds) {
      for (const id of this.knownIds) {
        this.getElementById(id);
      }
    }

    const groups = String(selector).split(",").map((s) => s.trim()).filter(Boolean);
    const simplePreds = groups
      .map((g) => (g.includes(" ") ? null : parseSimpleSelectorPart(g)))
      .filter(Boolean);
    const descendantRootChecks = groups
      .map((g) => {
        const parts = g.split(/\s+/).filter(Boolean);
        if (parts.length < 2) return null;
        const headPred = parseSimpleSelectorPart(parts[0]);
        if (!headPred) return null;
        return { headPred, restSelector: parts.slice(1).join(" ") };
      })
      .filter(Boolean);

    for (const el of this.elements.values()) {
      for (const pred of simplePreds) {
        if (pred(el)) addUnique(el);
      }
      for (const { headPred, restSelector } of descendantRootChecks) {
        if (headPred(el)) {
          for (const desc of el.querySelectorAll(restSelector)) {
            addUnique(desc);
          }
        }
      }
      for (const desc of el.querySelectorAll(selector)) {
        addUnique(desc);
      }
    }

    return results;
  }

  createElement(tag) {
    const el = tag === "dialog" ? new StubDialog() : new StubElement(tag);
    el.ownerDocument = this;
    return el;
  }

  createElementNS(ns, tag) {
    const el = new StubElement(tag);
    el.namespaceURI = ns;
    el.ownerDocument = this;
    return el;
  }

  createTextNode(text) {
    return new StubTextNode(text);
  }

  addEventListener(name, handler) {
    this.body.addEventListener(name, handler);
  }

  removeEventListener(name, handler) {
    this.body.removeEventListener(name, handler);
  }

  dispatchEvent(event) {
    return this.body.dispatchEvent(event);
  }
}

export class StubShadowRoot extends StubElement {
  constructor(host) {
    super("#shadow-root");
    this.host = host;
    this.mode = "open";
  }
}

export class StubCustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail ?? null;
    this.bubbles = Boolean(init.bubbles);
    this.composed = Boolean(init.composed);
    this.cancelable = Boolean(init.cancelable);
    this.defaultPrevented = false;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
}

export class StubHTMLElement extends StubElement {
  constructor() {
    super("custom-element");
    this.shadowRoot = null;
    this.isConnected = false;
  }
  attachShadow(opts = { mode: "open" }) {
    this.shadowRoot = new StubShadowRoot(this);
    this.shadowRoot.mode = opts?.mode || "open";
    return this.shadowRoot;
  }
}

const PERSISTENT_CUSTOM_ELEMENTS = new Map();

export class StubCustomElements {
  constructor() {
    this._registry = new Map(PERSISTENT_CUSTOM_ELEMENTS);
  }
  define(name, ctor) {
    const key = String(name).toLowerCase();
    this._registry.set(key, ctor);
    PERSISTENT_CUSTOM_ELEMENTS.set(key, ctor);
  }
  get(name) {
    return this._registry.get(String(name).toLowerCase());
  }
}

/**
 * Install Web Component + Shadow DOM shims onto globalThis for Node testing of
 * <citeguard-badge> and <venueledger-badge>.
 */
export function installWebComponentShims() {
  const saved = {
    HTMLElement: globalThis.HTMLElement,
    customElements: globalThis.customElements,
    CustomEvent: globalThis.CustomEvent,
    document: globalThis.document,
    Node: globalThis.Node,
  };

  const registry = new StubCustomElements();
  if (!globalThis.document) {
    globalThis.document = new StubDocument(null, new Set(), "http://127.0.0.1:8080/");
  }
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.customElements = registry;
  globalThis.CustomEvent = StubCustomEvent;
  if (!globalThis.Node) {
    globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  }

  function mountComponent(tagName, attrs = {}) {
    const Ctor = registry.get(tagName);
    assert.ok(Ctor, `Custom element <${tagName}> was not registered on customElements`);
    const el = new Ctor();
    el.tag = tagName;
    el.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        el.setAttribute(k, String(v));
      }
    }
    const events = [];
    const waitPromises = new Map();
    const origDispatch = el.dispatchEvent.bind(el);
    el.dispatchEvent = (ev) => {
      events.push(ev);
      const waiters = waitPromises.get(ev.type);
      if (waiters) {
        for (const resolve of waiters) resolve(ev);
        waitPromises.delete(ev.type);
      }
      return origDispatch(ev);
    };

    el.isConnected = true;
    if (typeof el.connectedCallback === "function") {
      el.connectedCallback();
    }

    return {
      el,
      shadowRoot: el.shadowRoot,
      events,
      waitForEvent(eventName, timeoutMs = 4000) {
        const existing = events.find((e) => e.type === eventName);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for <${tagName}> event "${eventName}" after ${timeoutMs}ms`));
          }, timeoutMs);
          if (!waitPromises.has(eventName)) waitPromises.set(eventName, []);
          waitPromises.get(eventName).push((ev) => {
            clearTimeout(timer);
            resolve(ev);
          });
        });
      },
      setAttr(k, v) {
        el.setAttribute(k, v);
      },
      disconnect() {
        el.isConnected = false;
        if (typeof el.disconnectedCallback === "function") el.disconnectedCallback();
      },
    };
  }

  function restore() {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }

  return { registry, mountComponent, restore };
}

// =============================================================================
// BridgeWindowShim — Real MessageChannel <-> serveActionBridge protocol over HTTP
// =============================================================================

/**
 * Simulates the browser iframe/window bridge host so ActionBridgeClient (runtime/action-transport.js)
 * communicates with a partner's bridge/action-bridge.html + bridge/agent-manifest.json +
 * bridge/bridge-actions.js over Node's native globalThis.MessageChannel, fetching HTML &
 * manifest over real HTTP (serve_site.mjs).
 */
export class BridgeWindowShim {
  static PROTOCOL = "nsdeploy-actions-v1";

  constructor({ pageOrigin, originToDir, validateActionModule, cloneActionData }) {
    this.pageOrigin = pageOrigin;
    this.originToDir = new Map(Object.entries(originToDir));
    this.validateData = validateActionModule;
    this.cloneData = cloneActionData;
    this.listeners = [];
    this.frames = [];
    this.dialogs = [];
    this.ports = [];
    this.saved = null;
  }

  install() {
    this.saved = {
      document: globalThis.document,
      window: globalThis.window,
    };
    const self = this;
    const baseDoc = this.saved.document instanceof StubDocument
      ? this.saved.document
      : new StubDocument(null, new Set(), `${this.pageOrigin}/`);

    // Augment document with iframe creation + body.append hook for ActionBridgeClient
    const origCreateElement = baseDoc.createElement.bind(baseDoc);
    baseDoc.createElement = (tag) => {
      if (tag === "iframe") {
        const iframe = new StubElement("iframe");
        iframe.contentWindow = {
          postMessage(message, targetOrigin, transfer) {
            self._handleConnect(iframe, message, targetOrigin, transfer);
          },
        };
        return iframe;
      }
      if (tag === "dialog") {
        const dlg = origCreateElement("dialog");
        const origShow = dlg.showModal.bind(dlg);
        dlg.showModal = () => {
          origShow();
          const text = dlg.children.map((c) => c.textContent || "").join(" ");
          self.dialogs.push(text);
          // Auto-cancel popup fallback dialogs just like ExampleWeb
          const cancelBtn = dlg.children.find((c) => c.textContent === "Cancel");
          if (cancelBtn && typeof cancelBtn.onclick === "function") {
            setTimeout(() => cancelBtn.onclick(), 0);
          }
        };
        return dlg;
      }
      return origCreateElement(tag);
    };

    const origBodyAppend = baseDoc.body.append.bind(baseDoc.body);
    baseDoc.body.append = (...nodes) => {
      origBodyAppend(...nodes);
      for (const node of nodes) {
        if (node?.tag === "iframe" && node.src) {
          const rec = {
            src: node.src,
            sandbox: node.sandbox,
            hidden: node.hidden,
            ready: false,
            error: null,
            removed: false,
            shared: [],
            executed: [],
          };
          node._bridgeRecord = rec;
          const origRemove = node.remove.bind(node);
          node.remove = () => {
            rec.removed = true;
            origRemove();
          };
          self.frames.push(rec);
          self._loadBridgeFrame(node, rec).catch((err) => {
            rec.error = err.message || String(err);
          });
        }
      }
    };

    globalThis.document = baseDoc;
    globalThis.window = {
      ...(this.saved.window || {}),
      location: new URL(`${this.pageOrigin}/`),
      addEventListener: (type, handler) => {
        if (type === "message") self.listeners.push(handler);
      },
      removeEventListener: (type, handler) => {
        if (type === "message") {
          const idx = self.listeners.indexOf(handler);
          if (idx >= 0) self.listeners.splice(idx, 1);
        }
      },
      open: () => null,
    };
  }

  restore() {
    if (!this.saved) return;
    for (const p of this.ports) {
      try {
        p.close();
      } catch {}
    }
    this.ports = [];
    if (this.saved.document === undefined) delete globalThis.document;
    else globalThis.document = this.saved.document;
    if (this.saved.window === undefined) delete globalThis.window;
    else globalThis.window = this.saved.window;
    this.saved = null;
  }

  async _loadBridgeFrame(iframe, rec) {
    const bridgeUrl = new URL(iframe.src);
    const htmlRes = await globalThis.fetch(bridgeUrl.href);
    if (!htmlRes.ok) {
      throw new Error(`Bridge HTML returned HTTP ${htmlRes.status}`);
    }
    if (htmlRes.headers.get("x-frame-options")) {
      throw new Error(`Bridge HTML sent forbidden X-Frame-Options: ${htmlRes.headers.get("x-frame-options")}`);
    }
    await htmlRes.text();

    const manifestUrl = new URL("agent-manifest.json", bridgeUrl.href).href;
    const manifestRes = await globalThis.fetch(manifestUrl);
    if (!manifestRes.ok) {
      throw new Error(`Bridge agent-manifest.json returned HTTP ${manifestRes.status}`);
    }
    const manifest = await manifestRes.json();

    const siteDir = this.originToDir.get(bridgeUrl.origin);
    if (!siteDir) {
      throw new Error(`No served directory registered for bridge origin ${bridgeUrl.origin}`);
    }

    const { ActionRegistry } = await import(
      pathToFileURL(path.join(siteDir, "runtime/actions.js")).href
    );
    const registry = new ActionRegistry();
    const scope = {
      base: new URL("./", bridgeUrl.href).href.replace(/\/$/, ""),
      network: manifest.networks[0].name,
    };

    const modPaths = [manifest.actions?.module, ...(manifest.actions?.modules || [])].filter(Boolean);
    for (const rel of new Set(modPaths)) {
      const modUrl = new URL(rel, bridgeUrl.href);
      const absMod = path.join(siteDir, decodeURIComponent(modUrl.pathname));
      const mod = await import(pathToFileURL(absMod).href);
      if (typeof mod.registerActions !== "function") {
        throw new Error(`Bridge module ${rel} does not export registerActions`);
      }
      await mod.registerActions({ register: registry.register.bind(registry, scope) });
    }

    if (rec.removed) return;
    iframe._bridgeRegistry = registry;
    rec.ready = true;
    const event = {
      source: iframe.contentWindow,
      origin: bridgeUrl.origin,
      data: { protocol: BridgeWindowShim.PROTOCOL, type: "ready" },
      ports: [],
    };
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  _handleConnect(iframe, message, targetOrigin, transfer) {
    if (
      message?.protocol !== BridgeWindowShim.PROTOCOL ||
      message?.type !== "connect" ||
      !Array.isArray(transfer) ||
      transfer.length !== 1
    ) {
      return;
    }
    const rec = iframe._bridgeRecord;
    const registry = iframe._bridgeRegistry;
    const caller = this.pageOrigin;
    const allowed = [...registry.entries.values()].filter(
      (e) =>
        e.availability !== "local-only" &&
        (e.callerOrigins.includes(caller) || e.callerOrigins.includes("*")),
    );
    rec.shared = allowed.map((e) => e.name);
    const seen = new Set();
    let busy = false;
    const port = transfer[0];
    this.ports.push(port);

    port.onmessage = async ({ data }) => {
      const id = data?.id;
      if (!Number.isSafeInteger(id)) return;
      try {
        const request = this.cloneData(data);
        if (request.type === "catalog") {
          const value = allowed.map(({ name, description, inputSchema, outputSchema, effect, availability }) => ({
            name,
            description,
            inputSchema,
            outputSchema,
            effect,
            availability,
          }));
          port.postMessage({ id, ok: true, value });
          return;
        }
        if (request.type !== "execute" || busy) {
          throw new Error("Invalid or concurrent action request.");
        }
        const entry = allowed.find((e) => e.name === request.name);
        if (!entry) {
          throw new Error("Action is not exposed to this caller.");
        }
        if (entry.effect !== "read" || entry.availability === "top-level") {
          throw new Error("This action requires its own confirmation window.");
        }
        if (typeof request.requestId !== "string" || request.requestId.length > 200 || seen.has(request.requestId)) {
          throw new Error("Invalid or repeated request ID.");
        }
        this.validateData(entry.inputSchema, request.args);
        busy = true;
        try {
          seen.add(request.requestId);
          rec.executed.push(entry.name);
          const value = this.cloneData(
            await entry.execute(request.args, {
              requestId: request.requestId,
              callerOrigin: caller,
            }),
          );
          if (entry.outputSchema) {
            this.validateData(entry.outputSchema, value, "result");
          }
          port.postMessage({ id, ok: true, value });
        } finally {
          busy = false;
        }
      } catch (err) {
        port.postMessage({ id, ok: false, error: String(err.message || err) });
      }
    };
    if (typeof port.start === "function") port.start();
  }
}

/**
 * Helper to install StubDocument from a site's index.html + StubOption before importing site modules.
 */
export async function installSiteDom(siteRelDir, pageUrl = "http://127.0.0.1:8080/", { setWindow = false } = {}) {
  const html = await readWorkspaceFile(path.join(siteRelDir, "index.html"));
  const doc = StubDocument.fromHtml(html, pageUrl);
  doc.readyState = "complete";
  globalThis.document = doc;
  globalThis.Option = StubOption;
  if (setWindow) {
    const winTarget = new StubElement("window");
    const loc = new URL(pageUrl);
    const prevWindow = globalThis.window;
    const prevLocation = globalThis.location;
    globalThis.window = {
      ...(prevWindow || {}),
      location: loc,
      addEventListener: (type, handler) => winTarget.addEventListener(type, handler),
      removeEventListener: (type, handler) => winTarget.removeEventListener(type, handler),
      dispatchEvent: (ev) => winTarget.dispatchEvent(ev),
    };
    globalThis.location = globalThis.window.location;
    doc.restoreWindow = () => {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
    };
  }
  return doc;
}

/**
 * Find a local specialist agent tool name from OpenAI tool schemas when front_man delegates
 * to a specialist instead of holding a partner or website tool directly (F8 / F14 multi-agent).
 */
export function pickLocalSpecialistTool(body, { preferKeywords = [], excludeNames = [] } = {}) {
  const excluded = new Set(["render_cruse", "venueledger_desk", "citeguard_desk", ...excludeNames]);
  const alreadyCalled = new Set();
  const msgs = body?.messages || [];
  let lastUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
  for (const m of currentTurnMsgs) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc.function?.name) alreadyCalled.add(tc.function.name);
      }
    }
  }
  const candidates = (body?.tools || [])
    .map((t) => ({
      name: t?.function?.name || "",
      desc: String(t?.function?.description || ""),
    }))
    .filter(
      (t) =>
        t.name &&
        !t.name.startsWith("website_") &&
        !t.name.startsWith("mcp_") &&
        !excluded.has(t.name) &&
        !alreadyCalled.has(t.name),
    );
  if (!candidates.length) return null;
  if (preferKeywords.length > 0) {
    const re = new RegExp(preferKeywords.join("|"), "i");
    const matched = candidates.find((c) => re.test(`${c.name} ${c.desc}`));
    if (matched) return matched.name;
  }
  return candidates[0].name;
}

function safeGetEl(id) {
  try {
    return globalThis.document?.getElementById?.(id) || null;
  } catch {
    return null;
  }
}

/**
 * Reset CiteGuard Desk App.page singleton cleanly between tests without ?t= module re-imports.
 */
export function resetDeskPage(App, fetchFn) {
  const page = App.page;
  page.papers = [];
  page.receipts = [];
  if (Array.isArray(page.egressLog)) page.egressLog = [];
  if (Array.isArray(page.egressAuditLog)) page.egressAuditLog = [];
  if ("_egressSeq" in page) page._egressSeq = 0;
  page._selectedGraphDoi = null;
  page.version = 0;
  if (fetchFn) page.setFetch(fetchFn);
  page.hideEgressBanner?.();
  const notesEl = safeGetEl("private-notes");
  if (notesEl) notesEl.value = "";
  const labelEl = safeGetEl("manuscript-label");
  if (labelEl) labelEl.value = "Draft Bibliography Audit";
  page.render();
  return page;
}

/**
 * Reset VenueLedger App.page singleton cleanly between tests without ?t= module re-imports.
 */
export function resetVenuePage(App, fetchFn) {
  const page = App.page;
  page.venues = [];
  page.dossiers = [];
  if ("candidates" in page) page.candidates = [];
  if ("candidatesQuery" in page) page.candidatesQuery = "";
  if ("privateNotes" in page) page.privateNotes = "";
  if ("grantCapUsd" in page) page.grantCapUsd = null;
  if ("selectedChartKey" in page) page.selectedChartKey = null;
  if (page.egressCounts && typeof page.egressCounts === "object") {
    page.egressCounts = { allowed: 0, blocked: 0 };
  }
  if (Array.isArray(page.egressLog)) page.egressLog = [];
  if (Array.isArray(page.egressAuditLog)) page.egressAuditLog = [];
  page.version = 0;
  try {
    globalThis.localStorage?.removeItem?.("venueledger-local-vault-v1");
  } catch {}
  if (fetchFn) page.setFetch(fetchFn);
  const notesEl = safeGetEl("private-notes");
  if (notesEl) notesEl.value = "";
  const capEl = safeGetEl("grant-cap-usd");
  if (capEl) capEl.value = "";
  const labelEl = safeGetEl("dossier-label");
  if (labelEl) labelEl.value = "Target Journal Shortlist";
  page.render();
  return page;
}
