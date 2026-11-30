// «Библиотека»: an article as a card in the chat (agent tools library_search / library_open, «Командир» pre-search).
// Pictures come only through the reader proxy (lib/libimg.ts); a card without pictures looks as before.
import { useState } from "react";
import { BookOpen, ExternalLink } from "lucide-react";
import type { ArticleRef, LibImage } from "../lib/types";
import { useCluster } from "../store/cluster";
import { splitContentPath } from "../lib/api";
import { libImageSrc, useLibImageBase } from "../lib/libimg";
import { tr } from "../lib/i18n";

/** library picture or nothing (unknown origin / failed to load) */
export function LibPicture({ im, className, base }: { im: LibImage; className?: string; base: string | null }) {
  const [bad, setBad] = useState(false);
  const src = libImageSrc(im.url || im.lib || im.path, base);
  if (!src || bad) return null;
  return <img src={src} alt={im.caption} title={im.caption} loading="lazy" decoding="async" draggable={false}
    onError={() => setBad(true)} className={className} />;
}

export default function ArticleCard({ a, n, gallery }: { a: ArticleRef; n?: number; gallery?: boolean }) {
  const open = useCluster((s) => s.openInLibrary);
  const base = useLibImageBase();
  const book = a.book || splitContentPath(a.path)?.[0] || "";
  const go = () => open({ book, path: a.path, title: a.title });
  const imgs = (a.images ?? []).filter((im) => libImageSrc(im.url || im.lib || im.path, base));
  const thumb = !gallery && imgs[0];
  const pics = gallery ? imgs.slice(0, 4) : [];
  return (
    <div className="panel min-w-0 overflow-hidden p-3">
      <div className="flex min-w-0 gap-3">
        {thumb ? (
          <button onClick={go} title={tr("Открыть в библиотеке", "Open in library")}
            className="h-16 w-16 shrink-0 overflow-hidden rounded-md border border-pl-line/70 bg-pl-bg0 hover:border-pl-blue/60">
            <LibPicture im={thumb} base={base} className="h-full w-full object-cover" />
          </button>
        ) : <BookOpen size={16} className="mt-0.5 shrink-0 text-pl-blue" />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            {n != null && <span className="font-mono text-2xs text-pl-dim">[{n}]</span>}
            <span className="min-w-0 truncate text-sm text-pl-text" title={a.title}>{a.title}</span>
          </div>
          <div className="truncate text-2xs text-pl-dim" title={a.path}>{a.bookTitle || book}</div>
          {a.snippet && <div className={`mt-1 text-xs leading-5 text-pl-mute ${thumb ? "line-clamp-2" : "line-clamp-3"}`}>{a.snippet}</div>}
          {!pics.length && !thumb && (
            <button className="btn mt-2" onClick={go}>
              <ExternalLink size={12} /> {tr("Открыть в библиотеке", "Open in library")}
            </button>
          )}
        </div>
      </div>
      {thumb && (
        <button className="btn mt-2 max-w-full" onClick={go}>
          <ExternalLink size={12} className="shrink-0" /> <span className="truncate">{tr("Открыть в библиотеке", "Open in library")}</span>
        </button>
      )}
      {pics.length > 0 && (
        <>
          <div className={`mt-3 grid gap-2 ${pics.length === 1 ? "grid-cols-1" : pics.length === 3 ? "grid-cols-3" : "grid-cols-2 sm:grid-cols-4"}`}>
            {pics.map((im) => (
              <button key={im.path} onClick={go} title={im.caption || a.title}
                className="group/pic flex min-w-0 flex-col overflow-hidden rounded-md border border-pl-line/70 bg-pl-bg0 text-left hover:border-pl-blue/60">
                <LibPicture im={im} base={base} className={`w-full object-cover ${pics.length === 1 ? "aspect-[16/9] max-h-56" : "aspect-[4/3]"}`} />
                {im.caption && <span className="line-clamp-2 px-2 py-1.5 text-2xs leading-4 text-pl-mute group-hover/pic:text-pl-text">{im.caption}</span>}
              </button>
            ))}
          </div>
          <button className="btn mt-2" onClick={go}>
            <ExternalLink size={12} /> {tr("Открыть в библиотеке", "Open in library")}
          </button>
        </>
      )}
    </div>
  );
}

/** A row of cards (up to `max`); `gallery` — the opened article (library_open): pictures with captions. */
export function ArticleCards({ cards, max = 3, gallery }: { cards: ArticleRef[]; max?: number; gallery?: boolean }) {
  if (!cards.length) return null;
  const one = Math.min(max, cards.length) === 1;
  return (
    <div className={`mt-2 grid gap-2 ${one ? "max-w-2xl" : "sm:grid-cols-2 xl:grid-cols-3"}`}>
      {cards.slice(0, max).map((c, i) => <ArticleCard key={c.path + i} a={c} n={one && gallery ? undefined : i + 1} gallery={gallery} />)}
    </div>
  );
}
