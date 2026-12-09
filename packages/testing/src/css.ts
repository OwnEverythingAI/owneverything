import { registerHooks } from "node:module";

const isStylesheet = (url: string) => url.split("?")[0]?.endsWith(".css") ?? false;
const empty = { url: 'data:text/javascript,export default "";', shortCircuit: true };

/**
 * Lets a Node test import a web module whose files import stylesheets.
 * A bundler handles a stylesheet import in the browser build; plain Node does
 * not, so this hook resolves every import of a `.css` file to a module whose
 * default export is an empty string. That covers `?url` imports and packages
 * whose entry is a stylesheet.
 *
 * Preload it after the TypeScript loader:
 * `node --import tsx --import @owneverything/testing/css --test`.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (isStylesheet(specifier)) return empty;
    const resolved = nextResolve(specifier, context);
    return isStylesheet(resolved.url) ? empty : resolved;
  },
});
