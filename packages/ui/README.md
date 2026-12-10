# @owneverything/ui

Shared browser UI primitives styled with OwnEverything design tokens.

Part of [OwnEverything](https://github.com/OwnEverythingAI/owneverything). All `@owneverything/*` packages share one platform version; install the same exact version of each. The package ships TypeScript source for the supported tsx and Vite toolchain, as the [customer repository template](https://github.com/OwnEverythingAI/owneverything/tree/main/templates/customer) shows.

## Exports

- `@owneverything/ui`: `AskAi`, `AskAiProvider`, `Avatar`, `Popover`, `Combobox`, `FilterChipBar`, `DataTable`, `SortableList`, `ToastProvider`, `useToast`, `AutosaveIndicator`, `useOptimisticMutation`, `createIdempotencyKey`, and pure helpers.
- `@owneverything/ui/editor`: `MarkdownEditor`, `defaultSlashCommands`, `matchSlashCommand`, `needsMarkdownSourceEditor`.
- `@owneverything/ui/styles.css`: `.oe-*` component styles consuming host CSS design tokens (`--bg`, `--card`, `--border`, `--text`, `--muted`, `--accent`, etc.) in light and dark mode. It imports `editor/editor.css` for the editor. See the [design system reference](https://github.com/OwnEverythingAI/owneverything/blob/main/docs/design-system.md) for the tokens and shared classes.

## Boundary rule

`@owneverything/ui` is a pure browser leaf package and must never import `@owneverything/core`, `@owneverything/host`, `@owneverything/mcp`, `@owneverything/testing`, `modules/*`, `apps/*`, or `templates/*`.

Licensed under the Apache License, Version 2.0. See `LICENSE` and `NOTICE`.
