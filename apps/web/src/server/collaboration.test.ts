import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  PLUGIN_API_VERSION,
  DocumentRecord,
  DocumentSpace,
  Invitation,
  TeamMember,
} from "@owneverything/contracts";
import {
  ActionError,
  actionReceipts,
  coreSchema,
  setWorkspaceAppEnabled,
  type Principal,
} from "@owneverything/core";
import {
  createAuth,
  user,
  requirePrincipal,
  type AuthConfig,
} from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { teamPlugin } from "@owneverything/core/auth/team";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";
import { handleInvitation } from "@owneverything/host/server";
import { handleAction } from "@owneverything/host/server";
const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
async function fixture(integrated = false) {
  const p = createPlatform(
    url!,
    integrated ? undefined : [teamPlugin, documents],
  );
  await p.migrate();
  const organizationId = randomUUID();
  await setWorkspaceAppEnabled(p.db, organizationId, "crm", true);
  await setWorkspaceAppEnabled(p.db, organizationId, "support", true);
  async function person(
    role: "owner" | "editor" | "viewer",
    org = organizationId,
  ) {
    if (org !== organizationId) {
      await setWorkspaceAppEnabled(p.db, org, "crm", true);
      await setWorkspaceAppEnabled(p.db, org, "support", true);
    }
    const id = randomUUID(),
      now = new Date();
    await p.db.insert(user).values({
      id,
      name: `Test ${role}`,
      email: `${id}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(p.db, org, id, role);
    return {
      organizationId: org,
      actor: { kind: "user" as const, id },
      permissions: rolePermissions[role],
    };
  }
  const owner = await person("owner"),
    editor = await person("editor"),
    viewer = await person("viewer");
  const call = (
    actor: Principal,
    name: string,
    input: unknown,
    key = randomUUID(),
  ) => p.runtime.execute(name, input, actor, key);
  return { p, owner, editor, viewer, person, call };
}
test(
  "team owners manage access, reject escalation and stale writes, and preserve the last owner concurrently",
  { skip },
  async () => {
    const { p, owner, editor, person, call } = await fixture();
    try {
      await assert.rejects(call(editor, "team.member.list", {}), /permission/);
      await assert.rejects(
        call(
          { ...editor, permissions: ["team:manage"] },
          "team.member.list",
          {},
        ),
        /owners/,
      );
      let members = z
        .array(TeamMember)
        .parse(await call(owner, "team.member.list", {}));
      const m = members.find((m) => m.id === editor.actor.id)!;
      await call(owner, "team.member.update", {
        id: m.id,
        expectedVersion: m.version,
        role: "viewer",
      });
      await assert.rejects(
        call(owner, "team.member.update", {
          id: m.id,
          expectedVersion: m.version,
          role: "owner",
        }),
        /changed/,
      );
      await assert.rejects(
        call(owner, "team.member.update", {
          id: owner.actor.id,
          expectedVersion: 1,
          role: null,
        }),
        /last owner/,
      );
      const other = await person("owner");
      const results = await Promise.allSettled([
        call(owner, "team.member.update", {
          id: owner.actor.id,
          expectedVersion: 1,
          role: "viewer",
        }),
        call(other, "team.member.update", {
          id: other.actor.id,
          expectedVersion: 1,
          role: "viewer",
        }),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    } finally {
      await p.close();
    }
  },
);
test(
  "invitations are scoped, revocable and hashed; local acceptance is atomic and retryable",
  { skip },
  async () => {
    const { p, owner, editor, call } = await fixture();
    const policy: AuthConfig = {
      mode: "local",
      baseURL: "http://127.0.0.1:3000",
      secret: "test-secret-for-invitations-".repeat(2),
      organizationId: owner.organizationId,
    };
    const auth = createAuth(p.db, policy);
    const workspace = {
      config: policy,
      platform: p,
      auth,
      principal: (headers: Headers) =>
        requirePrincipal(
          p.db,
          auth,
          policy.organizationId,
          headers,
          rolePermissions,
        ),
    };
    const token = randomBytes(32).toString("hex"),
      email = `${randomUUID()}@example.test`,
      password = "Test-invitation-password-7433";
    const input = { token, email, password, name: "Invited teammate" };
    const request = (body: unknown, origin = policy.baseURL) =>
      new Request(`${policy.baseURL}/api/invitations`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      await assert.rejects(
        call(editor, "team.invitation.create", { token, email, role: "owner" }),
        /permission/,
      );
      const invitation = Invitation.parse(
        await call(owner, "team.invitation.create", {
          token,
          email,
          role: "editor",
        }),
      );
      assert.equal(
        (
          await handleInvitation(
            request(input, "https://wrong.test"),
            workspace,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await handleInvitation(
            request({ ...input, email: "wrong@example.test" }),
            workspace,
          )
        ).status,
        400,
      );
      const response = await handleInvitation(request(input), workspace);
      assert.equal(
        response.status,
        200,
        JSON.stringify(await response.clone().json()),
      );
      const accepted = await response.json();
      assert.deepEqual(
        await (await handleInvitation(request(input), workspace)).json(),
        accepted,
      );
      const signed = await auth.api.signInEmail({ body: { email, password } });
      assert.equal(signed.user.id, accepted.result.id);
      const rows = z
        .array(TeamMember)
        .parse(await call(owner, "team.member.list", {}));
      assert.equal(rows.find((r) => r.email === email)?.role, "editor");
      const receipts = await p.db.select().from(actionReceipts);
      assert.ok(!JSON.stringify(receipts).includes(token));
      assert.ok(!JSON.stringify(receipts).includes(password));
      const revokedToken = randomBytes(32).toString("hex");
      const revoked = Invitation.parse(
        await call(owner, "team.invitation.create", {
          token: revokedToken,
          email,
          role: "owner",
        }),
      );
      await call(owner, "team.invitation.revoke", {
        id: revoked.id,
        expectedVersion: 1,
      });
      assert.equal(
        (
          await handleInvitation(
            request({ ...input, token: revokedToken }),
            workspace,
          )
        ).status,
        400,
      );
      const anotherOrg = {
        ...workspace,
        config: { ...policy, organizationId: "other-workspace" },
      };
      assert.equal(
        (await handleInvitation(request(input), anotherOrg)).status,
        400,
      );
      const list = z
        .array(Invitation)
        .parse(await call(owner, "team.invitation.list", {}));
      assert.equal(
        list.find((i) => i.id === invitation.id)?.status,
        "accepted",
      );
      const oidcOnly = {
        ...workspace,
        config: { ...policy, mode: "oidc" as const },
      };
      assert.equal(
        (await handleInvitation(request(input), oidcOnly)).status,
        401,
      );
      await assert.rejects(
        call(owner, "team.invitation.accept", { token, email }),
        /permission/,
      );
    } finally {
      await p.close();
    }
  },
);
test(
  "document spaces enforce privacy on search, revisions, downloads and retried mutations",
  { skip },
  async () => {
    const { p, owner, editor, viewer, person, call } = await fixture();
    try {
      await p.migrate();
      let space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Private operations",
          visibility: "private",
        }),
      );
      const input = {
        spaceId: space.id,
        title: "Internal handoff",
        body: "Launch checklist",
      };
      const key = randomUUID();
      const doc = DocumentRecord.parse(
        await call(owner, "documents.document.create", input, key),
      );
      assert.deepEqual(
        await call(owner, "documents.document.create", input, key),
        doc,
      );
      assert.deepEqual(await call(editor, "documents.space.list", {}), []);
      for (const [action, input] of [
        ["documents.document.get", { id: doc.id }],
        ["documents.document.list", { spaceId: space.id }],
        ["documents.revision.list", { id: doc.id }],
        ["documents.revision.get", { id: doc.id, version: 1 }],
        ["documents.file.download", { id: doc.id, version: 1 }],
      ] as const)
        await assert.rejects(call(editor, action, input), /unavailable/);
      const outsider = await person("owner", randomUUID());
      await assert.rejects(
        call(outsider, "documents.document.get", { id: doc.id }),
        /unavailable/,
      );
      // Workspace ownership never implies access to another person's private space.
      const otherOwner = await person("owner");
      assert.deepEqual(await call(otherOwner, "documents.space.list", {}), []);
      space = DocumentSpace.parse(
        await call(owner, "documents.space.share", {
          id: space.id,
          expectedVersion: space.version,
          userId: editor.actor.id,
          role: "editor",
        }),
      );
      const createdKey = randomUUID(),
        createdInput = {
          spaceId: space.id,
          title: "Editor page",
          body: "Sensitive",
        };
      const editorDoc = DocumentRecord.parse(
        await call(
          editor,
          "documents.document.create",
          createdInput,
          createdKey,
        ),
      );
      assert.equal(
        (
          (await call(editor, "documents.document.list", {
            spaceId: space.id,
            query: "checklist",
          })) as unknown[]
        ).length,
        1,
      );
      space = DocumentSpace.parse(
        await call(owner, "documents.space.share", {
          id: space.id,
          expectedVersion: space.version,
          userId: viewer.actor.id,
          role: "editor",
        }),
      );
      await assert.rejects(
        call(
          { ...viewer, permissions: rolePermissions.editor },
          "documents.document.update",
          { id: doc.id, expectedVersion: 1, title: "No", body: "No" },
        ),
        /read-only/,
      );
      space = DocumentSpace.parse(
        await call(owner, "documents.space.share", {
          id: space.id,
          expectedVersion: space.version,
          userId: editor.actor.id,
          role: null,
        }),
      );
      await assert.rejects(
        call(editor, "documents.document.create", createdInput, createdKey),
        /unavailable/,
      );
      await assert.rejects(
        call(editor, "documents.document.get", { id: editorDoc.id }),
        /unavailable/,
      );
      await setMembership(p.db, owner.organizationId, viewer.actor.id, null);
      await assert.rejects(
        call(viewer, "documents.document.get", { id: doc.id }),
        /membership/,
      );
    } finally {
      await p.close();
    }
  },
);
test(
  "pages and binary files preserve history, detect conflicts, restore safely and keep file data out of receipts/events",
  { skip },
  async () => {
    const { p, owner, viewer, call } = await fixture();
    try {
      const space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Knowledge",
          visibility: "workspace",
        }),
      );
      const page = DocumentRecord.parse(
        await call(owner, "documents.document.create", {
          spaceId: space.id,
          title: "Guide",
          body: "Original",
          folder: "Operations",
        }),
      );
      const edits = {
        id: page.id,
        expectedVersion: 1,
        title: "Guide v2",
        body: "Updated",
        folder: "Operations",
      };
      const results = await Promise.allSettled([
        call(owner, "documents.document.update", edits),
        call(owner, "documents.document.update", {
          ...edits,
          body: "Concurrent",
        }),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const restored = DocumentRecord.parse(
        await call(owner, "documents.revision.restore", {
          id: page.id,
          version: 1,
          expectedVersion: 2,
        }),
      );
      assert.equal(restored.version, 3);
      assert.equal(
        (
          (await call(viewer, "documents.document.get", { id: page.id })) as {
            body: string;
          }
        ).body,
        "Original",
      );
      assert.equal(
        (
          (await call(viewer, "documents.revision.list", {
            id: page.id,
          })) as unknown[]
        ).length,
        3,
      );
      const data = Buffer.from([0, 255, 1, 254, 4, 3, 2, 0]).toString("base64");
      const file = DocumentRecord.parse(
        await call(owner, "documents.file.create", {
          spaceId: space.id,
          title: "Binary",
          file: { fileName: "sample.bin", data },
        }),
      );
      assert.deepEqual(
        await call(viewer, "documents.file.download", {
          id: file.id,
          version: 1,
        }),
        { fileName: "sample.bin", data },
      );
      await call(owner, "documents.file.update", {
        id: file.id,
        expectedVersion: 1,
        file: { fileName: "updated.bin", data: "YWJj" },
      });
      await call(owner, "documents.revision.restore", {
        id: file.id,
        version: 1,
        expectedVersion: 2,
      });
      assert.deepEqual(
        await call(viewer, "documents.file.download", {
          id: file.id,
          version: 3,
        }),
        { fileName: "sample.bin", data },
      );
      await assert.rejects(
        call(owner, "documents.file.create", {
          spaceId: space.id,
          title: "Bad path",
          file: { fileName: "../unsafe", data },
        }),
      );
      await assert.rejects(
        call(owner, "documents.file.create", {
          spaceId: space.id,
          title: "Oversized",
          file: {
            fileName: "large.bin",
            data: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"),
          },
        }),
      );
      const receipts = await p.db.select().from(actionReceipts),
        events = await p.db.select().from(coreSchema.outbox);
      assert.ok(!JSON.stringify(receipts).includes(data));
      assert.ok(!JSON.stringify(events).includes(data));
      await assert.rejects(
        call(owner, "documents.document.create", {
          spaceId: space.id,
          title: "Invalid link",
          companyId: randomUUID(),
        }),
        /unavailable/,
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "resource authorization runs before a customer override, and invitation expiry prevents acceptance",
  { skip },
  async (t) => {
    const { p, owner, editor, call } = await fixture();
    try {
      const space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Protected",
          visibility: "private",
        }),
      );
      const doc = DocumentRecord.parse(
        await call(owner, "documents.document.create", {
          spaceId: space.id,
          title: "Private",
          body: "Secret",
        }),
      );
      p.actions.plugins.register({
        name: "test-document-policy",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["documents:read"],
        actions: [],
        publishes: [],
        subscribes: [],
      });
      let overrideCalls = 0;
      p.actions.override({
        plugin: "test-document-policy",
        action: "documents.document.get",
        handler: async () => {
          overrideCalls++;
          return { ...doc, body: "Customer override" };
        },
      });
      await assert.rejects(
        call(editor, "documents.document.get", { id: doc.id }),
        /unavailable/,
      );
      assert.equal(overrideCalls, 0);
      assert.equal(
        (
          (await call(owner, "documents.document.get", { id: doc.id })) as {
            body: string;
          }
        ).body,
        "Customer override",
      );
      assert.equal(overrideCalls, 1);
      const token = randomBytes(32).toString("hex"),
        email = `${editor.actor.id}@example.test`;
      await call(owner, "team.invitation.create", {
        token,
        email,
        role: "owner",
      });
      const service: Principal = {
        organizationId: owner.organizationId,
        actor: { kind: "service", id: "invitation-acceptance" },
        permissions: ["team:accept"],
      };
      await call(service, "team.invitation.accept", {
        token,
        email,
        userId: editor.actor.id,
      });
      assert.equal(
        z
          .array(TeamMember)
          .parse(await call(owner, "team.member.list", {}))
          .find((m) => m.id === editor.actor.id)?.role,
        "editor",
      );
      const expired = randomBytes(32).toString("hex");
      await call(owner, "team.invitation.create", {
        token: expired,
        email,
        role: "viewer",
      });
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 8 * 86400000 });
      await assert.rejects(
        call(service, "team.invitation.accept", {
          token: expired,
          email,
          userId: editor.actor.id,
        }),
        /expired/,
      );
      t.mock.timers.reset();
    } finally {
      await p.close();
    }
  },
);

test(
  "file HTTP transport preserves its own size and action boundaries and accepts the maximum file size",
  { skip },
  async () => {
    const { p, owner, call } = await fixture();
    try {
      const config: AuthConfig = {
        mode: "local",
        baseURL: "http://127.0.0.1:3000",
        secret: "test-transport-secret-".repeat(3),
        organizationId: owner.organizationId,
      };
      const workspace = {
        config,
        platform: p,
        auth: createAuth(p.db, config),
        principal: async () => owner,
      };
      const space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Files",
          visibility: "workspace",
        }),
      );
      const request = (body: unknown, origin = config.baseURL) =>
        new Request(`${config.baseURL}/api/document-files`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const payload = {
        action: "documents.file.create",
        input: {
          spaceId: space.id,
          title: "Maximum file",
          file: {
            fileName: "maximum.bin",
            data: Buffer.alloc(5 * 1024 * 1024, 7).toString("base64"),
          },
        },
        idempotencyKey: randomUUID(),
      };
      assert.equal(
        (await handleAction(request(payload), workspace)).status,
        413,
      );
      const response = await handleAction(request(payload), workspace, true);
      assert.equal(
        response.status,
        200,
        JSON.stringify(await response.clone().json()),
      );
      assert.equal(response.headers.get("cache-control"), "no-store");
      const saved = DocumentRecord.parse((await response.json()).result);
      const loaded = (await call(owner, "documents.file.download", {
        id: saved.id,
        version: 1,
      })) as { data: string };
      assert.equal(loaded.data, payload.input.file.data);
      const metadata = DocumentRecord.parse(
        await call(owner, "documents.document.update", {
          id: saved.id,
          expectedVersion: 1,
          title: "Renamed file",
          folder: "Archive",
          body: "",
        }),
      );
      assert.equal(metadata.version, 2);
      assert.equal(
        (
          (await call(owner, "documents.file.download", {
            id: saved.id,
            version: 2,
          })) as { data: string }
        ).data,
        loaded.data,
      );
      assert.equal(
        (
          await handleAction(
            request({ action: "documents.space.list", input: {} }),
            workspace,
            true,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await handleAction(
            request(payload, "https://untrusted.test"),
            workspace,
            true,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await handleAction(
            request({ ...payload, padding: "x".repeat(8 * 1024 * 1024) }),
            workspace,
            true,
          )
        ).status,
        413,
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "document links use readable workspace records and standalone Documents has no dependency on other modules",
  { skip },
  async () => {
    const standalone = await fixture();
    try {
      assert.deepEqual(
        await standalone.call(standalone.owner, "documents.link.list", {
          kind: "project",
        }),
        [],
      );
      assert.deepEqual(
        await standalone.call(standalone.owner, "documents.link.list", {
          kind: "ticket",
        }),
        [],
      );
      const standaloneSpace = DocumentSpace.parse(
        await standalone.call(standalone.owner, "documents.space.create", {
          name: "Standalone",
          visibility: "workspace",
        }),
      );
      for (const [reference, message] of [
        [{ projectId: randomUUID() }, /Projects is not enabled/],
        [{ ticketId: randomUUID() }, /Support is not enabled/],
      ] as const)
        await assert.rejects(
          standalone.call(standalone.owner, "documents.document.create", {
            spaceId: standaloneSpace.id,
            title: "Disabled link",
            ...reference,
          }),
          message,
        );
      // Without the core workspace plugin, company links are empty rather than an error.
      assert.deepEqual(
        await standalone.call(standalone.owner, "documents.link.list", {
          kind: "company",
        }),
        [],
      );
    } finally {
      await standalone.p.close();
    }
    const { p, owner, person, call } = await fixture(true);
    try {
      const company = (await call(owner, "crm.company.create", {
        name: "Documentation customer",
      })) as { id: string };
      const project = (await call(owner, "projects.project.create", {
        name: "Documentation project",
        companyId: company.id,
      })) as { id: string };
      const ticket = (await call(owner, "support.ticket.create", {
        subject: "Documentation ticket",
        companyId: company.id,
        projectId: project.id,
      })) as { id: string };
      const space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Linked work",
          visibility: "workspace",
        }),
      );
      const doc = DocumentRecord.parse(
        await call(owner, "documents.document.create", {
          spaceId: space.id,
          title: "50% ready",
          body: "Checklist",
          companyId: company.id,
          projectId: project.id,
          ticketId: ticket.id,
        }),
      );
      for (const [kind, id] of [
        ["company", company.id],
        ["project", project.id],
        ["ticket", ticket.id],
      ])
        assert.ok(
          (
            (await call(owner, "documents.link.list", { kind })) as {
              id: string;
            }[]
          ).some((r) => r.id === id),
        );
      const outsider = await person("owner", randomUUID());
      for (const kind of ["company", "project", "ticket"])
        assert.deepEqual(
          await call(outsider, "documents.link.list", { kind }),
          [],
        );
      const otherSpace = DocumentSpace.parse(
        await call(outsider, "documents.space.create", {
          name: "Other",
          visibility: "workspace",
        }),
      );
      for (const reference of [
        { companyId: company.id },
        { projectId: project.id },
        { ticketId: ticket.id },
      ])
        await assert.rejects(
          call(outsider, "documents.document.create", {
            spaceId: otherSpace.id,
            title: "Cross-workspace",
            ...reference,
          }),
        );
      assert.equal(
        (
          (await call(owner, "documents.document.list", {
            spaceId: space.id,
            query: "%",
          })) as unknown[]
        ).length,
        1,
      );
      await call(owner, "documents.document.create", {
        spaceId: space.id,
        title: "Other result",
        body: "Checklist",
      });
      const first = z
        .array(DocumentRecord)
        .parse(
          await call(owner, "documents.document.list", {
            spaceId: space.id,
            limit: 1,
          }),
        );
      const second = z
        .array(DocumentRecord)
        .parse(
          await call(owner, "documents.document.list", {
            spaceId: space.id,
            limit: 1,
            after: first[0]!.id,
          }),
        );
      assert.equal(second.length, 1);
      assert.notEqual(first[0]!.id, second[0]!.id);
      assert.equal(doc.projectId, project.id);
    } finally {
      await p.close();
    }
  },
);

test(
  "documents.link.list returns [] when support is disabled even with unfiltered permissions, while explicit ticket links reject",
  { skip },
  async () => {
    const { p, owner, call } = await fixture(true);
    try {
      await setWorkspaceAppEnabled(p.db, owner.organizationId, "support", false);
      const space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Support disabled",
          visibility: "workspace",
        }),
      );
      assert.ok(owner.permissions.includes("support:read"));
      assert.deepEqual(
        await call(owner, "documents.link.list", { kind: "ticket" }),
        [],
      );
      await assert.rejects(
        call(owner, "documents.document.create", {
          spaceId: space.id,
          title: "Blocked ticket link",
          ticketId: randomUUID(),
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /disabled in this workspace/.test(err.message),
      );
    } finally {
      await p.close();
    }
  },
);
