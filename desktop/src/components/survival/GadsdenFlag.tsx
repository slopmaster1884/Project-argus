// Gadsden flag (1775 design, public domain) — drawn from scratch for Argus: yellow field, coiled rattlesnake,
// "DONT TREAD ON ME" in small caps under it. Used as the «Режим выживания» indicator.

export default function GadsdenFlag({ size = 18, title, className }: { size?: number; title?: string; className?: string }) {
  const w = Math.round(size * 1.5);
  const ink = "#1f2a10";
  const body = "#4c6b22";
  return (
    <svg width={w} height={size} viewBox="0 0 60 40" className={className} role="img" aria-label={title ?? "Gadsden flag"}>
      {title && <title>{title}</title>}
      <rect x="0.5" y="0.5" width="59" height="39" rx="3" fill="#F5C518" stroke="#b58e00" strokeWidth="1" />
      {/* grass */}
      <path d="M12 30.5 L48 30.5" stroke="#5a7a20" strokeWidth="1.2" strokeLinecap="round" />
      <g stroke={ink} strokeWidth="0.9" strokeLinejoin="round">
        {/* coils, bottom to top */}
        <ellipse cx="30" cy="27" rx="13" ry="3.6" fill={body} />
        <ellipse cx="30.5" cy="22.6" rx="10" ry="3.2" fill={body} />
        <ellipse cx="31" cy="18.6" rx="7" ry="2.8" fill={body} />
        {/* inner shading of the coils */}
        <path d="M20 27 Q30 24.6 40 27" fill="none" strokeWidth="0.6" opacity="0.7" />
        <path d="M23 22.6 Q30.5 20.6 38 22.6" fill="none" strokeWidth="0.6" opacity="0.7" />
        {/* neck rising from the top coil, head facing right, open mouth */}
        <path d="M27 18 C24 14 24 10 28.5 8.2 C31.5 7 34.5 7.6 36.6 8.8 L41.5 7.4 L38.4 10.1 L41.6 11.6 L36.4 11.6 C34.4 12.6 31.4 12.4 30.4 13.6 C29.6 14.8 30.8 16.6 32 17.6 Z" fill={body} />
        {/* tail + rattle on the left */}
        <path d="M17.4 27.4 C15 27 13.6 25.4 14.2 23.6" fill="none" stroke={body} strokeWidth="1.8" strokeLinecap="round" />
        <path d="M13.2 23.4 l1.6 -0.6 l0.4 -1.6 l-1.6 0.4 Z M12.6 21.8 l1.4 -0.6 l0.2 -1.4 l-1.4 0.4 Z" fill="#c9a227" strokeWidth="0.6" />
      </g>
      {/* eye + tongue */}
      <circle cx="33.4" cy="9.4" r="0.75" fill="#F5C518" />
      <path d="M41.5 9.6 l3 -0.8 M41.5 9.6 l3 0.8" stroke="#b3261e" strokeWidth="0.6" strokeLinecap="round" />
      <text x="30" y="36.6" textAnchor="middle" fontFamily="Georgia, 'Times New Roman', serif" fontWeight="700" fontSize="4.6" letterSpacing="0.35" fill={ink}>
        DONT TREAD ON ME
      </text>
    </svg>
  );
}
