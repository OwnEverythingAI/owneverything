import { registerHooks } from "node:module";

/**
 * Lets a Node test import a web module whose files import stylesheets.
 * A bundler handles `import "./notes.css"` in the browser build; plain Node
 * does not, so this hook loads every `.css` file as a module whose default
 * export is an empty string (which also covers `?url` imports).
 *
 * Preload it after the TypeScript loader:
 * `node --import tsx --import @owneverything/testing/css --test`.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.split("?")[0]?.endsWith(".css"))
      return {
        format: "module",
        source: 'export default "";',
        shortCircuit: true,
      };
    return nextLoad(url, context);
  },
});
