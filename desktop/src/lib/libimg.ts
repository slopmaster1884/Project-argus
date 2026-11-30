// «Библиотека»: pictures of articles. Only pictures from our own reader proxy (http://127.0.0.1:<its port>/content/…)
// or the argus-lib://<book>/<path> form the model writes are ever shown — never an external URL.
import { useEffect, useState } from "react";
import { isTauri, libraryProxy } from "./api";

let cached: string | null = null;
let pending: Promise<string | null> | null = null;

/** "http://127.0.0.1:<port>" (Tauri) or "<origin>/mock-lib" (vite preview demo: generated pictures in public/mock-lib). */
export function libImageBase(): Promise<string | null> {
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = (isTauri ? libraryProxy() : Promise.resolve(new URL("mock-lib", document.baseURI).href.replace(/\/$/, "")))
      .then((b) => (cached = b ? b.replace(/\/$/, "") : null))
      .catch(() => null)
      .finally(() => { pending = null; });
  }
  return pending;
}

export function useLibImageBase(): string | null {
  const [b, setB] = useState<string | null>(cached);
  useEffect(() => { if (!b) libImageBase().then(setB); }, [b]);
  return b;
}

/** argus-lib://<book>/<path> | /content/<book>/<path> | <proxy>/content/… → "/content/<book>/<path>", else null. */
export function libImagePath(u: string, base: string | null): string | null {
  const s = (u || "").trim();
  let p: string | null = null;
  if (s.startsWith("argus-lib://")) p = "/content/" + s.slice("argus-lib://".length).replace(/^\/+/, "");
  else if (s.startsWith("/content/")) p = s;
  else if (base && s.startsWith(base + "/content/")) p = s.slice(base.length);
  if (!p) return null;
  p = p.split(/[?#]/)[0];
  // one book, no climbing out, no odd characters
  if (!/^\/content\/[^/\s]+\/[^\s"'<>\\]+$/.test(p) || /(^|\/)\.\.?(\/|$)/.test(p) || /%2e%2e|%2f|%5c/i.test(p)) return null;
  return p;
}

/** Safe <img src> for a library picture, or null (unknown origin → not rendered). */
export function libImageSrc(u: string, base: string | null): string | null {
  const p = libImagePath(u, base);
  if (!p || !base) return null;
  try {
    const url = new URL(base + p);
    const ok = isTauri ? url.protocol === "http:" && url.hostname === "127.0.0.1" && base.startsWith(url.origin)
      : url.origin === location.origin;
    return ok ? url.href : null;
  } catch { return null; }
}
