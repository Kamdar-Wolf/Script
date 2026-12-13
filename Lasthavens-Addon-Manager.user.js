// ==UserScript==
// @name         Lasthavens Addon Manager – Android
// @namespace    lasthavens-addon-manager-userscript
// @version      0.3.2
// @description  Import vlastních addonů pro webový klient Lasthavens 3.3.5a.
// @match        https://lasthavens.com/play*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @require      https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js
// @homepageURL  https://github.com/Kamdar-Wolf/Script
// @updateURL    https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Lasthavens-Addon-Manager.user.js
// @downloadURL  https://raw.githubusercontent.com/Kamdar-Wolf/Script/main/Lasthavens-Addon-Manager.user.js
// @noframes
// @license      MIT
// ==/UserScript==

// Firefox pro Android: Tampermonkey → Nastavení → Pokročilý režim.
// Content Script API → UserScripts API Dynamic (případně UserScripts API).
// Poté zavři kartu hry a otevři https://lasthavens.com/play v nové kartě.
// Správce otevřeš příkazem „Lasthavens – správa addonů“ v menu Tampermonkey.
// Uživatel ověřil variantu 0.3.0 s tímto nastavením. Tato verze obnovuje
// stejný způsob spuštění a používá původní kontrolovaný import archivů.


// Adaptace projektu https://github.com/Jamba777/lasthavens-addon-manager (76c0e0e)
/*
MIT License

Copyright (c) 2026 Lasthavens Addon Manager contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

MIT License

Copyright (c) 2026 Arjun Barrett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
(() => {
"use strict";
if (!["/play", "/play/"].includes(location.pathname)) return;
const { unzipSync, zipSync } = fflate;

class AddonError extends Error {
  constructor(code, params = {}) {
    super(code);
    this.name = "AddonError";
    this.code = code;
    this.params = params;
  }
}

const decoder = new TextDecoder();
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768)
    s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
function unbase64(s) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function safePath(name) {
  const p = name.replaceAll("\\", "/");
  if (
    p.startsWith("/") ||
    /[\x00-\x1f:]/.test(p) ||
    p.split("/").some((s) => s === ".." || s === ".")
  )
    throw new AddonError("errorPath", { detail: name });
  return p;
}
function inspectZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (
      v.getUint32(i, true) === 0x06054b50 &&
      i + 22 + v.getUint16(i + 20, true) === bytes.length
    ) {
      e = i;
      break;
    }
  }
  if (e < 0) throw new AddonError("errorZip");
  if (v.getUint16(e + 4, true) || v.getUint16(e + 6, true))
    throw new AddonError("errorUnsupported");
  const count = v.getUint16(e + 10, true),
    start = v.getUint32(e + 16, true),
    length = v.getUint32(e + 12, true);
  if (count === 65535 || start === 0xffffffff || length === 0xffffffff)
    throw new AddonError("errorZip");
  if (start + length > e) throw new AddonError("errorZip");
  let totalSize = 0;
  let at = start;
  const meta = new Map(),
    seen = new Set();
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || v.getUint32(at, true) !== 0x02014b50)
      throw new AddonError("errorZip");
    const flags = v.getUint16(at + 8, true),
      method = v.getUint16(at + 10, true),
      size = v.getUint32(at + 24, true),
      n = v.getUint16(at + 28, true),
      extra = v.getUint16(at + 30, true),
      comment = v.getUint16(at + 32, true),
      offset = v.getUint32(at + 42, true);
    totalSize += size;
    if (totalSize > maxBytes) throw new Error("Rozbalený ZIP překračuje 32 MiB.");
    if (flags & 1 || ![0, 8].includes(method))
      throw new AddonError("errorUnsupported");
    if (at + 46 + n + extra + comment > start + length)
      throw new AddonError("errorZip");
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + n)),
      path = safePath(name);
    if (((v.getUint32(at + 38, true) >>> 16) & 0xf000) === 0xa000)
      throw new AddonError("errorUnsupported");
    if (offset + 30 > start || v.getUint32(offset, true) !== 0x04034b50)
      throw new AddonError("errorZip");
    const ln = v.getUint16(offset + 26, true),
      le = v.getUint16(offset + 28, true),
      compressed = v.getUint32(at + 20, true);
    if (
      offset + 30 + ln + le + compressed > start ||
      decoder.decode(bytes.subarray(offset + 30, offset + 30 + ln)) !== name
    )
      throw new AddonError("errorZip");
    if (seen.has(path.toLowerCase()))
      throw new AddonError("errorDuplicate", { detail: path });
    seen.add(path.toLowerCase());
    meta.set(name, { path, size, crc: v.getUint32(at + 16, true) });
    at += 46 + n + extra + comment;
  }
  if (at !== start + length) throw new AddonError("errorZip");
  return meta;
}
function tocMeta(text) {
  const m = {};
  for (const line of text.split(/\r?\n/)) {
    const x = line.match(/^##\s*([^:]+):\s*(.*)$/);
    if (x) m[x[1].trim().toLowerCase()] = x[2].trim();
  }
  const clean = (s) => (s || "").replace(/\|c[0-9a-f]{8}|\|r/gi, "");
  return {
    title: clean(m.title),
    version: clean(m.version),
    notes: clean(m.notes),
    interface: m.interface || "",
    dependencies: (m.dependencies || m.requireddeps || m.deps || "")
      .split(/[,\s]+/)
      .filter(Boolean),
  };
}
async function importZip(bytes) {
  const meta = inspectZip(bytes),
    raw = unzipSync(bytes, { filter: (f) => meta.has(f.name) }),
    files = new Map();
  for (const [name, data] of Object.entries(raw)) {
    const m = meta.get(name);
    if (!m || data.length !== m.size || crc32(data) !== m.crc)
      throw new AddonError("errorIntegrity", { detail: name });
    if (!m.path.endsWith("/") && !m.path.startsWith("__MACOSX/"))
      files.set(m.path, data);
  }
  const roots = [];
  for (const path of files.keys()) {
    const parts = path.split("/"),
      toc = parts.pop(),
      folder = parts.at(-1);
    if (folder && toc.toLowerCase() === folder.toLowerCase() + ".toc")
      roots.push({ root: parts.join("/"), folder, toc: path });
  }
  // Also accept a ZIP containing the contents of one addon folder.
  {
    const tocs = [...files.keys()].filter(
      (p) => !p.includes("/") && /\.toc$/i.test(p),
    );
    if (tocs.length === 1)
      roots.push({ root: "", folder: tocs[0].slice(0, -4), toc: tocs[0] });
  }
  if (!roots.length) throw new AddonError("errorToc");
  // Embedded libraries belong to their parent addon, not separate addons.
  const topRoots = roots.filter(
    (r) =>
      !roots.some(
        (parent) =>
          parent !== r &&
          (parent.root === "" ||
            r.root.toLowerCase().startsWith(parent.root.toLowerCase() + "/")),
      ),
  );
  roots.splice(0, roots.length, ...topRoots);
  const addons = [],
    seen = new Set();
  for (const r of roots) {
    if (
      !/^[A-Za-z0-9_-]+$/.test(r.folder) ||
      r.folder.toLowerCase().startsWith("blizzard_")
    )
      throw new AddonError("errorFolder", { detail: r.folder });
    if (seen.has(r.folder.toLowerCase()))
      throw new AddonError("errorFolder", { detail: r.folder });
    seen.add(r.folder.toLowerCase());
    const info = tocMeta(decoder.decode(files.get(r.toc))),
      own = {};
    let size = 0;
    for (const [p, data] of files) {
      if (r.root && !p.startsWith(r.root + "/")) continue;
      if (
        roots.some(
          (other) =>
            other !== r &&
            other.root.startsWith(r.root + "/") &&
            p.startsWith(other.root + "/"),
        )
      )
        continue;
      const relative = r.root ? p.slice(r.root.length + 1) : p;
      if (/(^|\/)\.(git|svn)(\/|$)/.test(relative)) continue;
      own[relative] = base64(data);
      size += data.length;
    }
    if (
      !Object.keys(own).some(
        (p) => p.toLowerCase() === r.folder.toLowerCase() + ".toc",
      )
    )
      throw new AddonError("errorToc");
    const signature = new TextEncoder().encode(
      JSON.stringify(
        Object.entries(own).sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
    const digest = [
      ...new Uint8Array(await crypto.subtle.digest("SHA-256", signature)),
    ]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
    addons.push({
      ...info,
      title: info.title || r.folder,
      folder: r.folder,
      files: own,
      size,
      digest,
      enabled: false,
      importedAt: Date.now(),
      warnings:
        info.interface && !info.interface.split(/[,\s]+/).includes("30300")
          ? ["TOC не заявляет Interface 30300. Совместимость не подтверждена."]
          : [],
    });
  }
  return addons;
}
function exportZip(addon) {
  return zipSync(
    Object.fromEntries(
      Object.entries(addon.files).map(([p, s]) => [
        addon.folder + "/" + p,
        unbase64(s),
      ]),
    ),
    { level: 6 },
  );
}

const emptyLibrary = () => ({ revision: "empty", addons: [] });
function mergeAddons(library, items) {
  const next = library.addons.map((a) => ({ ...a }));
  for (const item of items) {
    const at = next.findIndex(
      (a) => a.folder.toLowerCase() === item.folder.toLowerCase(),
    );
    const addon = { ...item, enabled: at >= 0 ? next[at].enabled : false };
    if (at >= 0) next[at] = addon;
    else next.push(addon);
  }
  return { ...library, addons: next };
}
function toggleAddon(library, folder, enabled) {
  return {
    ...library,
    addons: library.addons.map((a) =>
      a.folder === folder ? { ...a, enabled } : a,
    ),
  };
}
function removeAddon(library, folder) {
  return {
    ...library,
    addons: library.addons.filter((a) => a.folder !== folder),
  };
}
function missingDependencies(addon, library) {
  return addon.dependencies.filter(
    (dep) =>
      !library.addons.some(
        (a) => a.enabled && a.folder.toLowerCase() === dep.toLowerCase(),
      ),
  );
}

// Runs both on the page and in game workers. All addon bytes stay local.
const LHInstallOverlay = function (files, base) {
  const Native = XMLHttpRequest,
    paths = Object.keys(files);
  const entries = paths.map((p) => files[p].size + "\t" + p).join("\n");
  const origin = new URL(base).origin;
  const findBlock = (path) => {
    const match = path.match(/^\/blocks\/(.+)\/\d+-(\d+)-(\d+)k\.bin$/);
    if (!match) return null;
    let name;
    try {
      name = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    if (!Object.hasOwn(files, name)) return null;
    const length = Number(match[3]) * 1024;
    return { file: files[name], start: Number(match[2]) * length, length };
  };
  if (typeof window !== "undefined" && paths.length) {
    // The page also prefetches WebVFS blocks using fetch, outside the worker.
    const nativeFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, options) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        base,
      );
      const method =
        options?.method ?? (input instanceof Request ? input.method : "GET");
      const block =
        url.origin === origin && method.toUpperCase() === "GET"
          ? findBlock(url.pathname)
          : null;
      if (!block) return nativeFetch(input, options);
      const { file, start, length } = block;
      if (!length || start >= file.size)
        return new Response(null, { status: 416 });
      const end = Math.min(start + length, file.size) - 1;
      const result = await nativeFetch(file.url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal:
          options?.signal ??
          (input instanceof Request ? input.signal : undefined),
      });
      if (result.status === 206)
        return new Response(result.body, {
          headers: { "Content-Type": "application/octet-stream" },
        });
      if (!result.ok) return result;
      const full = await result.blob();
      return new Response(
        full.slice(start, end + 1, "application/octet-stream"),
      );
    };
  }
  globalThis.XMLHttpRequest = class extends Native {
    open(method, url, ...args) {
      this.answer = null;
      this.p = new URL(String(url), base);
      this.method = method;
      this.path = decodeURIComponent(this.p.pathname);
      this.local = paths.find(
        (p) =>
          this.path === "/game/" + p ||
          this.path.startsWith("/blocks/" + p + "/"),
      );
      this.bundle =
        /^\/blocks\/Interface\/AddOns\/[^/]+\/bundle-/.test(this.path) &&
        paths.some((p) =>
          this.path.startsWith(
            "/blocks/" + p.split("/").slice(0, 3).join("/") + "/",
          ),
        );
      return super.open(
        method,
        this.local ? files[this.local].url : this.p.href,
        ...args,
      );
    }
    setRequestHeader(k, v) {
      if (this.local && k.toLowerCase() === "range") {
        this.range = v;
        return;
      }
      return super.setRequestHeader(k, v);
    }
    send(body) {
      if (this.bundle && this.method === "GET") {
        this.answer = { status: 404, text: "" };
        return;
      }
      if (this.local && this.method === "GET") {
        const type = this.responseType;
        this.responseType = "arraybuffer";
        super.send();
        let bytes = new Uint8Array(super.response);
        let start = 0,
          end = bytes.length;
        const block = this.path.match(/\/(\d+)-(\d+)-(\d+)k\.bin$/);
        if (block) {
          start = Number(block[2]) * Number(block[3]) * 1024;
          end = start + Number(block[3]) * 1024;
        }
        if (this.range) {
          const m = this.range.match(/bytes=(\d+)-(\d+)/);
          if (m) {
            start = +m[1];
            end = +m[2] + 1;
          }
        }
        bytes = bytes.slice(start, end);
        this.answer = { status: this.range ? 206 : 200, bytes, type };
        return;
      }
      const r = super.send(body);
      if (this.path === "/game-manifest.txt" && super.status === 200 && entries)
        this.answer = {
          status: 200,
          text: super.responseText.trimEnd() + "\n" + entries + "\n",
        };
      return r;
    }
    get status() {
      return this.answer?.status ?? super.status;
    }
    get readyState() {
      return this.answer ? 4 : super.readyState;
    }
    get responseText() {
      return this.answer
        ? (this.answer.text ?? new TextDecoder().decode(this.answer.bytes))
        : super.responseText;
    }
    get response() {
      return this.answer
        ? this.answer.bytes
          ? this.answer.type === "arraybuffer"
            ? this.answer.bytes.buffer
            : new TextDecoder().decode(this.answer.bytes)
          : this.answer.text
        : super.response;
    }
  };
};

function installLoader(payload, install, channel) {
  function setStatus(message) {
    window.postMessage({ channel, message }, location.origin);
  }
  let caughtWorker = false;
  const prepare = async (payload) => {
    if (payload.error) throw Error(payload.error);
    const files = {},
      folders = payload.addons.map((a) => a.folder);
    const manifest = await fetch("/game-manifest.txt", { signal: AbortSignal.timeout(10000) });
    if (!manifest.ok) throw new Error("Manifest hry je nedostupný (HTTP " + manifest.status + ").");
    const original = await manifest.text();
    for (const folder of folders)
      if (
        original
          .toLowerCase()
          .includes("interface/addons/" + folder.toLowerCase() + "/")
      )
        throw Error("Built-in addon folder conflict: " + folder);
    for (const a of payload.addons)
      for (const [p, b64] of Object.entries(a.files)) {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        files["Interface/AddOns/" + a.folder + "/" + p] = {
          size: bytes.length,
          url: URL.createObjectURL(new Blob([bytes])),
        };
      }
    // Mask cached local-addon records only in reads, preserving every byte position.
    // Persistent blocks.idx is never edited by the extension.
    const spans = [];
    try {
      const root = await navigator.storage.getDirectory();
      const text = await (
        await (await root.getFileHandle("blocks.idx")).getFile()
      ).text();
      let offset = 0;
      for (const line of text.split("\n")) {
        const cols = line.split("\t");
        if (
          cols.length === 5 &&
          folders.some((f) =>
            cols[4]
              .toLowerCase()
              .startsWith("interface/addons/" + f.toLowerCase() + "/"),
          )
        ) {
          const h = line.indexOf("\t") + 1;
          spans.push([offset + h, cols[1].length, 48]);
          const pathAt = line.lastIndexOf("\t") + 1;
          spans.push([offset + pathAt, 1, 35]);
        }
        offset += new TextEncoder().encode(line + "\n").length;
      }
    } catch (e) {
      if (e.name !== "NotFoundError") throw e;
    }
    install(files, location.href);
    setStatus("Připravené addony: " + folders.join(", ") + ". Načtení ověř ve hře.");
    return { files, spans };
  };
  const NativeWorker = window.Worker;
  const ready = prepare(payload).catch((error) => {
    setStatus("Příprava addonů selhala. " + error.message);
    return { files: {}, spans: [] };
  });
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      if (options?.name !== "em-pthread" || options.type === "module") {
        super(url, options);
        return;
      }
      if (!caughtWorker) setStatus("Zachycený worker: em-pthread/classic.");
      caughtWorker = true;
      const original = new URL(String(url), location.href).href;
      const source = `const queue=[];function boot(e){if(!e.data?.__lhBoot){queue.push(e);return}removeEventListener('message',boot);if(!Object.keys(e.data.files).length){importScripts(${JSON.stringify(original)});for(const event of queue)dispatchEvent(new MessageEvent('message',{data:event.data,ports:event.ports}));return;}(${install.toString()})(e.data.files,${JSON.stringify(original)});importScripts(${JSON.stringify(original)});if(e.data.spans.length&&typeof assignWasmImports==='function'){const assign=assignWasmImports;assignWasmImports=function(){assign();const io=wasmImports.WebVfsStoreIo;wasmImports.WebVfsStoreIo=function(file,write,ptr,count,at){const got=io(file,write,ptr,count,at);if(file===1&&!write&&got>0){for(const [start,len,value]of e.data.spans){const lo=Math.max(start,at),hi=Math.min(start+len,at+got);if(hi>lo)HEAPU8.fill(value,ptr+lo-at,ptr+hi-at)}}return got}};}postMessage({__lhWorkerStarted:true});for(const event of queue)dispatchEvent(new MessageEvent('message',{data:event.data,ports:event.ports}));}addEventListener('message',boot);`;
      const workerUrl = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
      try {
        super(workerUrl, options);
      } catch (error) {
        URL.revokeObjectURL(workerUrl);
        setStatus("Prohlížeč odmítl upravený worker: " + error.message);
        super(url, options);
        return;
      }

      this.addEventListener("message", event => {
        if (event.data?.__lhWorkerStarted) {
          event.stopImmediatePropagation();
          URL.revokeObjectURL(workerUrl);
          setStatus("Herní worker spustil původní kód.");
        }
      }, true);
      this.addEventListener("error", event => {
        URL.revokeObjectURL(workerUrl);
        setStatus("Chyba workeru: " + (event.message || "bez bližšího popisu"));
      }, { once: true });
      ready.then(data => this.postMessage({ __lhBoot: true, ...data }));
    }
  };

  setStatus("Herní část potvrdila spuštění v kontextu stránky.");
  setTimeout(() => {
    if (!caughtWorker) setStatus("Po 15 s nebyl zachycen žádný herní worker em-pthread.");
  }, 15000);
}

function inject(addons) {
  const channel = "lh-android-" + crypto.randomUUID();
  let confirmed = false;
  window.addEventListener("message", event => {
    if (event.origin !== location.origin ||
        event.data?.channel !== channel ||
        typeof event.data?.message !== "string") return;
    if (event.data.message.startsWith("Herní část potvrdila")) confirmed = true;
    setStatus(event.data.message);
  });

  function run() {
    const script = document.createElement("script");
    const payload = JSON.stringify({ addons }).replace(/</g, "\\u003c");
    script.textContent = "(" + installLoader.toString() + ")(" + payload +
      "," + LHInstallOverlay.toString() + "," + JSON.stringify(channel) + ");";
    document.documentElement.append(script);
    script.remove();
    setTimeout(() => {
      if (!confirmed) setStatus("Herní část nepotvrdila spuštění v kontextu stránky.");
    }, 3000);
  }

  if (document.documentElement) run();
  else {
    const observer = new MutationObserver(() => {
      if (!document.documentElement) return;
      observer.disconnect();
      run();
    });
    observer.observe(document, { childList: true });
  }
}

const key = "lasthavens-addons";
const maxBytes = 32 * 1024 * 1024;
let message = "Žádné zapnuté addony.";
let statusLine;
let mountedPanel;
const history = [];
let list;
let busy = false;

function setStatus(text) {
  history.push(String(text).slice(0, 350));
  if (history.length > 20) history.shift();
  message = history.join("\n");
  if (statusLine) statusLine.textContent = message;
}

function readLibrary() {
  const library = GM_getValue(key, emptyLibrary());
  if (!Array.isArray(library.addons)) throw new Error("Neplatná uložená knihovna.");
  return library;
}

function saveLibrary(library) {
  if (library.addons.reduce((sum, addon) => sum + addon.size, 0) > 2 * maxBytes)
    throw new Error("Knihovna překračuje 64 MiB.");
  GM_setValue(key, library);
  render(library);
  setStatus("Uloženo. Změny se projeví po obnovení hry.");
}

function el(tag, label) {
  const node = document.createElement(tag);
  if (label) node.textContent = label;
  return node;
}

function button(label, action) {
  const node = el("button", label);
  node.type = "button";
  node.addEventListener("click", () => {
    if (busy) return;
    try {
      action();
    } catch (error) {
      setStatus(error.message);
    }
  });
  return node;
}

function render(library) {
  if (!list) return;
  list.replaceChildren();
  if (!library.addons.length) list.append(el("p", "Zatím žádné addony."));
  for (const addon of library.addons) {
    const row = el("article");
    row.append(el("strong", addon.title + (addon.version ? " · " + addon.version : "")));
    if (addon.interface && !addon.interface.split(/[,\s]+/).includes("30300"))
      row.append(el("small", "TOC neuvádí Interface 30300."));
    const controls = el("div");
    controls.append(
      button(addon.enabled ? "Vypnout" : "Zapnout", () =>
        saveLibrary(toggleAddon(readLibrary(), addon.folder, !addon.enabled))),
      button("Odebrat", () => {
        if (window.confirm("Odebrat addon " + addon.folder + "?"))
          saveLibrary(removeAddon(readLibrary(), addon.folder));
      }),
    );
    row.append(controls);
    list.append(row);
  }
}

function mount() {
  if (mountedPanel?.isConnected) return;
  if (!document.body) {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
    return;
  }
  const host = el("div");
  mountedPanel = host;
  host.style.cssText = "all:initial;position:fixed;inset:0;display:grid;place-items:center;background:#0009;z-index:2147483647";
  const shadow = host.attachShadow({ mode: "closed" });
  const css = el("style");
  css.textContent = [
    "*{box-sizing:border-box}",
    "button{font:15px system-ui;background:#23314c;color:#fff;border:1px solid #71819d;border-radius:6px;padding:8px 12px;min-height:44px}",
    "section{font:15px system-ui;color:#fff;background:#182233;border:1px solid #71819d;border-radius:8px;padding:12px;width:min(360px,calc(100vw - 24px));max-height:80vh;overflow:auto}",
    "header,article div{display:flex;align-items:center;gap:8px}",
    "header{justify-content:space-between}",
    "article{border-top:1px solid #596783;padding:8px 0}",
    "article div{margin-top:6px}",
    "small{display:block;color:#ffdd99}",
    "p,strong{overflow-wrap:anywhere}",
  ].join("\n");
  const panel = el("section");
  panel.setAttribute("aria-label", "Správce addonů");
  const header = el("header");
  header.append(el("strong", "Lasthavens – správa addonů"), button("Zavřít", () => {
    host.remove();
    statusLine = list = null;
  }));
  const input = el("input");
  input.type = "file";
  input.accept = ".zip,application/zip";
  input.hidden = true;
  const importButton = button("Importovat ZIP", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files[0];
    input.value = "";
    if (!file || busy) return;
    busy = true;
    importButton.disabled = true;
    try {
      if (file.size > maxBytes) throw new Error("ZIP překračuje 32 MiB.");
      setStatus("Načítám ZIP…");
      const items = await importZip(new Uint8Array(await file.arrayBuffer()));
      saveLibrary(mergeAddons(readLibrary(), items));
      setStatus("Importováno: " + items.length + ". Nové addony zapni a obnov hru.");
    } catch (error) {
      const labels = {
        errorZip: "Neplatný ZIP.",
        errorToc: "ZIP neobsahuje rozpoznatelný soubor addonu .toc.",
        errorUnsupported: "ZIP používá nepodporovaný formát.",
      };
      setStatus("Import selhal. " + (labels[error.code] || error.message));
    } finally {
      busy = false;
      importButton.disabled = false;
    }
  });
  statusLine = el("pre", message);
  statusLine.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;font:inherit";
  statusLine.setAttribute("role", "status");
  list = el("div");
  panel.append(header, input, importButton, statusLine, list);
  shadow.append(css, panel);
  document.body.append(host);
  try {
    render(readLibrary());
  } catch (error) {
    importButton.disabled = true;
    setStatus(error.message);
  }
}

GM_registerMenuCommand("Lasthavens – správa addonů", mount);

try {
  const addons = readLibrary().addons.filter(addon => addon.enabled)
    .map(({ folder, files }) => ({ folder, files }));
  if (addons.length) inject(addons);
} catch (error) {
  setStatus("Správce se nepodařilo spustit. " + error.message);
}
})();
