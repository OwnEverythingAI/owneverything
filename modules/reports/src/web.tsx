import { ChartBar } from "@phosphor-icons/react/ChartBar";
import type { WebModule } from "@owneverything/core/web";
import { ReportsHome } from "./home.tsx";
import { manifest } from "./index.ts";
import { ReportsPage } from "./reports-page.tsx";
import "./reports.css";

export const webModule = {
  manifest,
  title: "Reports",
  description: "Operating reports on tasks, support, sales, operations and the workspace.",
  component: ReportsPage,
  home: { title: "Reports", component: ReportsHome },
  icon: ChartBar,
  viewLabel: "Weekly operating reports",
  layout: "workspace",
} satisfies WebModule;
