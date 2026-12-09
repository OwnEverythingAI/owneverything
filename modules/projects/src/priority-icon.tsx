import { Warning } from "@phosphor-icons/react/Warning";
import { priorityNames } from "./workflow-web.ts";

/**
 * The marks a task row carries. They have their own file so the Home work
 * queue can show them without loading the task tracker.
 */

/** A compact priority glyph: three bars for levels, a mark for urgent. */
export function PriorityIcon({
  priority,
}: {
  priority: keyof typeof priorityNames;
}) {
  const level = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 }[priority];
  return (
    <span
      className={`priority-icon priority-${priority}`}
      role="img"
      aria-label={priorityNames[priority]}
      title={priorityNames[priority]}
    >
      {priority === "urgent" ? (
        "!"
      ) : (
        [1, 2, 3].map((bar) => (
          <i key={bar} className={bar <= level ? "on" : ""} />
        ))
      )}
    </span>
  );
}

/** Goes before a due date that has passed: an icon, and the word for screen readers. */
export function OverdueMark() {
  return (
    <>
      <Warning
        className="projects-overdue"
        size={12}
        weight="fill"
        aria-hidden="true"
      />
      <span className="sr-only">Overdue: </span>
    </>
  );
}
