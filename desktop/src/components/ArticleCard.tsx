// «Библиотека»: an article as a card in the chat (agent tools library_search / library_open, «Командир» pre-search).
import { BookOpen, ExternalLink } from "lucide-react";
import type { ArticleRef } from "../lib/types";
import { useCluster } from "../store/cluster";
import { splitContentPath } from "../lib/api";
import { tr } from "../lib/i18n";

export default function ArticleCard({ a, n }: { a: ArticleRef; n?: number }) {
  const open = useCluster((s) => s.openInLibrary);
  const book = a.book || splitContentPath(a.path)?.[0] || "";
  return (
    <div className="panel flex min-w-0 gap-3 p-3">
      <BookOpen size={16} className="mt-0.5 shrink-0 text-pl-blue" />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          {n != null && <span className="font-mono text-2xs text-pl-dim">[{n}]</span>}
          <span className="min-w-0 truncate text-sm text-pl-text" title={a.title}>{a.title}</span>
        </div>
        <div className="truncate text-2xs text-pl-dim" title={a.path}>{a.bookTitle || book}</div>
        {a.snippet && <div className="mt-1 line-clamp-3 text-xs leading-5 text-pl-mute">{a.snippet}</div>}
        <button className="btn mt-2" onClick={() => open({ book, path: a.path, title: a.title })}>
          <ExternalLink size={12} /> {tr("Открыть в библиотеке", "Open in library")}
        </button>
      </div>
    </div>
  );
}

/** A row of cards (up to `max`). */
export function ArticleCards({ cards, max = 3 }: { cards: ArticleRef[]; max?: number }) {
  if (!cards.length) return null;
  return (
    <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
      {cards.slice(0, max).map((c, i) => <ArticleCard key={c.path + i} a={c} n={i + 1} />)}
    </div>
  );
}
