import { Owen } from "@owneverything/ui";

/** Shown in the page area while a route takes more than a moment to load. */
export function RoutePending() {
  return (
    <section className="module-page">
      <div className="empty-state page-message" role="status">
        <Owen size={48} />
        <p>Loading…</p>
      </div>
    </section>
  );
}
