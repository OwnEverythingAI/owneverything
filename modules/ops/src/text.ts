/** Sender text is untrusted. These make it safe to store and safe to show as a title. */

/**
 * Sender text as one visible line of at most 200 characters. Every format
 * character goes, not only direction overrides: zero-width characters, soft
 * hyphens, the tag block and the supplementary variation selectors are
 * invisible to a person and are the usual way to hide instructions from the
 * people who review what a model reads. Control characters become spaces.
 * The cut counts code points, so it never splits a surrogate pair.
 */
export function plainTitle(text: string): string {
  const visible = text
    .replace(/[\p{Cf}\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...visible].slice(0, 200).join("").trim();
}

/**
 * Postgres stores neither U+0000 nor, in jsonb, an unpaired surrogate. Neither
 * means anything in alert text, so U+0000 is removed and an unpaired surrogate
 * becomes U+FFFD. The delivery is not refused for them: a 400 is not retried,
 * and the alert would be lost over one stray character.
 */
export function storable(text: string): string {
  return text
    .replace(/\u0000/g, "")
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      "\uFFFD",
    );
}
