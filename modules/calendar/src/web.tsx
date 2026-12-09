import { z } from "zod";
import { CalendarDots } from "@phosphor-icons/react/CalendarDots";
import type { WebModule } from "@owneverything/core/web";
import { CalendarPage } from "./calendar-page.tsx";
import { EventRecordView } from "./event-record.tsx";
import { CalendarHome } from "./home.tsx";
import { manifest } from "./index.ts";
import "./calendar.css";

export const webModule = {
  manifest,
  title: "Calendar",
  description: "The team calendar, personal calendars, events and attendance.",
  component: CalendarPage,
  records: [{ type: "event", title: "Event", component: EventRecordView }],
  recordTimeline: [
    {
      id: "calendar-crm-timeline",
      title: "Meetings",
      target: { module: "crm" },
      permission: "calendar:read",
      async load({ actions, reference }) {
        if (
          reference.type !== "company" &&
          reference.type !== "contact" &&
          reference.type !== "deal"
        ) {
          return [];
        }
        const rows = z
          .array(
            z.object({
              id: z.uuid(),
              title: z.string(),
              startAt: z.string(),
              endAt: z.string(),
              allDay: z.boolean(),
              location: z.string(),
            }),
          )
          .parse(
            await actions.execute("calendar.event.listForRecord", {
              recordModule: "crm",
              recordType: reference.type,
              recordId: reference.id,
              limit: 25,
            }),
          );
        return rows.map((event) => ({
          id: event.id,
          module: "calendar",
          sourceType: "meeting",
          timestamp: event.startAt,
          title: event.title,
          ...(event.location ? { summary: event.location } : {}),
          ...(event.allDay ? { badge: "All day" } : {}),
          recordRef: { module: "calendar", type: "event", id: event.id },
        }));
      },
    },
  ],
  home: { title: "Calendar", component: CalendarHome },
  icon: CalendarDots,
  viewLabel: "Month, week, agenda",
  layout: "workspace",
} satisfies WebModule;
