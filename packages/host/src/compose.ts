import { PluginRegistry } from "@owneverything/core/plugins";
import type { WebModule } from "@owneverything/core/web";
import { RecordReference } from "@owneverything/contracts";

/** Validate the explicit build-time list before creating navigation or pages. */
export function composeModules(
  modules: readonly WebModule[],
): readonly WebModule[] {
  const registry = new PluginRegistry();
  let composerOwner: string | undefined;
  return modules.map((module) => {
    if (module.composer) {
      if (composerOwner)
        throw new Error(
          `Workspace composer already provided by ${composerOwner}`,
        );
      if (
        !module.composer.title.trim() ||
        !module.composer.placeholder.trim() ||
        !module.composer.permission.trim() ||
        typeof module.composer.submit !== "function"
      )
        throw new Error(
          `Invalid composer contribution ${module.manifest.name}`,
        );
      if (!module.manifest.permissions.includes(module.composer.permission))
        throw new Error(
          `Undeclared composer permission ${module.composer.permission}`,
        );
      composerOwner = module.manifest.name;
    }
    if (
      module.home &&
      (!module.home.title.trim() ||
        !module.home.component ||
        !["function", "object"].includes(typeof module.home.component) ||
        (module.home.order !== undefined && !Number.isFinite(module.home.order)))
    )
      throw new Error(`Invalid Home contribution ${module.manifest.name}`);
    if (
      module.badge &&
      (!module.badge.label.trim() ||
        typeof module.badge.count !== "function" ||
        !module.manifest.permissions.includes(module.badge.permission))
    )
      throw new Error(`Invalid badge contribution ${module.manifest.name}`);
    const types = new Set<string>();
    for (const record of module.records ?? []) {
      if (!RecordReference.shape.type.safeParse(record.type).success)
        throw new Error(`Invalid record type in ${module.manifest.name}`);
      if (types.has(record.type))
        throw new Error(
          `Record type ${module.manifest.name}.${record.type} already registered`,
        );
      if (
        !record.title.trim() ||
        !record.component ||
        !["function", "object"].includes(typeof record.component) ||
        (record.resolve !== undefined && typeof record.resolve !== "function")
      )
        throw new Error(
          `Invalid record contribution ${module.manifest.name}.${record.type}`,
        );
      types.add(record.type);
    }
    const sectionTargets = new Set<string>();
    for (const section of module.recordSections ?? []) {
      const target = `${section.target?.module}.${section.target?.type}`;
      if (
        !RecordReference.shape.module.safeParse(section.target?.module).success ||
        !RecordReference.shape.type.safeParse(section.target?.type).success ||
        !section.title.trim() ||
        !section.component ||
        !["function", "object"].includes(typeof section.component)
      )
        throw new Error(`Invalid record section in ${module.manifest.name}`);
      if (sectionTargets.has(target))
        throw new Error(
          `Record section for ${target} already provided by ${module.manifest.name}`,
        );
      sectionTargets.add(target);
    }
    const timelineIds = new Set<string>();
    for (const timeline of module.recordTimeline ?? []) {
      if (
        typeof timeline.id !== "string" ||
        !/^[a-z][a-z0-9-]{0,79}$/.test(timeline.id) ||
        !RecordReference.shape.module.safeParse(timeline.target?.module).success ||
        (timeline.target?.type !== undefined &&
          !RecordReference.shape.type.safeParse(timeline.target.type).success) ||
        typeof timeline.title !== "string" ||
        !timeline.title.trim() ||
        typeof timeline.load !== "function"
      )
        throw new Error(`Invalid record timeline contribution ${module.manifest.name}`);
      if (timelineIds.has(timeline.id))
        throw new Error(
          `Duplicate record timeline contribution ${module.manifest.name}.${timeline.id}`,
        );
      if (
        timeline.permission !== undefined &&
        !module.manifest.permissions.includes(timeline.permission)
      )
        throw new Error(`Undeclared record timeline permission ${timeline.permission}`);
      timelineIds.add(timeline.id);
    }
    const searchKeys = new Set<string>();
    for (const provider of module.search ?? []) {
      if (
        !RecordReference.shape.type.safeParse(provider.key).success ||
        !provider.title.trim() ||
        typeof provider.search !== "function"
      )
        throw new Error(`Invalid search contribution ${module.manifest.name}`);
      if (searchKeys.has(provider.key))
        throw new Error(
          `Duplicate search provider ${module.manifest.name}.${provider.key}`,
        );
      if (!module.manifest.permissions.includes(provider.permission))
        throw new Error(`Undeclared search permission ${provider.permission}`);
      searchKeys.add(provider.key);
    }
    const commandIds = new Set<string>();
    for (const command of module.commands ?? []) {
      if (
        typeof command.id !== "string" ||
        !/^[a-z][a-z0-9-]{0,79}$/.test(command.id) ||
        typeof command.title !== "string" ||
        !command.title.trim() ||
        typeof command.run !== "function"
      )
        throw new Error(`Invalid command contribution ${module.manifest.name}`);
      if (commandIds.has(command.id))
        throw new Error(
          `Duplicate command ${module.manifest.name}.${command.id}`,
        );
      if (
        command.permission !== undefined &&
        !module.manifest.permissions.includes(command.permission)
      )
        throw new Error(`Undeclared command permission ${command.permission}`);
      commandIds.add(command.id);
    }
    const embedKeys = new Set<string>();
    for (const embed of module.embedViews ?? []) {
      if (
        typeof embed.viewKey !== "string" ||
        !/^[a-z][a-z0-9-]{0,79}$/.test(embed.viewKey) ||
        typeof embed.title !== "string" ||
        !embed.title.trim() ||
        typeof embed.permission !== "string" ||
        !embed.permission.trim() ||
        !embed.component ||
        !["function", "object"].includes(typeof embed.component) ||
        (embed.pickerComponent !== undefined &&
          (!embed.pickerComponent ||
            !["function", "object"].includes(typeof embed.pickerComponent))) ||
        (embed.validateConfig !== undefined &&
          typeof embed.validateConfig !== "function")
      )
        throw new Error(`Invalid embed view in ${module.manifest.name}`);
      if (embedKeys.has(embed.viewKey))
        throw new Error(
          `Duplicate embed view ${module.manifest.name}.${embed.viewKey}`,
        );
      if (!module.manifest.permissions.includes(embed.permission))
        throw new Error(
          `Undeclared embed view permission ${embed.permission}`,
        );
      embedKeys.add(embed.viewKey);
    }
    return { ...module, manifest: registry.register(module.manifest) };
  });
}
