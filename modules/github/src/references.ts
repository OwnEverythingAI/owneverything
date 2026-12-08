/** At most this many candidates of each kind are resolved per delivery. */
export const MAX_REFERENCES = 10;

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const explicit = new RegExp(`(?<![A-Za-z0-9])(task|ticket):(${uuid})(?![A-Za-z0-9-])`, "gi");
// ADR 0046 identifier shape: a 2–10 character project key, a hyphen and a number.
const identifier = "([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8})(?![A-Za-z0-9])";
const branchIdentifier = new RegExp(`(?<![A-Za-z0-9])${identifier}`, "g");
const textIdentifier = new RegExp(`(?<![A-Za-z0-9-])${identifier.replace("[A-Za-z][A-Za-z0-9]", "[A-Z][A-Z0-9]")}`, "g");

/**
 * Find task and ticket references in a pull request or issue. Detection is
 * a pure text scan; every candidate is still validated through Projects' or
 * Support's public actions before a link is written.
 *
 * - `task:<uuid>` and `ticket:<uuid>` anywhere, in any case.
 * - Task identifiers such as `ONB-12` (ADR 0046): uppercase in titles and
 *   bodies, any case in branch names (`feat/onb-12-export`).
 */
export function detectReferences(input: {
  branch: string | null;
  title: string;
  body: string | null;
}) {
  const tasks = new Set<string>();
  const tickets = new Set<string>();
  const identifiers = new Set<string>();
  const texts = [input.branch ?? "", input.title, input.body ?? ""];
  for (const text of texts)
    for (const match of text.matchAll(explicit)) {
      const set = match[1]!.toLowerCase() === "task" ? tasks : tickets;
      if (set.size < MAX_REFERENCES) set.add(match[2]!.toLowerCase());
    }
  const scans: [string, RegExp][] = [
    [input.branch ?? "", branchIdentifier],
    [input.title, textIdentifier],
    [input.body ?? "", textIdentifier],
  ];
  for (const [text, pattern] of scans)
    for (const match of text.matchAll(pattern))
      if (identifiers.size < MAX_REFERENCES) identifiers.add(match[1]!.toUpperCase());
  return {
    tasks: [...tasks],
    tickets: [...tickets],
    identifiers: [...identifiers],
  };
}
