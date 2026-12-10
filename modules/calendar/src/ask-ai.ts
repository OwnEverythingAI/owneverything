import { agentPrompt } from "@owneverything/core/prompts";

/**
 * Scheduling events with a member's own AI client (ADR 0074). The server
 * offers this prompt over MCP and the app copies the same text.
 */
export const scheduleEventsPrompt = agentPrompt({
  name: "calendar.scheduleEvents",
  title: "Schedule events",
  description:
    "Puts the events you describe or paste on a calendar you can write to, with attendees and repeats where you give them.",
  permission: "calendar:write",
  task: "Schedule events on the OwnEverything calendar.",
  how: "Choose the calendar with calendar_calendar_list, then create each event with calendar_event_create. Ask me for a date, time or time zone I left out rather than guessing. Tell me what you scheduled and when.",
});

export const prompts = [scheduleEventsPrompt];

export const eventExamples = [
  "Schedule a 30-minute kickoff with Dana next Tuesday at 10:00.",
  "Add the dates in the project plan I paste next as all-day events.",
] as const;
