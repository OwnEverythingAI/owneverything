import type { ReactNode } from "react";

/**
 * What Owen is doing.
 *
 * - `idle` blinks now and then: he is keeping watch and nothing is pending.
 * - `spin` is the default wait, for work with no known length.
 * - `scan` looks from side to side: a search or a lookup.
 * - `pulse` is an agent run in progress.
 * - `progress` fills the left eye, then the right, from the `progress` prop.
 * - `wink` plays once: the work is done.
 * - `asleep` is an empty list or a paused agent.
 * - `startled` plays once: the work failed.
 */
export type OwenState =
  | "idle"
  | "spin"
  | "scan"
  | "pulse"
  | "progress"
  | "wink"
  | "asleep"
  | "startled";

export interface OwenProps {
  state?: OwenState;
  /** Width and height in pixels. */
  size?: number;
  /** Completed share from 0 to 1. Only `state="progress"` reads it. */
  progress?: number;
  /** Accessible name. Leave it out when the text beside Owen already says it. */
  label?: string;
  className?: string;
}

const HEAD =
  "M4 12C4 6.5 7 3 11.5 5.2C18 8.5 25 12 32 12C39 12 46 8.5 52.5 5.2C57 3 60 6.5 60 12V44C60 54 54 60 44 60H20C10 60 4 54 4 44Z";
const RADIUS = 9.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const ARC = 19;
const LEFT = { cx: 19, cy: 31 };
const RIGHT = { cx: 45, cy: 31 };
const RING = { r: RADIUS, fill: "none", strokeWidth: 4.2 } as const;

function clamp(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function eyes(state: OwenState, progress: number): ReactNode {
  switch (state) {
    case "spin":
      return (
        <>
          <circle className="oe-owen-ring oe-owen-track" {...LEFT} {...RING} />
          <circle className="oe-owen-ring oe-owen-track" {...RIGHT} {...RING} />
          <circle
            className="oe-owen-ring oe-owen-arc"
            {...LEFT}
            {...RING}
            strokeLinecap="round"
            strokeDasharray={`${ARC} ${CIRCUMFERENCE - ARC}`}
          />
          <circle
            className="oe-owen-ring oe-owen-arc oe-owen-arc-r"
            {...RIGHT}
            {...RING}
            strokeLinecap="round"
            strokeDasharray={`${ARC} ${CIRCUMFERENCE - ARC}`}
          />
        </>
      );
    case "scan":
      return (
        <>
          <circle className="oe-owen-ring" {...LEFT} {...RING} />
          <circle className="oe-owen-ring" {...RIGHT} {...RING} />
          <circle className="oe-owen-dot oe-owen-pupil" {...LEFT} r={3} />
          <circle className="oe-owen-dot oe-owen-pupil" {...RIGHT} r={3} />
        </>
      );
    case "progress": {
      const share = clamp(progress);
      const left = clamp(share * 2);
      const right = clamp(share * 2 - 1);
      return (
        <>
          <circle className="oe-owen-ring oe-owen-track" {...LEFT} {...RING} />
          <circle className="oe-owen-ring oe-owen-track" {...RIGHT} {...RING} />
          <circle
            className="oe-owen-ring oe-owen-fill"
            {...LEFT}
            {...RING}
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={CIRCUMFERENCE * (1 - left)}
            transform={`rotate(-90 ${LEFT.cx} ${LEFT.cy})`}
          />
          <circle
            className="oe-owen-ring oe-owen-fill"
            {...RIGHT}
            {...RING}
            strokeDasharray={CIRCUMFERENCE}
            strokeDashoffset={CIRCUMFERENCE * (1 - right)}
            transform={`rotate(-90 ${RIGHT.cx} ${RIGHT.cy})`}
          />
        </>
      );
    }
    case "asleep":
      return (
        <path
          className="oe-owen-ring"
          d="M10.5 29.5Q19 38 27.5 29.5M36.5 29.5Q45 38 53.5 29.5"
          fill="none"
          strokeWidth={4.2}
          strokeLinecap="round"
        />
      );
    case "startled":
      return (
        <>
          <circle className="oe-owen-ring" {...LEFT} {...RING} />
          <circle className="oe-owen-ring" {...RIGHT} {...RING} />
          <circle className="oe-owen-dot" {...LEFT} r={2.2} />
          <circle className="oe-owen-dot" {...RIGHT} r={2.2} />
        </>
      );
    case "idle":
    case "pulse":
    case "wink":
      return (
        <>
          <circle className="oe-owen-ring oe-owen-eye" {...LEFT} {...RING} />
          <circle
            className="oe-owen-ring oe-owen-eye oe-owen-eye-r"
            {...RIGHT}
            {...RING}
          />
        </>
      );
  }
}

/**
 * Owen, the OwnEverything owl. His head takes the text colour, his eyes show
 * the surface behind him, and his beak carries the brand colour. Use him where
 * the app waits, has nothing to show, finishes or fails.
 */
export function Owen({
  state = "idle",
  size = 18,
  progress = 0,
  label,
  className,
}: OwenProps) {
  const classes = ["oe-owen", `oe-owen-${state}`, className]
    .filter(Boolean)
    .join(" ");
  return (
    <svg
      className={classes}
      viewBox="0 0 64 64"
      // Inline, so a surrounding `svg` size rule cannot squash him.
      style={{ width: size, height: size }}
      {...(label
        ? { role: "img", "aria-label": label }
        : { "aria-hidden": true })}
    >
      <g className="oe-owen-face">
        <path d={HEAD} fill="currentColor" />
        {eyes(state, progress)}
        <path
          className="oe-owen-beak"
          d="M32 36L35 40.5L32 47.5L29 40.5Z"
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}
