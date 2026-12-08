import { PLUGIN_API_VERSION, PluginManifest } from '@owneverything/contracts';
import { satisfies, valid, validRange } from 'semver';

/**
 * Validates and holds installed plugin manifests (ADR 0003). Modules that ship
 * in the box register here exactly like customer plugins.
 */
export class PluginRegistry {
  readonly #plugins = new Map<string, PluginManifest>();

  register(input: unknown): PluginManifest {
    const manifest = PluginManifest.parse(input);
    if (this.#plugins.has(manifest.name)) {
      throw new Error(`plugin "${manifest.name}" is already registered`);
    }
    if (!valid(manifest.version)) {
      throw new Error(`plugin "${manifest.name}" has invalid version "${manifest.version}"; expected a semantic version`);
    }
    if (!manifest.apiVersion.trim() || !validRange(manifest.apiVersion)) {
      throw new Error(`plugin "${manifest.name}" has invalid apiVersion "${manifest.apiVersion}"; expected a non-empty semantic version range`);
    }
    if (!satisfies(PLUGIN_API_VERSION, manifest.apiVersion)) {
      throw new Error(`plugin "${manifest.name}" requires API "${manifest.apiVersion}", but the platform provides "${PLUGIN_API_VERSION}"`);
    }
    for (const type of manifest.publishes) {
      if (!type.startsWith(`${manifest.name}.`)) {
        throw new Error(`plugin "${manifest.name}" may only publish events prefixed "${manifest.name}."; got "${type}"`);
      }
    }
    this.#plugins.set(manifest.name, manifest);
    return manifest;
  }

  get(name: string): PluginManifest | undefined {
    return this.#plugins.get(name);
  }

  list(): PluginManifest[] {
    return [...this.#plugins.values()];
  }
}
