import { createElement } from "react";

export interface SwitchProps {
  /** Whether the switch is currently on. */
  checked: boolean;
  /** Called with the next boolean value when toggled. */
  onCheckedChange: (checked: boolean) => void;
  /** Accessible name describing what this switch controls. */
  label: string;
  /** Optional ID of an element that further describes the target. */
  describedBy?: string | undefined;
  /** Prevents interaction and dims the switch when the control cannot be used. */
  disabled?: boolean | undefined;
  /** Keeps focus while an async toggle is in flight and blocks repeat clicks. */
  busy?: boolean | undefined;
  /** Optional tooltip shown on hover. */
  title?: string | undefined;
  /** Optional extra CSS class name. */
  className?: string | undefined;
}

/**
 * Compact inline on/off switch for workspace apps, integrations, and automations.
 * Uses `role="switch"` and keeps focus via `aria-disabled` while `busy`.
 */
export function Switch({
  checked,
  onCheckedChange,
  label,
  describedBy,
  disabled = false,
  busy = false,
  title,
  className,
}: SwitchProps) {
  return createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": checked,
      "aria-label": label,
      "aria-describedby": describedBy,
      "aria-disabled": busy ? true : undefined,
      "aria-busy": busy ? true : undefined,
      disabled,
      title: title ?? label,
      className: `oe-switch${checked ? " is-checked" : ""}${busy ? " is-busy" : ""}${className ? ` ${className}` : ""}`,
      onClick: () => {
        if (disabled || busy) return;
        onCheckedChange(!checked);
      },
    },
    createElement("span", {
      className: "oe-switch-thumb",
      "aria-hidden": "true",
    }),
  );
}
