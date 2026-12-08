import { addDays } from "./time.ts";

/** One exported occurrence. Text fields are member-authored and escaped, never interpreted. */
export interface IcsOccurrence {
  uid: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
  /** Inclusive local dates, used for all-day events. */
  startDate: string;
  endDate: string;
  title: string;
  location: string;
  description: string;
  updatedMs: number;
  sequence: number;
}

/** RFC 5545 TEXT escaping. */
export function escapeText(value: string) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

const encoder = new TextEncoder();
/** Folds a content line at 75 octets without splitting a UTF-8 character. */
export function foldLine(line: string) {
  const out: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    const limit = out.length ? 74 : 75;
    if (size + bytes > limit) {
      out.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += bytes;
  }
  out.push(current);
  return out.join("\r\n ");
}

const stamp = (ms: number) =>
  new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const day = (date: string) => date.replace(/-/g, "");

/** Upper bound on one rendered calendar; later occurrences are left out and reported. */
export const MAX_ICS_BYTES = 2 * 1024 * 1024;

export function renderIcs(input: {
  calendarName: string;
  occurrences: readonly IcsOccurrence[];
  nowMs: number;
  maxBytes?: number;
}): { ics: string; truncated: boolean } {
  const maxBytes = input.maxBytes ?? MAX_ICS_BYTES;
  const head = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//OwnEverything//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(input.calendarName)}`,
  ];
  const render = (lines: string[]) =>
    lines.map((line) => foldLine(line) + "\r\n").join("");
  let ics = render(head);
  const tail = render(["END:VCALENDAR"]);
  let size = encoder.encode(ics + tail).length;
  let truncated = false;
  for (const o of input.occurrences) {
    const block = render([
      "BEGIN:VEVENT",
      `UID:${o.uid}`,
      `DTSTAMP:${stamp(input.nowMs)}`,
      `LAST-MODIFIED:${stamp(o.updatedMs)}`,
      `SEQUENCE:${o.sequence}`,
      ...(o.allDay
        ? [
            `DTSTART;VALUE=DATE:${day(o.startDate)}`,
            // DTEND is exclusive for all-day events.
            `DTEND;VALUE=DATE:${day(addDays(o.endDate, 1))}`,
          ]
        : [`DTSTART:${stamp(o.startMs)}`, `DTEND:${stamp(o.endMs)}`]),
      `SUMMARY:${escapeText(o.title)}`,
      ...(o.location ? [`LOCATION:${escapeText(o.location)}`] : []),
      ...(o.description ? [`DESCRIPTION:${escapeText(o.description)}`] : []),
      "STATUS:CONFIRMED",
      "TRANSP:OPAQUE",
      "END:VEVENT",
    ]);
    const bytes = encoder.encode(block).length;
    if (size + bytes > maxBytes) {
      truncated = true;
      break;
    }
    ics += block;
    size += bytes;
  }
  return { ics: ics + tail, truncated };
}
