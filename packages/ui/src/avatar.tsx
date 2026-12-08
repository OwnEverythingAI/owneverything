export interface AvatarProps {
  /** Display name; initials and the tint derive from it. */
  name: string | null | undefined;
  /** Pixel size of the square. Defaults to 20. */
  size?: number;
  /** Rounded square for organizations, circle (default) for people. */
  shape?: "circle" | "square";
  className?: string;
}

const TINTS = 6;

/** Up to two initials: first and last word of the name. */
export function avatarInitials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "";
  return (first + last).toUpperCase();
}

/** Stable tint index for a name, so the same person keeps the same colour. */
export function avatarTint(name: string | null | undefined): number {
  let hash = 0;
  for (const char of (name ?? "").trim().toLowerCase())
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % TINTS;
}

/**
 * A decorative initials avatar. It is hidden from assistive technology: place
 * it beside the visible or accessible name it illustrates.
 */
export function Avatar({ name, size = 20, shape = "circle", className }: AvatarProps) {
  const initials = avatarInitials(name);
  const classes = [
    "oe-avatar",
    shape === "square" ? "oe-avatar-square" : "",
    initials ? `oe-avatar-tint-${avatarTint(name)}` : "oe-avatar-empty",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <span
      className={classes}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.44)),
      }}
    >
      {initials}
    </span>
  );
}
