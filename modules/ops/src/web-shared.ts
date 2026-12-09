import { AlertSeverity } from "@owneverything/contracts";

export const severityLabels: Record<string, string> = {
  info: "Info",
  warning: "Warning",
  error: "Error",
  critical: "Critical",
};
export const severities = AlertSeverity.options;
