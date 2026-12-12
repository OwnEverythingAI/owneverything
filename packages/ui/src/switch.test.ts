import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Switch } from "./switch.tsx";

test("Switch renders accessible switch markup for checked, unchecked, and busy states", () => {
  const off = renderToStaticMarkup(
    createElement(Switch, {
      checked: false,
      onCheckedChange() {},
      label: "Enable CRM",
      describedBy: "catalog-app-crm",
    }),
  );
  assert.match(off, /role="switch"/);
  assert.match(off, /aria-checked="false"/);
  assert.match(off, /aria-label="Enable CRM"/);
  assert.match(off, /aria-describedby="catalog-app-crm"/);
  assert.doesNotMatch(off, /is-checked/);

  const on = renderToStaticMarkup(
    createElement(Switch, {
      checked: true,
      onCheckedChange() {},
      label: "Disable CRM",
      busy: true,
    }),
  );
  assert.match(on, /aria-checked="true"/);
  assert.match(on, /aria-busy="true"/);
  assert.match(on, /aria-disabled="true"/);
  assert.match(on, /is-checked/);
  assert.match(on, /is-busy/);
});
