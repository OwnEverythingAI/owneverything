import type { Editor } from "@tiptap/react";
import {
  defaultSlashCommands,
  filterSlashCommands,
  slashCommandFromEditor,
} from "@owneverything/ui/editor";

export const pageCommands = filterSlashCommands(defaultSlashCommands, {
  enableTables: true,
  enableCallouts: true,
  enableToggles: true,
  enableToc: true,
  allowImages: true,
  enableEmbeds: true,
});

export function slashCommand(editor: Editor) {
  return slashCommandFromEditor(editor, pageCommands);
}
