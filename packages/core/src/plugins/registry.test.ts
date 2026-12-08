import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_API_VERSION } from '@owneverything/contracts';
import { PluginRegistry } from './registry.ts';

test('rejects a plugin publishing events outside its own namespace', () => {
  const registry = new PluginRegistry();
  assert.throws(
    () => registry.register({ name: 'crm', version: '0.0.0', apiVersion: '^0.5.0', publishes: ['projects.created'] }),
    /prefixed "crm\."/,
  );
});

test('accepts a valid manifest and applies defaults', () => {
  const registry = new PluginRegistry();
  const m = registry.register({ name: 'crm', version: '0.0.0', apiVersion: '^0.5.0' });
  assert.deepEqual(m.subscribes, []);
  assert.equal(registry.list().length, 1);
});

test('accepts compatible exact, caret, comparator, and alternative API ranges', () => {
  for (const apiVersion of [PLUGIN_API_VERSION, '^0.5.0', '>=0.5.0 <0.6.0', '^0.5.0 || ^1.0.0']) {
    const registry = new PluginRegistry();
    const manifest = registry.register({ name: 'crm', version: '1.2.3-beta.1', apiVersion });
    assert.equal(registry.get('crm'), manifest);
  }
});

test('rejects incompatible API ranges without registering the plugin', () => {
  for (const apiVersion of ['^0.4.0', '^0.6.0', '^1.0.0', '<0.5.0', '0.5.999']) {
    const registry = new PluginRegistry();
    assert.throws(
      () => registry.register({ name: 'crm', version: '1.0.0', apiVersion }),
      { message: `plugin "crm" requires API "${apiVersion}", but the platform provides "${PLUGIN_API_VERSION}"` },
    );
    assert.equal(registry.get('crm'), undefined);
    assert.deepEqual(registry.list(), []);
  }
});

test('rejects malformed and empty API ranges', () => {
  for (const apiVersion of ['', '   ', 'latest', 'not-a-range', '>=']) {
    const registry = new PluginRegistry();
    assert.throws(
      () => registry.register({ name: 'crm', version: '1.0.0', apiVersion }),
      /invalid apiVersion/,
    );
    assert.deepEqual(registry.list(), []);
  }
});

test('rejects malformed plugin versions', () => {
  for (const version of ['', 'latest', '1.0', '^1.0.0']) {
    const registry = new PluginRegistry();
    assert.throws(
      () => registry.register({ name: 'crm', version, apiVersion: '^0.5.0' }),
      /invalid version/,
    );
    assert.deepEqual(registry.list(), []);
  }
});

test('a rejected plugin can be registered after correcting its API range', () => {
  const registry = new PluginRegistry();
  assert.throws(() => registry.register({ name: 'crm', version: '1.0.0', apiVersion: '^1.0.0' }));
  const manifest = registry.register({ name: 'crm', version: '1.0.0', apiVersion: '^0.5.0' });
  assert.deepEqual(registry.list(), [manifest]);
});

test('duplicate registration preserves the original plugin', () => {
  const registry = new PluginRegistry();
  const original = registry.register({ name: 'crm', version: '1.0.0', apiVersion: '^0.5.0' });
  assert.throws(
    () => registry.register({ name: 'crm', version: '2.0.0', apiVersion: '^0.5.0' }),
    /already registered/,
  );
  assert.equal(registry.get('crm'), original);
  assert.deepEqual(registry.list(), [original]);
});
