import "./page-editor.css";
import { lazy, Suspense } from "react";
import { z } from "zod";
import { FileText } from "@phosphor-icons/react/FileText";
import { DocumentBacklinkPage, DocumentRecord } from "@owneverything/contracts";
import type { ModulePageProps, WebModule } from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { documentSearch } from "./search-web.ts";
import { DocumentRecordView } from "./document-record.tsx";
import { LinkedDocumentsSection } from "./backlinks-list.tsx";
import { Owen } from "@owneverything/ui";

const Library = lazy(() => import("./library.tsx"));
function Documents({
  actions,
  // The host draws confirmations. Without one there is nothing to ask with, so the action does not run.
  confirm = async () => false,
  ...props
}: ModulePageProps) {
  return actions ? (
    <Suspense
      fallback={
        <p className="module-status document-library-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading document library…
        </p>
      }
    >
      <Library {...props} actions={actions} confirm={confirm} />
    </Suspense>
  ) : (
    <section className="module-page" aria-labelledby="documents-title">
      <div className="page-heading">
        <div>
          <h1 id="documents-title">Documents</h1>
          <p>Pages, files, and shared knowledge with revision history.</p>
        </div>
      </div>
      <div className="empty-state">
        <FileText size={20} aria-hidden />
        <h2>Documents need a signed-in workspace</h2>
        <p>
          Sign in to create pages, upload files and share private spaces. This
          preview holds no documents.
        </p>
      </div>
    </section>
  );
}

export const webModule: WebModule = {
  search: [documentSearch],
  records: [
    {
      type: "document",
      title: "Document",
      component: DocumentRecordView,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("documents:read")) return null;
        const doc = DocumentRecord.parse(
          await actions.execute("documents.document.get", { id: reference.id }),
        );
        const subtitle = doc.folder || doc.kind;
        return {
          title: doc.icon ? `${doc.icon} ${doc.title}` : doc.title,
          status: `Rev ${doc.version}`,
          ...(subtitle ? { subtitle } : {}),
        };
      },
    },
  ],
  recordSections: (
    [
      ["projects", "task"],
      ["support", "ticket"],
      ["crm", "deal"],
      ["crm", "company"],
    ] as const
  ).map(([module, type]) => ({
    target: { module, type },
    title: "Documents",
    component: LinkedDocumentsSection,
  })),
  recordTimeline: [
    {
      id: "documents-crm-timeline",
      title: "Documents",
      target: { module: "crm" },
      permission: "documents:read",
      async load({ actions, reference }) {
        const page = DocumentBacklinkPage.parse(
          await actions.execute("documents.backlink.list", {
            target: {
              module: "crm",
              type: reference.type,
              ids: [reference.id],
            },
            limit: 25,
          }),
        );
        return page.rows.map((row) => ({
          id: row.id,
          module: "documents",
          sourceType: "document",
          timestamp: row.updatedAt,
          title: row.title,
          summary: `${row.spaceName}${row.folder ? ` / ${row.folder}` : ""}`,
          badge: row.kind,
          recordRef: { module: "documents", type: "document", id: row.id },
        }));
      },
    },
  ],
  manifest,
  title: "Documents",
  description: "Pages, files, and shared knowledge with revision history.",
  viewLabel: "Document library",
  layout: "workspace",
  icon: FileText,
  component: Documents,
};
