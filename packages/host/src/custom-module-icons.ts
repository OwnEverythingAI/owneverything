import type { ComponentType } from "react";
import type { CustomModuleIcon } from "@owneverything/contracts";
import { BookOpen } from "@phosphor-icons/react/BookOpen";
import { Briefcase } from "@phosphor-icons/react/Briefcase";
import { Bug } from "@phosphor-icons/react/Bug";
import { ChartBar } from "@phosphor-icons/react/ChartBar";
import { Flag } from "@phosphor-icons/react/Flag";
import { Kanban } from "@phosphor-icons/react/Kanban";
import { Lightbulb } from "@phosphor-icons/react/Lightbulb";
import { Package } from "@phosphor-icons/react/Package";
import { RocketLaunch } from "@phosphor-icons/react/RocketLaunch";
import { Sparkle } from "@phosphor-icons/react/Sparkle";
import { Star } from "@phosphor-icons/react/Star";
import { Tray } from "@phosphor-icons/react/Tray";
import { Users } from "@phosphor-icons/react/Users";
import { Wrench } from "@phosphor-icons/react/Wrench";

export const CUSTOM_MODULE_ICON_COMPONENTS: Readonly<
  Record<CustomModuleIcon, ComponentType<{ size?: number }>>
> = {
  lightbulb: Lightbulb,
  kanban: Kanban,
  users: Users,
  rocket: RocketLaunch,
  sparkle: Sparkle,
  bug: Bug,
  briefcase: Briefcase,
  inbox: Tray,
  star: Star,
  wrench: Wrench,
  chart: ChartBar,
  book: BookOpen,
  flag: Flag,
  package: Package,
};

export const CUSTOM_MODULE_ICON_LABELS: Readonly<
  Record<CustomModuleIcon, string>
> = {
  lightbulb: "Lightbulb",
  kanban: "Board",
  users: "People",
  rocket: "Launch",
  sparkle: "AI / Sparkle",
  bug: "Bug",
  briefcase: "Business",
  inbox: "Inbox",
  star: "Star",
  wrench: "Tools",
  chart: "Analytics",
  book: "Knowledge",
  flag: "Milestones",
  package: "Module",
};

export function iconForCustomModule(
  icon: CustomModuleIcon,
): ComponentType<{ size?: number }> {
  return CUSTOM_MODULE_ICON_COMPONENTS[icon] ?? Lightbulb;
}
