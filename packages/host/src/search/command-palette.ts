import type {
  RecordReference,
  WebCommandContext,
  WebModule,
} from "@owneverything/core/web";

export type PaletteCommandSection = "create" | "navigation" | "action";

export interface PaletteCommand {
  readonly id: string;
  readonly title: string;
  readonly section: PaletteCommandSection;
  readonly keywords?: string;
  readonly shortcut?: string;
  run(context: WebCommandContext): void | Promise<void>;
}

export interface BuildPaletteCommandsOptions {
  modules: readonly WebModule[];
  permissions: readonly string[];
  openRecordReference?: RecordReference | undefined;
  /**
   * The application whose page is showing, if any. A command keeps its
   * single-key shortcut on its own application's pages and on pages that
   * belong to no application (Home). On another application's page the key is
   * that application's to use, so the command is reached through the palette.
   */
  activeModule?: string | undefined;
}

export function supportsFullPageRecord(
  modules: readonly WebModule[],
  reference: RecordReference,
): boolean {
  const contribution = modules
    .find((module) => module.manifest.name === reference.module)
    ?.records?.find((record) => record.type === reference.type);
  return Boolean(contribution && contribution.fullPage !== false);
}

export function buildPaletteCommands({
  modules,
  permissions,
  openRecordReference,
  activeModule,
}: BuildPaletteCommandsOptions): PaletteCommand[] {
  const commands: PaletteCommand[] = [];

  if (openRecordReference) {
    const contribution = modules
      .find((module) => module.manifest.name === openRecordReference.module)
      ?.records?.find((record) => record.type === openRecordReference.type);
    if (contribution && contribution.fullPage !== false) {
      commands.push({
        id: "host:open-current-record-full-page",
        title: "Open current record in full page",
        section: "action",
        keywords: `${contribution.title} ${openRecordReference.module} ${openRecordReference.type} full page`,
        run(context) {
          context.records.openFullPage?.(openRecordReference);
        },
      });
    }
  }

  for (const module of modules) {
    for (const command of module.commands ?? []) {
      if (command.permission && !permissions.includes(command.permission)) {
        continue;
      }
      commands.push({
        id: `${module.manifest.name}:${command.id}`,
        title: command.title,
        section: command.section ?? "action",
        ...(command.keywords !== undefined
          ? { keywords: command.keywords }
          : {}),
        ...(command.shortcut !== undefined &&
        (!activeModule || activeModule === module.manifest.name)
          ? { shortcut: command.shortcut }
          : {}),
        run: (context) => command.run(context),
      });
    }
  }

  commands.push({
    id: "nav:overview",
    title: "Go to Home",
    section: "navigation",
    keywords: "home overview workspace",
    run(context) {
      context.navigate("/");
    },
  });

  for (const module of modules) {
    commands.push({
      id: `nav:${module.manifest.name}`,
      title: `Go to ${module.title}`,
      section: "navigation",
      keywords: `${module.manifest.name} ${module.description} ${module.viewLabel ?? ""}`,
      run(context) {
        context.navigate(`/${module.manifest.name}`);
      },
    });
  }

  return commands;
}

export function filterPaletteCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...commands];
  const tokens = normalized.split(/\s+/).filter(Boolean);
  return commands.filter((command) => {
    const haystack =
      `${command.title} ${command.keywords ?? ""} ${command.section}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
