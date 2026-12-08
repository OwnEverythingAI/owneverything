import { AlertSeverity } from "@owneverything/contracts";

export const severityLabels: Record<string, string> = {
  info: "Info",
  warning: "Warning",
  error: "Error",
  critical: "Critical",
};
export const severities = AlertSeverity.options;
export const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
export const formatTime = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
