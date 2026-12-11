/**
 * The OwnEverything mark on its tile: a ring and three bars, the middle bar
 * carrying the colour. The geometry is copied from the logo kit
 * (`svg/mark-on-dark.svg`). Do not redraw it.
 */
export function BrandMark() {
  return (
    <svg viewBox="0 0 58 36" aria-hidden="true" focusable="false">
      <g transform="translate(-3 -14)">
        <circle
          cx="21"
          cy="32"
          r="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="8"
        />
        <rect x="44" y="14" width="17" height="8" rx="4" fill="currentColor" />
        <rect
          className="brand-mark-accent"
          x="44"
          y="28"
          width="17"
          height="8"
          rx="4"
        />
        <rect x="44" y="42" width="17" height="8" rx="4" fill="currentColor" />
      </g>
    </svg>
  );
}
