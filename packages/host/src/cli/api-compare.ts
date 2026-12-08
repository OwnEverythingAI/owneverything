import { canonical, type ApiSurface } from "./api-surface.ts";

/**
 * Best-effort classification of plugin API changes between two snapshots.
 *
 * The rule:
 * - **Additive**: something new appears (plugin, action, permission, event,
 *   attribute, manifest entry), an input accepts more than before (new
 *   optional field, field no longer required, wider type, new enum value,
 *   looser limit), or an output promises more than before (new field, field
 *   now always present, narrower type or enum). Annotations such as
 *   `description` and `title` are additive too.
 * - **Breaking**: anything is removed or renamed (a rename is a removal plus
 *   an addition), an action's permission or mutation flag changes, an action
 *   stops being agent-invocable (becoming invocable is additive), an input
 *   accepts less (new required field, removed field, narrower type, removed
 *   enum value, tighter limit, changed pattern or format), an output promises
 *   less (removed field, field now optional, wider type, new enum value), or a
 *   default changes.
 *
 * Event payloads are outputs (subscribers read them). Attribute schemas are
 * inputs (callers write them).
 *
 * Limits: this compares JSON Schema trees structurally. `anyOf`/`oneOf`
 * variants that are not identical are paired by position, `$ref` targets are
 * compared by name, and any keyword it does not understand is reported as
 * breaking. It can produce false positives (conservative) and cannot see
 * behaviour changes behind an unchanged schema. It exists to catch
 * accidents, not to replace review.
 */
export type Severity = "breaking" | "additive";
export interface ApiChange {
  severity: Severity;
  where: string;
  message: string;
}
type Direction = "input" | "output";
type Schema = Record<string, unknown>;

const json = (value: unknown) => JSON.stringify(canonical(value));
const same = (a: unknown, b: unknown) => json(a) === json(b);
const isSchema = (value: unknown): value is Schema =>
  !!value && typeof value === "object" && !Array.isArray(value);

const ANNOTATIONS = new Set([
  "description",
  "title",
  "examples",
  "$comment",
  "$schema",
  "deprecated",
  "readOnly",
  "writeOnly",
]);
/** Raising these accepts fewer values. */
const LOWER_BOUNDS = new Set([
  "minimum",
  "exclusiveMinimum",
  "minLength",
  "minItems",
  "minProperties",
]);
/** Lowering these accepts fewer values. */
const UPPER_BOUNDS = new Set([
  "maximum",
  "exclusiveMaximum",
  "maxLength",
  "maxItems",
  "maxProperties",
]);
const HANDLED = new Set([
  "type",
  "properties",
  "required",
  "items",
  "additionalProperties",
  "propertyNames",
  "enum",
  "const",
  "anyOf",
  "oneOf",
  "pattern",
  "format",
  "$defs",
  "$ref",
  "default",
]);

export function compareSurfaces(
  before: ApiSurface,
  after: ApiSurface,
): ApiChange[] {
  const changes: ApiChange[] = [];
  const add = (severity: Severity, where: string, message: string) =>
    changes.push({ severity, where, message });

  eachKey(before.plugins, after.plugins, "plugin", add, (name, a, b) => {
    for (const field of [
      "entities",
      "permissions",
      "publishes",
      "subscribes",
      "actions",
      "provides",
    ] as const) {
      const before = a[field] ?? [],
        after = b[field] ?? [];
      for (const item of before.filter((x) => !after.includes(x)))
        add("breaking", `plugin ${name}`, `${field} entry "${item}" removed`);
      for (const item of after.filter((x) => !before.includes(x)))
        add("additive", `plugin ${name}`, `${field} entry "${item}" added`);
    }
  });
  eachKey(before.actions, after.actions, "action", add, (name, a, b) => {
    const where = `action ${name}`;
    if (a.permission !== b.permission)
      add(
        "breaking",
        where,
        `permission changed from "${a.permission}" to "${b.permission}"`,
      );
    if (a.mutation !== b.mutation)
      add(
        "breaking",
        where,
        `mutation changed from ${a.mutation} to ${b.mutation}`,
      );
    const invocable = (x: { agentInvocable?: boolean }) =>
      x.agentInvocable ?? false;
    if (invocable(a) !== invocable(b))
      add(
        invocable(b) ? "additive" : "breaking",
        where,
        invocable(b)
          ? "agents may now invoke this mutation"
          : "agents may no longer invoke this mutation",
      );
    compareSchema(a.input, b.input, `${where} input`, "input", add);
    compareSchema(a.output, b.output, `${where} output`, "output", add);
  });
  eachKey(
    before.attributes,
    after.attributes,
    "attribute",
    add,
    (name, a, b) =>
      compareSchema(a.schema, b.schema, `attribute ${name}`, "input", add),
  );
  eachKey(before.events, after.events, "event", add, (name, a, b) =>
    compareSchema(a.payload, b.payload, `event ${name} payload`, "output", add),
  );
  eachKey(
    before.configurations,
    after.configurations,
    "configuration",
    add,
    (name, a, b) => {
      if (a.schemaVersion !== b.schemaVersion)
        add(
          b.schemaVersion > a.schemaVersion ? "additive" : "breaking",
          `configuration ${name}`,
          "schema version changed; configuration migration required",
        );
      compareSchema(a.schema, b.schema, `configuration ${name}`, "input", add);
    },
  );
  return changes;
}

type Add = (severity: Severity, where: string, message: string) => void;

function eachKey<T>(
  a: Record<string, T> = {},
  b: Record<string, T> = {},
  label: string,
  add: Add,
  both: (key: string, a: T, b: T) => void,
) {
  for (const key of Object.keys(a))
    if (!(key in b)) add("breaking", `${label} ${key}`, "removed");
  for (const key of Object.keys(b))
    if (!(key in a)) add("additive", `${label} ${key}`, "added");
  for (const key of Object.keys(a)) if (key in b) both(key, a[key]!, b[key]!);
}

function compareSchema(
  a: unknown,
  b: unknown,
  where: string,
  direction: Direction,
  add: Add,
): void {
  if (same(a, b)) return;
  if (!isSchema(a) || !isSchema(b)) {
    add("breaking", where, "schema replaced");
    return;
  }
  // "Looser" means more values are valid: safe for inputs, unsafe for outputs.
  const looser = (message: string) =>
    add(direction === "input" ? "additive" : "breaking", where, message);
  const tighter = (message: string) =>
    add(direction === "input" ? "breaking" : "additive", where, message);

  // type
  if (!same(a.type, b.type)) {
    const ta = types(a.type);
    const tb = types(b.type);
    if (!ta) tighter(`type restricted to ${[...tb!].join(" | ")}`);
    else if (!tb) looser(`type restriction removed`);
    else if ([...ta].every((t) => tb.has(t)))
      looser(`type widened to ${[...tb].join(" | ")}`);
    else if ([...tb].every((t) => ta.has(t)))
      tighter(`type narrowed to ${[...tb].join(" | ")}`);
    else
      add(
        "breaking",
        where,
        `type changed from ${[...ta].join(" | ")} to ${[...tb].join(" | ")}`,
      );
  }

  // properties and required
  const pa = isSchema(a.properties) ? a.properties : {};
  const pb = isSchema(b.properties) ? b.properties : {};
  const ra = new Set(Array.isArray(a.required) ? (a.required as string[]) : []);
  const rb = new Set(Array.isArray(b.required) ? (b.required as string[]) : []);
  for (const key of Object.keys(pa))
    if (!(key in pb)) add("breaking", `${where}.${key}`, "field removed");
  for (const key of Object.keys(pb))
    if (!(key in pa)) {
      if (rb.has(key) && direction === "input")
        add("breaking", `${where}.${key}`, "required field added");
      else add("additive", `${where}.${key}`, "field added");
    }
  for (const key of Object.keys(pa)) {
    if (!(key in pb)) continue;
    const child = `${where}.${key}`;
    if (ra.has(key) && !rb.has(key))
      add(direction === "input" ? "additive" : "breaking", child, "field is now optional");
    if (!ra.has(key) && rb.has(key))
      add(direction === "input" ? "breaking" : "additive", child, "field is now required");
    compareSchema(pa[key], pb[key], child, direction, add);
  }

  // nested schemas
  if (!same(a.items, b.items)) {
    if (a.items === undefined) tighter("array item schema added");
    else if (b.items === undefined) looser("array item schema removed");
    else compareSchema(a.items, b.items, `${where}[]`, direction, add);
  }
  if (!same(a.propertyNames, b.propertyNames))
    compareSchema(
      a.propertyNames ?? {},
      b.propertyNames ?? {},
      `${where} keys`,
      direction,
      add,
    );
  if (!same(a.additionalProperties, b.additionalProperties)) {
    const xa = a.additionalProperties;
    const xb = b.additionalProperties;
    if (isSchema(xa) && isSchema(xb))
      compareSchema(xa, xb, `${where}{*}`, direction, add);
    else if (xb === false || xa === undefined || xa === true)
      tighter("additional properties restricted");
    else looser("additional properties allowed");
  }
  for (const keyword of ["anyOf", "oneOf"] as const)
    compareVariants(a[keyword], b[keyword], `${where} ${keyword}`, direction, add);
  if (!same(a.$defs, b.$defs)) {
    const da = isSchema(a.$defs) ? a.$defs : {};
    const db = isSchema(b.$defs) ? b.$defs : {};
    for (const key of Object.keys(da))
      if (key in db)
        compareSchema(da[key], db[key], `${where} $defs.${key}`, direction, add);
    // Added or removed definitions only matter through a changed $ref.
  }
  if (!same(a.$ref, b.$ref))
    add("breaking", where, `reference changed from ${a.$ref} to ${b.$ref}`);

  // values
  if (!same(a.enum, b.enum)) {
    if (!Array.isArray(a.enum)) tighter("enum restriction added");
    else if (!Array.isArray(b.enum)) looser("enum restriction removed");
    else {
      const va = new Set(a.enum.map(json));
      const vb = new Set(b.enum.map(json));
      for (const v of va) if (!vb.has(v)) tighter(`enum value ${v} removed`);
      for (const v of vb) if (!va.has(v)) looser(`enum value ${v} added`);
    }
  }
  if (!same(a.const, b.const)) {
    if (!("const" in a)) tighter(`const ${json(b.const)} added`);
    else if (!("const" in b)) looser(`const ${json(a.const)} removed`);
    else
      add("breaking", where, `const changed from ${json(a.const)} to ${json(b.const)}`);
  }
  for (const keyword of ["pattern", "format"] as const) {
    if (same(a[keyword], b[keyword])) continue;
    if (!(keyword in a)) tighter(`${keyword} ${json(b[keyword])} added`);
    else if (!(keyword in b)) looser(`${keyword} ${json(a[keyword])} removed`);
    else
      add(
        "breaking",
        where,
        `${keyword} changed from ${json(a[keyword])} to ${json(b[keyword])}`,
      );
  }
  if (!same(a.default, b.default))
    add(
      "breaking",
      where,
      `default changed from ${json(a.default)} to ${json(b.default)}`,
    );

  // everything else
  for (const keyword of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (HANDLED.has(keyword) || same(a[keyword], b[keyword])) continue;
    const from = json(a[keyword]);
    const to = json(b[keyword]);
    if (ANNOTATIONS.has(keyword))
      add("additive", where, `${keyword} changed`);
    else if (LOWER_BOUNDS.has(keyword) || UPPER_BOUNDS.has(keyword)) {
      const va = a[keyword] as number | undefined;
      const vb = b[keyword] as number | undefined;
      const tightened =
        va === undefined ||
        (vb !== undefined &&
          (LOWER_BOUNDS.has(keyword) ? vb > va : vb < va));
      (tightened ? tighter : looser)(`${keyword} changed from ${from} to ${to}`);
    } else add("breaking", where, `${keyword} changed from ${from} to ${to}`);
  }
}

function types(value: unknown): Set<string> | null {
  if (value === undefined) return null;
  return new Set(Array.isArray(value) ? (value as string[]) : [value as string]);
}

/** Identical variants match; the rest are paired by position (best effort). */
function compareVariants(
  a: unknown,
  b: unknown,
  where: string,
  direction: Direction,
  add: Add,
) {
  if (same(a, b)) return;
  const va = Array.isArray(a) ? [...a] : [];
  const vb = Array.isArray(b) ? [...b] : [];
  const ua = va.filter((x) => !vb.some((y) => same(x, y)));
  const ub = vb.filter((y) => !va.some((x) => same(x, y)));
  const paired = Math.min(ua.length, ub.length);
  for (let i = 0; i < paired; i++)
    compareSchema(ua[i], ub[i], `${where}[${i}]`, direction, add);
  const looser = direction === "input" ? "additive" : "breaking";
  const tighter = direction === "input" ? "breaking" : "additive";
  for (const _ of ua.slice(paired)) add(tighter, where, "variant removed");
  for (const _ of ub.slice(paired)) add(looser, where, "variant added");
}

/** Pre-1.0 the breaking boundary is the minor version; from 1.0 it is the major. */
export function isBreakingBump(from: string, to: string): boolean {
  const [fromMajor = 0, fromMinor = 0] = from.split(".").map(Number);
  const [toMajor = 0, toMinor = 0] = to.split(".").map(Number);
  if (toMajor !== fromMajor) return toMajor > fromMajor;
  return toMajor === 0 && toMinor > fromMinor;
}

export interface ReportOptions {
  /** Path of the committed snapshot, as the reader should see it. */
  snapshotPath: string;
  /** Command that rewrites the snapshot. */
  command: string;
}

/** Header and change list shared by the platform test and the customer `check` command. */
export function summarizeChanges(
  committed: ApiSurface,
  current: ApiSurface,
  { snapshotPath }: Pick<ReportOptions, "snapshotPath">,
) {
  const changes = compareSurfaces(committed, current);
  const breaking = changes.filter((c) => c.severity === "breaking");
  const additive = changes.filter((c) => c.severity === "additive");
  const from = committed.pluginApiVersion;
  const to = current.pluginApiVersion;
  const lines = [
    `The plugin API surface no longer matches ${snapshotPath}.`,
    from === to
      ? `PLUGIN_API_VERSION is unchanged at ${to}.`
      : `PLUGIN_API_VERSION changed from ${from} to ${to}.`,
    "",
  ];
  const list = (title: string, items: ApiChange[]) => {
    if (!items.length) return;
    lines.push(`${title} (${items.length}):`);
    for (const c of items) lines.push(`  - ${c.where}: ${c.message}`);
    lines.push("");
  };
  list("Breaking changes", breaking);
  list("Additive changes", additive);
  if (!changes.length) lines.push("Only non-contract formatting differs.", "");
  return { lines, breaking, additive, from, to };
}

const BEST_EFFORT =
  "The classification is best effort (packages/host/src/cli/api-compare.ts). If a change is misclassified, say so in the pull request.";

/** Platform check: null when the snapshot is current; otherwise an actionable failure message. */
export function driftReport(
  committed: ApiSurface,
  current: ApiSurface,
  { snapshotPath, command }: ReportOptions = {
    snapshotPath: "docs/api/plugin-api.json",
    command: "pnpm api:snapshot",
  },
): string | null {
  if (same(committed, current)) return null;
  const { lines, breaking, additive, from, to } = summarizeChanges(
    committed,
    current,
    { snapshotPath },
  );
  if (breaking.length && !isBreakingBump(from, to)) {
    lines.push(
      `These changes break plugins that declare "^${from}". Undo them, or:`,
      `  1. Bump PLUGIN_API_VERSION in packages/contracts/src/plugin.ts across the breaking boundary (the minor version before 1.0, for example ${nextBreaking(from)}).`,
      `  2. Write a new ADR with an "Upgrade contract" section that tells plugin authors how to migrate (see ADR 0014).`,
      `  3. Run \`${command}\` and commit ${snapshotPath}.`,
    );
  } else {
    lines.push(`Run \`${command}\` and commit ${snapshotPath} with this change.`);
    if (!breaking.length && from === to && additive.length)
      lines.push(
        "Additive changes need no version bump; bump the patch version if plugins must be able to require the new surface.",
      );
  }
  lines.push("", BEST_EFFORT);
  return lines.join("\n");
}

function nextBreaking(version: string): string {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
}
