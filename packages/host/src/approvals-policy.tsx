import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ComponentType,
  type FormEvent,
} from "react";
import { Lock } from "@phosphor-icons/react/Lock";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Play } from "@phosphor-icons/react/Play";
import { Plus } from "@phosphor-icons/react/Plus";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { Trash } from "@phosphor-icons/react/Trash";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  ApprovalPolicyCatalogResult,
  ApprovalPolicyConfigurationV2,
  ApprovalPolicyHistoryPage,
  ApprovalPolicyState,
  ConfigurationRevision,
  CustomModuleSummary,
  DEFAULT_APPROVAL_POLICY_V2,
  EmergencyPauseState,
  ExtraCheckRule,
  SimulateApprovalPolicy,
  SimulateApprovalPolicyResult,
  type ActionRiskTier,
  type ApprovalPolicyCatalogAction,
  type ApprovalPolicyCatalogExternalTool,
  type ApprovalPolicyCatalogResult as ApprovalPolicyCatalogResultType,
  type ApprovalPolicyConfigurationV2 as ApprovalPolicyConfigurationV2Type,
  type ApprovalPolicyDecisionLayer,
  type ApprovalPolicyDecisionTrace,
  type ApprovalPolicyOutcome,
  type ApproverEligibility,
  type ExtraCheckRule as ExtraCheckRuleType,
  type GovernanceCategory,
  type InstalledExternalToolPin,
  type RequesterKind,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";

export const GOVERNANCE_CATEGORY_LABELS: Record<GovernanceCategory, string> = {
  external_send: "External send",
  money_movement: "Money movement",
  compliance: "Compliance",
  destructive: "Destructive",
  spend: "Spend",
};

export const GOVERNANCE_CATEGORIES: readonly GovernanceCategory[] = [
  "external_send",
  "money_movement",
  "compliance",
  "destructive",
  "spend",
];

export const REQUESTER_KIND_OPTIONS: ReadonlyArray<{
  value: RequesterKind;
  label: string;
}> = [
  { value: "agent", label: "Agent" },
  { value: "personal_ai", label: "Personal AI" },
  { value: "automation", label: "Automation" },
  { value: "user", label: "User" },
];

export const DECIDING_LAYER_LABELS: Record<ApprovalPolicyDecisionLayer, string> = {
  excluded: "Governance excluded",
  read_only: "Read-only action",
  explicit_deny: "Agent explicit deny",
  disabled_identity: "Disabled identity",
  schema_drift: "MCP schema drift",
  emergency_pause: "Emergency pause",
  locked_floor: "Locked security floor",
  extra_check_block: "Extra check (block)",
  extra_check_approval: "Extra check (approval)",
  agent_ceiling: "Agent autonomy ceiling",
  external_tool_ceiling: "External tool ceiling",
  workspace_guardrail: "Workspace guardrail",
  trust_grant: "Trust grant",
  default_allow: "Default allow",
};

export const DECIDING_LAYER_DESCRIPTIONS: Record<
  ApprovalPolicyDecisionLayer,
  string
> = {
  excluded: "Governance-excluded internal or approval action.",
  read_only: "Non-mutating read action; no approval gate applies.",
  explicit_deny: "Blocked by the agent's explicit deny rule.",
  disabled_identity: "Blocked because the caller identity is disabled or revoked.",
  schema_drift:
    "Blocked because the external tool schema changed upstream and requires owner reconfirmation.",
  emergency_pause:
    "Blocked by the workspace owner Emergency Pause on autonomous and delegated mutations.",
  locked_floor:
    "Un-relaxable security floor (admin action, mandatory approval gate, or forceApproval).",
  extra_check_block: "Blocked by a matching workspace Extra Check rule.",
  extra_check_approval:
    "Held for approval by a matching workspace Extra Check rule.",
  agent_ceiling:
    "Held for approval by the agent's autonomy tier or per-action override.",
  external_tool_ceiling:
    "Held for approval by the installed external tool's always-approve setting.",
  workspace_guardrail:
    "Held for approval by workspace guardrails (AI external-send confirmation or four-eyes).",
  trust_grant: "Matched an active delegated Trust Grant.",
  default_allow: "Allowed without approval under current policy.",
};

const OUTCOME_LABELS: Record<ApprovalPolicyOutcome, string> = {
  allow: "Allow",
  require_approval: "Require approval",
  veto_window: "Veto window",
  block: "Block",
};

const OUTCOME_TONE: Record<ApprovalPolicyOutcome, string> = {
  allow: " success",
  require_approval: " warn",
  veto_window: " warn",
  block: " danger",
};

const RISK_LABELS: Record<ActionRiskTier, string> = {
  read: "Read",
  internal_write: "Internal write",
  external_effect: "External effect",
  admin: "Admin",
};

export interface PolicyApproverWarnings {
  noApprovers: boolean;
  missingOwnerForOwnerOnly: boolean;
  ownerOnlyRuleNames: string[];
}

export function computeApproverWarnings(
  approverCounts: { owners: number; eligibleEditors: number },
  extraChecks: readonly ExtraCheckRuleType[],
): PolicyApproverWarnings {
  const noApprovers =
    approverCounts.owners + approverCounts.eligibleEditors === 0;
  const ownerOnlyRuleNames = extraChecks
    .filter(
      (rule) =>
        rule.enabled !== false &&
        rule.effect === "require_approval" &&
        rule.approverEligibility === "owner_only",
    )
    .map((rule) => rule.name);
  const missingOwnerForOwnerOnly =
    approverCounts.owners === 0 && ownerOnlyRuleNames.length > 0;
  return {
    noApprovers,
    missingOwnerForOwnerOnly,
    ownerOnlyRuleNames,
  };
}

export interface ModuleOption {
  id: string;
  label: string;
  isCustom: boolean;
}

export function collectModuleOptions(
  actions: readonly ApprovalPolicyCatalogAction[],
  customModules: readonly CustomModuleSummary[],
): ModuleOption[] {
  const map = new Map<string, ModuleOption>();
  for (const action of actions) {
    if (!map.has(action.plugin)) {
      map.set(action.plugin, {
        id: action.plugin,
        label: action.plugin,
        isCustom: false,
      });
    }
  }
  for (const mod of customModules) {
    map.set(mod.id, {
      id: mod.id,
      label: `${mod.name} (${mod.slug})`,
      isCustom: true,
    });
  }
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export interface ExtraCheckDraft {
  id: string;
  name: string;
  enabled: boolean;
  governanceCategories: GovernanceCategory[];
  modules: string[];
  actions: string[];
  installedExternalTools: InstalledExternalToolPin[];
  actorKinds: RequesterKind[];
  agentIds: string[];
  automationRuleIds: string[];
  scheduleIds: string[];
  personalTokenIds: string[];
  minAmountMinor: string;
  currency: string;
  minRecipients: string;
  externalSendOnly: boolean;
  effect: "require_approval" | "block";
  approverEligibility: ApproverEligibility;
  requireFourEyes: boolean;
  expiresAfterHours: string;
}

export function emptyExtraCheckDraft(createId = () => `check-${crypto.randomUUID().slice(0, 8)}`): ExtraCheckDraft {
  return {
    id: createId(),
    name: "",
    enabled: true,
    governanceCategories: [],
    modules: [],
    actions: [],
    installedExternalTools: [],
    actorKinds: [],
    agentIds: [],
    automationRuleIds: [],
    scheduleIds: [],
    personalTokenIds: [],
    minAmountMinor: "",
    currency: "",
    minRecipients: "",
    externalSendOnly: false,
    effect: "require_approval",
    approverEligibility: "any_approver",
    requireFourEyes: false,
    expiresAfterHours: "",
  };
}

export function extraCheckToDraft(rule: ExtraCheckRuleType): ExtraCheckDraft {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    governanceCategories: [...(rule.governanceCategories ?? [])],
    modules: [...(rule.modules ?? [])],
    actions: [...(rule.actions ?? [])],
    installedExternalTools: [...(rule.installedExternalTools ?? [])],
    actorKinds: [...(rule.actors?.actorKinds ?? [])],
    agentIds: [...(rule.actors?.agentIds ?? [])],
    automationRuleIds: [...(rule.actors?.automationRuleIds ?? [])],
    scheduleIds: [...(rule.actors?.scheduleIds ?? [])],
    personalTokenIds: [...(rule.actors?.personalTokenIds ?? [])],
    minAmountMinor:
      rule.conditions?.minAmountMinor !== undefined
        ? String(rule.conditions.minAmountMinor)
        : "",
    currency: rule.conditions?.currency ?? "",
    minRecipients:
      rule.conditions?.minRecipients !== undefined
        ? String(rule.conditions.minRecipients)
        : "",
    externalSendOnly: Boolean(rule.conditions?.externalSendOnly),
    effect: rule.effect,
    approverEligibility: rule.approverEligibility ?? "any_approver",
    requireFourEyes: Boolean(rule.requireFourEyes),
    expiresAfterHours:
      rule.expiresAfterHours !== undefined
        ? String(rule.expiresAfterHours)
        : "",
  };
}

export function buildExtraCheckRuleFromDraft(
  draft: ExtraCheckDraft,
): { ok: true; rule: ExtraCheckRuleType } | { ok: false; error: string } {
  const id = draft.id.trim();
  const name = draft.name.trim();
  if (!id) return { ok: false, error: "Rule ID is required." };
  if (!name) return { ok: false, error: "Rule name is required." };

  const conditions: Record<string, unknown> = {};
  if (draft.minAmountMinor.trim() !== "") {
    const parsed = Number(draft.minAmountMinor.trim());
    if (!Number.isInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        error: "Minimum amount (minor units) must be a non-negative integer.",
      };
    }
    conditions["minAmountMinor"] = parsed;
  }
  if (draft.currency.trim() !== "") {
    const curr = draft.currency.trim().toUpperCase();
    if (curr.length < 3 || curr.length > 8) {
      return { ok: false, error: "Currency must be 3 to 8 characters (e.g. USD)." };
    }
    conditions["currency"] = curr;
  }
  if (draft.minRecipients.trim() !== "") {
    const rec = Number(draft.minRecipients.trim());
    if (!Number.isInteger(rec) || rec < 1) {
      return {
        ok: false,
        error: "Minimum recipients must be a positive integer.",
      };
    }
    conditions["minRecipients"] = rec;
  }
  if (draft.externalSendOnly) {
    conditions["externalSendOnly"] = true;
  }

  const actors: Record<string, unknown> = {};
  if (draft.actorKinds.length > 0) actors["actorKinds"] = draft.actorKinds;
  if (draft.agentIds.length > 0) actors["agentIds"] = draft.agentIds;
  if (draft.automationRuleIds.length > 0) {
    actors["automationRuleIds"] = draft.automationRuleIds;
  }
  if (draft.scheduleIds.length > 0) actors["scheduleIds"] = draft.scheduleIds;
  if (draft.personalTokenIds.length > 0) {
    actors["personalTokenIds"] = draft.personalTokenIds;
  }

  let expiresAfterHours: number | undefined;
  if (draft.effect === "require_approval" && draft.expiresAfterHours.trim() !== "") {
    const hrs = Number(draft.expiresAfterHours.trim());
    if (!Number.isInteger(hrs) || hrs < 1 || hrs > 720) {
      return {
        ok: false,
        error: "Expiration window must be an integer between 1 and 720 hours.",
      };
    }
    expiresAfterHours = hrs;
  }

  const rawRule: Record<string, unknown> = {
    id,
    name,
    enabled: draft.enabled,
    effect: draft.effect,
  };
  if (draft.governanceCategories.length > 0) {
    rawRule["governanceCategories"] = draft.governanceCategories;
  }
  if (draft.modules.length > 0) rawRule["modules"] = draft.modules;
  if (draft.actions.length > 0) rawRule["actions"] = draft.actions;
  if (draft.installedExternalTools.length > 0) {
    rawRule["installedExternalTools"] = draft.installedExternalTools;
  }
  if (Object.keys(actors).length > 0) rawRule["actors"] = actors;
  if (Object.keys(conditions).length > 0) rawRule["conditions"] = conditions;
  if (draft.effect === "require_approval") {
    rawRule["approverEligibility"] = draft.approverEligibility;
    if (draft.requireFourEyes) rawRule["requireFourEyes"] = true;
    if (expiresAfterHours !== undefined) {
      rawRule["expiresAfterHours"] = expiresAfterHours;
    }
  }

  const parsed = ExtraCheckRule.safeParse(rawRule);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid extra check rule.",
    };
  }
  return { ok: true, rule: parsed.data };
}

export interface SimulateFormState {
  action: string;
  requesterKind: RequesterKind;
  agentId: string;
  automationRuleId: string;
  scheduleId: string;
  personalTokenId: string;
  externalToolKey: string;
  amountMinor: string;
  currency: string;
  recipientCount: string;
  customModuleId: string;
}

export function buildSimulateInput(
  form: SimulateFormState,
  tools: readonly ApprovalPolicyCatalogExternalTool[],
):
  | { ok: true; input: SimulateApprovalPolicy }
  | { ok: false; error: string } {
  const action = form.action.trim();
  if (!action) return { ok: false, error: "Select an action to simulate." };

  const facts: Record<string, unknown> = {};
  if (form.amountMinor.trim() !== "") {
    const num = Number(form.amountMinor.trim());
    if (!Number.isFinite(num) || num < 0) {
      return { ok: false, error: "Amount (minor units) must be a non-negative number." };
    }
    facts["amountMinor"] = num;
  }
  if (form.currency.trim() !== "") {
    facts["currency"] = form.currency.trim().toUpperCase();
  }
  if (form.recipientCount.trim() !== "") {
    const count = Number(form.recipientCount.trim());
    if (!Number.isInteger(count) || count < 0) {
      return { ok: false, error: "Recipient count must be a non-negative integer." };
    }
    facts["recipientCount"] = count;
  }
  if (form.customModuleId.trim() !== "") {
    facts["customModuleId"] = form.customModuleId.trim();
  }

  let externalTool: { appSlug: string; toolName: string } | undefined;
  if (form.externalToolKey) {
    const matchedTool = tools.find(
      (t) => `${t.appId}:${t.toolName}` === form.externalToolKey,
    );
    if (matchedTool) {
      externalTool = {
        appSlug: matchedTool.appSlug,
        toolName: matchedTool.toolName,
      };
    }
  }

  const raw: Record<string, unknown> = {
    action,
    requesterKind: form.requesterKind,
  };
  if (form.requesterKind === "agent" && form.agentId.trim()) {
    raw["agentId"] = form.agentId.trim();
  }
  if (form.requesterKind === "automation" && form.automationRuleId.trim()) {
    raw["automationRuleId"] = form.automationRuleId.trim();
  }
  if (form.scheduleId.trim()) {
    raw["scheduleId"] = form.scheduleId.trim();
  }
  if (form.requesterKind === "personal_ai" && form.personalTokenId.trim()) {
    raw["personalTokenId"] = form.personalTokenId.trim();
  }
  if (externalTool) {
    raw["externalTool"] = externalTool;
  }
  if (Object.keys(facts).length > 0) {
    raw["facts"] = facts;
  }

  const parsed = SimulateApprovalPolicy.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid simulation parameters.",
    };
  }
  return { ok: true, input: parsed.data };
}

function formatExtraCheckSummary(rule: ExtraCheckRuleType): string {
  const targets: string[] = [];
  if (rule.governanceCategories?.length) {
    targets.push(
      `categories: ${rule.governanceCategories.map((c) => GOVERNANCE_CATEGORY_LABELS[c]).join(", ")}`,
    );
  }
  if (rule.modules?.length) targets.push(`modules: ${rule.modules.join(", ")}`);
  if (rule.actions?.length) targets.push(`actions: ${rule.actions.join(", ")}`);
  if (rule.installedExternalTools?.length) {
    targets.push(
      `tools: ${rule.installedExternalTools.map((t) => t.toolName).join(", ")}`,
    );
  }
  if (rule.actors?.actorKinds?.length) {
    targets.push(`callers: ${rule.actors.actorKinds.join(", ")}`);
  }
  if (rule.actors?.agentIds?.length) {
    targets.push(`agents: ${rule.actors.agentIds.join(", ")}`);
  }
  if (rule.actors?.automationRuleIds?.length) {
    targets.push(`automation rules: ${rule.actors.automationRuleIds.join(", ")}`);
  }
  if (rule.actors?.scheduleIds?.length) {
    targets.push(`schedules: ${rule.actors.scheduleIds.join(", ")}`);
  }
  if (rule.actors?.personalTokenIds?.length) {
    targets.push(`personal tokens: ${rule.actors.personalTokenIds.join(", ")}`);
  }
  if (rule.conditions?.minAmountMinor !== undefined) {
    targets.push(
      `>= ${rule.conditions.minAmountMinor}${rule.conditions.currency ? ` ${rule.conditions.currency}` : ""}`,
    );
  }
  if (rule.conditions?.minRecipients !== undefined) {
    targets.push(`>= ${rule.conditions.minRecipients} recipients`);
  }
  if (rule.conditions?.externalSendOnly) targets.push("external sends only");
  return targets.length > 0 ? targets.join(" · ") : "All governed mutations";
}

function toggleArrayItem<T extends string>(list: readonly T[], item: T): T[] {
  return list.includes(item)
    ? list.filter((entry) => entry !== item)
    : [...list, item];
}

function revisionSummary(rawContent: unknown): string {
  const parsed = ApprovalPolicyConfigurationV2.safeParse(rawContent);
  if (!parsed.success) return "Policy v1/custom revision";
  const c = parsed.data;
  const parts = [
    c.humanConfirmationForAiSends
      ? "AI send confirm: on"
      : "AI send confirm: off",
    c.fourEyesApproval ? "Four-eyes: on" : "Four-eyes: off",
    `${c.extraChecks.length} extra ${c.extraChecks.length === 1 ? "check" : "checks"}`,
  ];
  return parts.join(" · ");
}

type ExplorerRow =
  | {
      kind: "action";
      key: string;
      name: string;
      subtitle: string;
      riskTier: ActionRiskTier;
      categories: GovernanceCategory[];
      actionName: string;
      externalTool?: undefined;
    }
  | {
      kind: "external_tool";
      key: string;
      name: string;
      subtitle: string;
      riskTier: ActionRiskTier;
      categories: GovernanceCategory[];
      actionName: string;
      externalTool: { appSlug: string; toolName: string };
      requiresReconfirmation?: boolean | undefined;
    };

function matchesExternalToolPin(
  pin: InstalledExternalToolPin,
  installationId: string,
  toolName: string,
): boolean {
  return pin.installationId === installationId && pin.toolName === toolName;
}

export function toggleExternalToolPin(
  pins: readonly InstalledExternalToolPin[],
  tool: Pick<ApprovalPolicyCatalogExternalTool, "appId" | "toolName" | "pinnedHash">,
  checked: boolean,
): InstalledExternalToolPin[] {
  if (!checked) {
    return pins.filter(
      (pin) => !matchesExternalToolPin(pin, tool.appId, tool.toolName),
    );
  }
  if (!tool.pinnedHash) return [...pins];
  if (pins.some((pin) => matchesExternalToolPin(pin, tool.appId, tool.toolName))) {
    return [...pins];
  }
  return [
    ...pins,
    {
      installationId: tool.appId,
      toolName: tool.toolName,
      schemaHash: tool.pinnedHash,
    },
  ];
}

export function updateExternalToolPinToCurrentSchema(
  pins: readonly InstalledExternalToolPin[],
  tool: Pick<ApprovalPolicyCatalogExternalTool, "appId" | "toolName" | "pinnedHash">,
): InstalledExternalToolPin[] {
  if (!tool.pinnedHash) return [...pins];
  const nextHash = tool.pinnedHash;
  return pins.map((pin) =>
    matchesExternalToolPin(pin, tool.appId, tool.toolName)
      ? { ...pin, schemaHash: nextHash }
      : pin,
  );
}

export function removeExternalToolPin(
  pins: readonly InstalledExternalToolPin[],
  target: Pick<InstalledExternalToolPin, "installationId" | "toolName">,
): InstalledExternalToolPin[] {
  return pins.filter(
    (pin) =>
      !matchesExternalToolPin(pin, target.installationId, target.toolName),
  );
}

export function findMissingExternalToolPins(
  pins: readonly InstalledExternalToolPin[],
  catalogTools: readonly ApprovalPolicyCatalogExternalTool[],
): InstalledExternalToolPin[] {
  return pins.filter(
    (pin) =>
      !catalogTools.some((tool) =>
        matchesExternalToolPin(pin, tool.appId, tool.toolName),
      ),
  );
}

export function PinnedExternalToolsFieldset({
  installedExternalTools,
  catalogTools,
  onChange,
}: {
  installedExternalTools: readonly InstalledExternalToolPin[];
  catalogTools: readonly ApprovalPolicyCatalogExternalTool[];
  onChange: (next: InstalledExternalToolPin[]) => void;
}) {
  const missingPins = findMissingExternalToolPins(
    installedExternalTools,
    catalogTools,
  );
  if (catalogTools.length === 0 && missingPins.length === 0) return null;

  return (
    <fieldset>
      <legend>Pinned external tools (optional)</legend>
      <div className="approvals-policy-checks">
        {catalogTools.map((tool) => {
          const existingPin = installedExternalTools.find((pin) =>
            matchesExternalToolPin(pin, tool.appId, tool.toolName),
          );
          const isChecked = Boolean(existingPin);
          const hasPin = Boolean(tool.pinnedHash);
          const hasSchemaDrift = Boolean(
            existingPin && existingPin.schemaHash !== tool.pinnedHash,
          );
          return (
            <div key={`${tool.appId}:${tool.toolName}`}>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  disabled={!hasPin && !isChecked}
                  checked={isChecked}
                  onChange={(event) =>
                    onChange(
                      toggleExternalToolPin(
                        installedExternalTools,
                        tool,
                        event.target.checked,
                      ),
                    )
                  }
                />
                <span>
                  {tool.appSlug} · {tool.toolName}
                  {tool.pinnedHash
                    ? ` (${tool.pinnedHash.slice(0, 8)}…)`
                    : " (no pinned schema hash)"}
                </span>
              </label>
              {hasSchemaDrift && existingPin && (
                <div className="approvals-policy-badges">
                  <span className="badge warn">
                    Schema drift — saved pin {existingPin.schemaHash.slice(0, 8)}
                    … vs current{" "}
                    {tool.pinnedHash
                      ? `${tool.pinnedHash.slice(0, 8)}…`
                      : "unpinned"}
                  </span>
                  {tool.pinnedHash && (
                    <button
                      type="button"
                      className="quiet"
                      onClick={() =>
                        onChange(
                          updateExternalToolPinToCurrentSchema(
                            installedExternalTools,
                            tool,
                          ),
                        )
                      }
                    >
                      Update pin to current schema
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {missingPins.map((pin) => (
          <div key={`missing:${pin.installationId}:${pin.toolName}`}>
            <span>
              <code>{pin.installationId}</code> · <code>{pin.toolName}</code> (
              {pin.schemaHash.slice(0, 8)}…)
            </span>{" "}
            <span className="badge warn">Missing/uninstalled tool pin</span>{" "}
            <button
              type="button"
              className="quiet danger"
              onClick={() =>
                onChange(removeExternalToolPin(installedExternalTools, pin))
              }
            >
              Remove
            </button>
          </div>
        ))}
      </div>
    </fieldset>
  );
}

export function PreservedActorSelectorsNotice({
  automationRuleIds,
  scheduleIds,
  personalTokenIds,
}: {
  automationRuleIds: readonly string[];
  scheduleIds: readonly string[];
  personalTokenIds: readonly string[];
}) {
  if (
    automationRuleIds.length === 0 &&
    scheduleIds.length === 0 &&
    personalTokenIds.length === 0
  ) {
    return null;
  }

  return (
    <div>
      <p className="record-caption">
        Preserved caller scopes (kept unchanged on save):
      </p>
      <div className="approvals-policy-badges">
        {automationRuleIds.map((id) => (
          <span key={`auto:${id}`} className="badge">
            Automation rule: <code>{id}</code>
          </span>
        ))}
        {scheduleIds.map((id) => (
          <span key={`sched:${id}`} className="badge">
            Schedule: <code>{id}</code>
          </span>
        ))}
        {personalTokenIds.map((id) => (
          <span key={`token:${id}`} className="badge">
            Personal token: <code>{id}</code>
          </span>
        ))}
      </div>
    </div>
  );
}

const EXPLORER_PAGE_SIZE = 25;

export interface ApprovalPolicyPanelProps {
  actions: ActionClient;
  confirm?: ConfirmAction;
  Dialog?: ComponentType<ComponentPropsWithRef<"dialog">> | "dialog";
  onChanged?: () => void;
}

export function ApprovalPolicyPanel({
  actions,
  confirm,
  Dialog = "dialog",
  onChanged,
}: ApprovalPolicyPanelProps) {
  const canPublishPermission = actions.permissions.includes(
    "configuration:publish",
  );
  const canManageApproval = actions.permissions.includes("approval:manage");
  const canReadCustomModules =
    actions.permissions.includes("custom-module:read");
  const canReadMembers = actions.permissions.includes("member:read");

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");

  const [callerRole, setCallerRole] = useState<"owner" | "editor" | "viewer" | null>(
    null,
  );
  const [policyRevision, setPolicyRevision] = useState<number | null>(null);
  const [savedPolicy, setSavedPolicy] = useState<ApprovalPolicyConfigurationV2Type>(
    DEFAULT_APPROVAL_POLICY_V2,
  );
  const [draftPolicy, setDraftPolicy] = useState<ApprovalPolicyConfigurationV2Type>(
    DEFAULT_APPROVAL_POLICY_V2,
  );
  const [emergencyPause, setEmergencyPause] = useState<EmergencyPauseState>({
    paused: false,
    emergencyPausedAt: null,
    emergencyPausedBy: null,
  });
  const [catalog, setCatalog] = useState<ApprovalPolicyCatalogResultType>({
    actions: [],
    installedExternalTools: [],
    managedAgents: [],
    approverCounts: { owners: 1, eligibleEditors: 0 },
  });
  const [customModules, setCustomModules] = useState<CustomModuleSummary[]>([]);
  const [history, setHistory] = useState<
    Array<ReturnType<typeof ConfigurationRevision.parse>>
  >([]);
  const [historyNextBefore, setHistoryNextBefore] = useState<number | null>(
    null,
  );
  const [historyLoading, setHistoryLoading] = useState(false);

  // Extra Check modal editor
  const [editingRuleIndex, setEditingRuleIndex] = useState<number | "new" | null>(
    null,
  );
  const [ruleDraft, setRuleDraft] = useState<ExtraCheckDraft>(() =>
    emptyExtraCheckDraft(),
  );
  const [ruleFormError, setRuleFormError] = useState("");
  const [customModuleInput, setCustomModuleInput] = useState("");
  const ruleDialog = useRef<HTMLDialogElement>(null);

  // Effective Policy Explorer
  const [explorerQuery, setExplorerQuery] = useState("");
  const [explorerCallerKind, setExplorerCallerKind] =
    useState<RequesterKind>("agent");
  const [explorerAgentId, setExplorerAgentId] = useState("");
  const [explorerLimit, setExplorerLimit] = useState(EXPLORER_PAGE_SIZE);
  const [explorerSimResults, setExplorerSimResults] = useState<
    Record<
      string,
      | { status: "ok"; result: SimulateApprovalPolicyResult }
      | { status: "error"; message: string }
    >
  >({});

  // Simulator
  const [simForm, setSimForm] = useState<SimulateFormState>({
    action: "",
    requesterKind: "agent",
    agentId: "",
    automationRuleId: "",
    scheduleId: "",
    personalTokenId: "",
    externalToolKey: "",
    amountMinor: "",
    currency: "",
    recipientCount: "",
    customModuleId: "",
  });
  const [simBusy, setSimBusy] = useState(false);
  const [simError, setSimError] = useState("");
  const [simResult, setSimResult] =
    useState<SimulateApprovalPolicyResult | null>(null);

  const loadEpoch = useRef(0);

  const isOwner =
    callerRole !== null
      ? callerRole === "owner" && canPublishPermission
      : canPublishPermission;

  const isDirty = useMemo(
    () => JSON.stringify(draftPolicy) !== JSON.stringify(savedPolicy),
    [draftPolicy, savedPolicy],
  );

  const approverWarnings = useMemo(
    () =>
      computeApproverWarnings(catalog.approverCounts, draftPolicy.extraChecks),
    [catalog.approverCounts, draftPolicy.extraChecks],
  );

  const moduleOptions = useMemo(
    () => collectModuleOptions(catalog.actions, customModules),
    [catalog.actions, customModules],
  );

  const governableActions = useMemo(
    () =>
      catalog.actions.filter(
        (action) => action.mutation && !action.governanceExcluded,
      ),
    [catalog.actions],
  );

  async function loadAll() {
    const token = ++loadEpoch.current;
    setLoading(true);
    setLoadError("");
    try {
      const [policyRaw, catalogRaw, historyRaw, customRaw, whoamiRaw] =
        await Promise.all([
          actions.execute("workspace.approval.policy.get", {}),
          actions.execute("workspace.approval.policy.catalog", {}),
          actions.execute("workspace.approval.policy.history", { limit: 25 }),
          canReadCustomModules
            ? actions
                .execute("workspace.customModule.list", {
                  includeDisabled: true,
                })
                .catch(() => [])
            : Promise.resolve([]),
          canReadMembers
            ? actions
                .execute("workspace.member.whoami", {})
                .catch(() => null)
            : Promise.resolve(null),
        ]);
      if (token !== loadEpoch.current) return;

      const parsedPolicy = ApprovalPolicyState.parse(policyRaw);
      const parsedCatalog = ApprovalPolicyCatalogResult.parse(catalogRaw);
      const parsedHistory = ApprovalPolicyHistoryPage.parse(historyRaw);
      const parsedCustom = CustomModuleSummary.array().safeParse(customRaw);
      const roleVal =
        whoamiRaw &&
        typeof whoamiRaw === "object" &&
        "role" in whoamiRaw &&
        (whoamiRaw.role === "owner" ||
          whoamiRaw.role === "editor" ||
          whoamiRaw.role === "viewer")
          ? whoamiRaw.role
          : null;

      // Phase 1 invariant: never surface or carry trustGrants in Phase 1 UI.
      const cleanContent: ApprovalPolicyConfigurationV2Type = {
        ...parsedPolicy.content,
        trustGrants: [],
      };

      setCallerRole(roleVal);
      setPolicyRevision(parsedPolicy.revision);
      setSavedPolicy(cleanContent);
      setDraftPolicy(cleanContent);
      setEmergencyPause(
        parsedPolicy.emergencyPause ?? {
          paused: false,
          emergencyPausedAt: null,
          emergencyPausedBy: null,
        },
      );
      setCatalog(parsedCatalog);
      if (parsedCustom.success) {
        setCustomModules(parsedCustom.data);
      }
      setHistory(parsedHistory.revisions);
      setHistoryNextBefore(parsedHistory.nextBefore);
      setExplorerSimResults({});
      setSimForm((prev) => ({
        ...prev,
        action:
          prev.action ||
          parsedCatalog.actions.find((a) => a.mutation && !a.governanceExcluded)
            ?.name ||
          parsedCatalog.actions[0]?.name ||
          "",
        agentId: prev.agentId || parsedCatalog.managedAgents[0]?.agentId || "",
      }));
      setExplorerAgentId(
        (prev) => prev || parsedCatalog.managedAgents[0]?.agentId || "",
      );
    } catch (cause) {
      if (token !== loadEpoch.current) return;
      setLoadError(errorText(cause));
    } finally {
      if (token === loadEpoch.current) setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
    return () => {
      loadEpoch.current += 1;
    };
  }, [actions]);

  useEffect(() => {
    const dialog = ruleDialog.current;
    if (!dialog) return;
    if (editingRuleIndex !== null && !dialog.open) dialog.showModal();
    else if (editingRuleIndex === null && dialog.open) dialog.close();
  }, [editingRuleIndex]);

  const explorerRows = useMemo<ExplorerRow[]>(() => {
    const q = explorerQuery.trim().toLowerCase();
    const rows: ExplorerRow[] = [];
    for (const action of governableActions) {
      if (
        q &&
        !action.name.toLowerCase().includes(q) &&
        !action.plugin.toLowerCase().includes(q) &&
        !action.description.toLowerCase().includes(q)
      ) {
        continue;
      }
      rows.push({
        kind: "action",
        key: `action:${action.name}`,
        name: action.name,
        subtitle: action.plugin,
        riskTier: action.riskTier,
        categories: action.governanceCategories,
        actionName: action.name,
      });
    }
    for (const tool of catalog.installedExternalTools) {
      if (
        q &&
        !tool.toolName.toLowerCase().includes(q) &&
        !tool.appSlug.toLowerCase().includes(q) &&
        !tool.appName.toLowerCase().includes(q) &&
        !tool.canonicalName.toLowerCase().includes(q)
      ) {
        continue;
      }
      rows.push({
        kind: "external_tool",
        key: `tool:${tool.appId}:${tool.toolName}`,
        name: `${tool.appSlug} · ${tool.toolName}`,
        subtitle: `${tool.appName} (${tool.source.toUpperCase()})`,
        riskTier: tool.riskTier,
        categories: [],
        actionName: "workspace.externalTool.invoke",
        externalTool: { appSlug: tool.appSlug, toolName: tool.toolName },
        requiresReconfirmation: tool.requiresReconfirmation,
      });
    }
    return rows;
  }, [governableActions, catalog.installedExternalTools, explorerQuery]);

  const visibleExplorerRows = useMemo(
    () => explorerRows.slice(0, explorerLimit),
    [explorerRows, explorerLimit],
  );

  // Back the Effective Policy Explorer with live `workspace.approval.policy.simulate` calls.
  useEffect(() => {
    if (loading || visibleExplorerRows.length === 0) return;
    let active = true;
    const callerKey = `${policyRevision ?? "none"}:${emergencyPause.paused ? 1 : 0}:${explorerCallerKind}:${explorerAgentId}`;
    const pendingRows = visibleExplorerRows.filter(
      (row) => !explorerSimResults[`${callerKey}:${row.key}`],
    );
    if (pendingRows.length === 0) return;

    const queue = [...pendingRows];
    const workerCount = Math.min(4, queue.length);

    async function runWorker() {
      while (active && queue.length > 0) {
        const row = queue.shift();
        if (!row) break;
        const cacheKey = `${callerKey}:${row.key}`;
        try {
          const raw = await actions.execute("workspace.approval.policy.simulate", {
            action: row.actionName,
            requesterKind: explorerCallerKind,
            ...(explorerCallerKind === "agent" && explorerAgentId
              ? { agentId: explorerAgentId }
              : {}),
            ...(row.externalTool ? { externalTool: row.externalTool } : {}),
          });
          if (!active) return;
          const parsed = SimulateApprovalPolicyResult.parse(raw);
          setExplorerSimResults((prev) => ({
            ...prev,
            [cacheKey]: { status: "ok", result: parsed },
          }));
        } catch (cause) {
          if (!active) return;
          setExplorerSimResults((prev) => ({
            ...prev,
            [cacheKey]: { status: "error", message: errorText(cause) },
          }));
        }
      }
    }

    void Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return () => {
      active = false;
    };
  }, [
    actions,
    loading,
    visibleExplorerRows,
    explorerCallerKind,
    explorerAgentId,
    policyRevision,
    emergencyPause.paused,
  ]);

  async function toggleEmergencyPause() {
    if (!isOwner || !canManageApproval || busy) return;
    const nextPaused = !emergencyPause.paused;
    if (
      confirm &&
      !(await confirm({
        title: nextPaused
          ? "Enable Emergency Pause?"
          : "Clear Emergency Pause?",
        message: nextPaused
          ? "All autonomous and delegated agent, Personal AI, and automation mutations will be blocked immediately until an owner clears the pause."
          : "Delegated and autonomous mutations will resume under your active approval policy.",
        confirmLabel: nextPaused ? "Enable Emergency Pause" : "Clear pause",
        ...(nextPaused ? { tone: "danger" as const } : {}),
      }))
    ) {
      return;
    }
    setBusy(true);
    setNotice("");
    setActionError("");
    try {
      const updated = EmergencyPauseState.parse(
        await actions.execute(
          "workspace.approval.emergencyPause.set",
          { paused: nextPaused },
          crypto.randomUUID(),
        ),
      );
      setEmergencyPause(updated);
      setExplorerSimResults({});
      setNotice(
        updated.paused
          ? "Emergency Pause enabled. Autonomous and delegated mutations are blocked."
          : "Emergency Pause cleared.",
      );
      onChanged?.();
    } catch (cause) {
      setActionError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function publishPolicy() {
    if (!isOwner || busy) return;
    setBusy(true);
    setNotice("");
    setActionError("");
    try {
      const payloadContent: ApprovalPolicyConfigurationV2Type = {
        ...draftPolicy,
        schemaVersion: 2,
        trustGrants: [],
      };
      const rev = ConfigurationRevision.parse(
        await actions.execute(
          "workspace.approval.policy.publish",
          {
            content: payloadContent,
            expectedRevision: policyRevision,
          },
          crypto.randomUUID(),
        ),
      );
      setNotice(`Published approval policy revision v${rev.revision}.`);
      await loadAll();
      onChanged?.();
    } catch (cause) {
      setActionError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function revertToRevision(targetRevision: number) {
    if (!isOwner || busy) return;
    if (
      confirm &&
      !(await confirm({
        title: `Revert policy to v${targetRevision}?`,
        message:
          "This publishes a new policy revision with the guardrails and extra checks from that revision. Reverting policy configuration never clears an active Emergency Pause.",
        confirmLabel: `Revert to v${targetRevision}`,
        tone: "danger",
      }))
    ) {
      return;
    }
    setBusy(true);
    setNotice("");
    setActionError("");
    try {
      const rev = ConfigurationRevision.parse(
        await actions.execute(
          "workspace.approval.policy.revert",
          {
            targetRevision,
            expectedRevision: policyRevision,
          },
          crypto.randomUUID(),
        ),
      );
      setNotice(
        `Reverted policy to v${targetRevision} (published as v${rev.revision}). Active Emergency Pause state was preserved.`,
      );
      await loadAll();
      onChanged?.();
    } catch (cause) {
      setActionError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function loadMoreHistory() {
    if (!historyNextBefore || historyLoading) return;
    setHistoryLoading(true);
    try {
      const page = ApprovalPolicyHistoryPage.parse(
        await actions.execute("workspace.approval.policy.history", {
          limit: 25,
          before: historyNextBefore,
        }),
      );
      setHistory((prev) => [...prev, ...page.revisions]);
      setHistoryNextBefore(page.nextBefore);
    } catch (cause) {
      setActionError(errorText(cause));
    } finally {
      setHistoryLoading(false);
    }
  }

  function openNewRule() {
    setRuleFormError("");
    setCustomModuleInput("");
    setRuleDraft(emptyExtraCheckDraft());
    setEditingRuleIndex("new");
  }

  function openEditRule(index: number) {
    const rule = draftPolicy.extraChecks[index];
    if (!rule) return;
    setRuleFormError("");
    setCustomModuleInput("");
    setRuleDraft(extraCheckToDraft(rule));
    setEditingRuleIndex(index);
  }

  function saveRuleDraft(event: FormEvent) {
    event.preventDefault();
    const built = buildExtraCheckRuleFromDraft(ruleDraft);
    if (!built.ok) {
      setRuleFormError(built.error);
      return;
    }
    setDraftPolicy((prev) => {
      const next = [...prev.extraChecks];
      if (editingRuleIndex === "new") {
        if (next.some((r) => r.id === built.rule.id)) {
          setRuleFormError(`Rule ID "${built.rule.id}" already exists.`);
          return prev;
        }
        next.push(built.rule);
      } else if (typeof editingRuleIndex === "number") {
        next[editingRuleIndex] = built.rule;
      }
      return { ...prev, extraChecks: next };
    });
    setEditingRuleIndex(null);
  }

  async function runSimulator(event: FormEvent) {
    event.preventDefault();
    setSimError("");
    const built = buildSimulateInput(simForm, catalog.installedExternalTools);
    if (!built.ok) {
      setSimError(built.error);
      return;
    }
    setSimBusy(true);
    try {
      const result = SimulateApprovalPolicyResult.parse(
        await actions.execute("workspace.approval.policy.simulate", built.input),
      );
      setSimResult(result);
    } catch (cause) {
      setSimError(errorText(cause));
    } finally {
      setSimBusy(false);
    }
  }

  return (
    <div className="approvals-policy">
      {loadError && (
        <p role="alert" className="notice danger">
          {loadError}
        </p>
      )}
      {notice && (
        <p role="status" className="notice success">
          {notice}
        </p>
      )}
      {actionError && (
        <p role="alert" className="notice danger">
          {actionError}
        </p>
      )}

      {emergencyPause.paused && (
        <div
          className="notice danger approvals-policy-emergency-banner"
          role="alert"
        >
          <Warning size={18} aria-hidden />
          <div>
            <strong>Workspace Emergency Pause is active</strong>
            <p>
              All delegated and autonomous agent, Personal AI, and automation
              mutations are blocked.
              {emergencyPause.emergencyPausedAt
                ? ` Paused ${formatDateTime(emergencyPause.emergencyPausedAt)}`
                : ""}
              {emergencyPause.emergencyPausedBy
                ? ` by ${emergencyPause.emergencyPausedBy}.`
                : "."}
            </p>
          </div>
          {isOwner && canManageApproval && (
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void toggleEmergencyPause()}
            >
              Clear Emergency Pause
            </button>
          )}
        </div>
      )}

      {(approverWarnings.noApprovers ||
        approverWarnings.missingOwnerForOwnerOnly) && (
        <div className="notice warn" role="alert">
          <Warning size={18} aria-hidden />
          <div>
            {approverWarnings.noApprovers && (
              <p>
                <strong>No eligible approvers found:</strong>{" "}
                <code>approverCounts</code> has 0 owners and 0 eligible editors.
                Pending requests cannot be resolved until an owner or eligible
                approver is present.
              </p>
            )}
            {approverWarnings.missingOwnerForOwnerOnly && (
              <p>
                <strong>Zero owners for owner-only rules:</strong>{" "}
                <code>approverCounts.owners</code> is 0, so owner-only extra
                checks ({approverWarnings.ownerOnlyRuleNames.join(", ")}) cannot
                be approved.
              </p>
            )}
          </div>
        </div>
      )}

      <div className="notice approvals-policy-floor-banner" role="note">
        <Lock size={18} aria-hidden />
        <div>
          <strong>Locked Security Floor (always enforced, read-only)</strong>
          <p>
            Workspace policy can only add extra checks; it never relaxes{" "}
            <code>admin</code> risk-tier mutations, non-grant{" "}
            <code>alwaysRequireAgentApproval</code> gates, MCP external-tool
            schema-drift reconfirmation, or the Personal AI and Automations
            confirmation floor.
          </p>
        </div>
      </div>

      <section
        className="module-section"
        aria-labelledby="policy-emergency-heading"
      >
        <div className="module-section-heading">
          <div>
            <h2 id="policy-emergency-heading">Emergency Pause &amp; Approvers</h2>
            <p>
              Immediately halt autonomous and delegated mutations without
              changing your saved policy configuration.
            </p>
          </div>
          <div className="toolbar-actions">
            <span className="badge">
              {catalog.approverCounts.owners}{" "}
              {catalog.approverCounts.owners === 1 ? "owner" : "owners"}
            </span>
            <span className="badge">
              {catalog.approverCounts.eligibleEditors} eligible{" "}
              {catalog.approverCounts.eligibleEditors === 1
                ? "editor"
                : "editors"}
            </span>
            {isOwner && canManageApproval ? (
              <button
                type="button"
                className={emergencyPause.paused ? "quiet" : "danger"}
                disabled={loading || busy}
                onClick={() => void toggleEmergencyPause()}
              >
                {emergencyPause.paused
                  ? "Clear Emergency Pause"
                  : "Enable Emergency Pause"}
              </button>
            ) : (
              <span className="badge">Owner only</span>
            )}
          </div>
        </div>
      </section>

      <section
        className="module-section"
        aria-labelledby="policy-guardrails-heading"
      >
        <div className="module-section-heading">
          <div>
            <h2 id="policy-guardrails-heading">
              Workspace Guardrails{" "}
              {policyRevision !== null && (
                <span className="badge">v{policyRevision}</span>
              )}
            </h2>
            <p>
              Workspace-wide safety defaults. Only workspace owners can publish
              changes.
            </p>
          </div>
          {isOwner && (
            <div className="toolbar-actions">
              {isDirty && (
                <button
                  type="button"
                  className="quiet"
                  disabled={busy}
                  onClick={() => setDraftPolicy(savedPolicy)}
                >
                  Discard edits
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={loading || busy || !isDirty}
                onClick={() => void publishPolicy()}
              >
                {busy ? "Publishing…" : "Publish policy"}
              </button>
            </div>
          )}
        </div>

        <fieldset
          className="record-fields approvals-policy-card"
          disabled={loading || busy || !isOwner}
        >
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draftPolicy.humanConfirmationForAiSends}
              onChange={(event) =>
                setDraftPolicy((prev) => ({
                  ...prev,
                  humanConfirmationForAiSends: event.target.checked,
                }))
              }
            />
            <span>
              <strong>Human confirmation for AI sends</strong> — require human
              approval whenever an agent, automation, or Personal AI sends
              external messages.
            </span>
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draftPolicy.fourEyesApproval}
              onChange={(event) =>
                setDraftPolicy((prev) => ({
                  ...prev,
                  fourEyesApproval: event.target.checked,
                }))
              }
            />
            <span>
              <strong>Four-Eyes approval</strong> — prevent the responsible
              requester from approving their own request.
            </span>
          </label>
        </fieldset>
      </section>

      <section
        className="module-section"
        aria-labelledby="policy-extra-checks-heading"
      >
        <div className="module-section-heading">
          <div>
            <h2 id="policy-extra-checks-heading">
              Extra Checks{" "}
              <span className="count">{draftPolicy.extraChecks.length}</span>
            </h2>
            <p>
              Additive rules that require approval, restrict approvers to owners,
              enforce four-eyes, or block matching mutations.
            </p>
          </div>
          {isOwner && (
            <button
              type="button"
              className="quiet"
              disabled={loading || busy}
              onClick={openNewRule}
            >
              <Plus size={14} aria-hidden />
              Add extra check
            </button>
          )}
        </div>

        {draftPolicy.extraChecks.length === 0 ? (
          <p className="module-empty">
            No extra check rules configured. Workspace guardrails, agent
            autonomy, and the locked security floor still apply.
          </p>
        ) : (
          <div className="approvals-policy-rules">
            {draftPolicy.extraChecks.map((rule, index) => (
              <article key={rule.id} className="approvals-policy-rule-card">
                <div className="approvals-policy-rule-head">
                  <div>
                    <strong>{rule.name}</strong>{" "}
                    <code>{rule.id}</code>{" "}
                    <span
                      className={`badge${rule.effect === "block" ? " danger" : " warn"}`}
                    >
                      {rule.effect === "block" ? "Block" : "Require approval"}
                    </span>{" "}
                    {!rule.enabled && <span className="badge">Disabled</span>}
                    {rule.approverEligibility === "owner_only" && (
                      <span className="badge warn">Owner only</span>
                    )}
                    {rule.requireFourEyes && (
                      <span className="badge">Four-eyes</span>
                    )}
                    {rule.expiresAfterHours !== undefined && (
                      <span className="badge">
                        Expires in {rule.expiresAfterHours}h
                      </span>
                    )}
                  </div>
                  {isOwner && (
                    <div className="toolbar-actions">
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          disabled={busy}
                          onChange={(event) =>
                            setDraftPolicy((prev) => ({
                              ...prev,
                              extraChecks: prev.extraChecks.map((item, i) =>
                                i === index
                                  ? { ...item, enabled: event.target.checked }
                                  : item,
                              ),
                            }))
                          }
                        />
                        <span>Enabled</span>
                      </label>
                      <button
                        type="button"
                        className="quiet"
                        disabled={busy}
                        onClick={() => openEditRule(index)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="quiet danger"
                        disabled={busy}
                        aria-label={`Remove ${rule.name}`}
                        onClick={() =>
                          setDraftPolicy((prev) => ({
                            ...prev,
                            extraChecks: prev.extraChecks.filter(
                              (_, i) => i !== index,
                            ),
                          }))
                        }
                      >
                        <Trash size={14} aria-hidden />
                        Remove
                      </button>
                    </div>
                  )}
                </div>
                <p className="record-caption">{formatExtraCheckSummary(rule)}</p>
              </article>
            ))}
          </div>
        )}
        {isOwner && isDirty && (
          <div className="approvals-policy-dirty-bar" role="status">
            <span>You have unpublished changes to your approval policy.</span>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void publishPolicy()}
            >
              {busy ? "Publishing…" : "Publish policy"}
            </button>
          </div>
        )}
      </section>

      <section
        className="module-section"
        aria-labelledby="policy-explorer-heading"
      >
        <div className="module-section-heading">
          <div>
            <h2 id="policy-explorer-heading">Effective Policy Explorer</h2>
            <p>
              Read-only view of how your published policy evaluates each
              governable action and installed external tool. Edit agent autonomy
              in{" "}
              <a className="text-link" href="/agents?tab=registered">
                Agents
              </a>{" "}
              or external tool defaults in{" "}
              <a className="text-link" href="/catalog">
                Catalog
              </a>
              .
            </p>
          </div>
        </div>

        <div className="approvals-policy-explorer-controls">
          <label className="search">
            <MagnifyingGlass size={14} aria-hidden />
            <input
              type="search"
              aria-label="Search actions or external tools"
              placeholder="Search actions or external tools…"
              value={explorerQuery}
              onChange={(event) => {
                setExplorerQuery(event.target.value);
                setExplorerLimit(EXPLORER_PAGE_SIZE);
              }}
            />
          </label>
          <select
            aria-label="Explorer caller kind"
            className="quiet"
            value={explorerCallerKind}
            onChange={(event) =>
              setExplorerCallerKind(event.target.value as RequesterKind)
            }
          >
            {REQUESTER_KIND_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                Caller: {opt.label}
              </option>
            ))}
          </select>
          {explorerCallerKind === "agent" && catalog.managedAgents.length > 0 && (
            <select
              aria-label="Explorer agent"
              className="quiet"
              value={explorerAgentId}
              onChange={(event) => setExplorerAgentId(event.target.value)}
            >
              <option value="">Default agent autonomy</option>
              {catalog.managedAgents.map((agent) => (
                <option key={agent.agentId} value={agent.agentId}>
                  {agent.name ? `${agent.name} (${agent.agentId})` : agent.agentId}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="table-scroll">
          <table
            className="list-table approvals-policy-explorer-table"
            aria-label="Effective policy explorer"
          >
            <thead>
              <tr>
                <th>Action or tool</th>
                <th>Risk</th>
                <th>Effective outcome</th>
                <th>Deciding layer</th>
                <th>Configure</th>
              </tr>
            </thead>
            <tbody>
              {visibleExplorerRows.map((row) => {
                const callerKey = `${policyRevision ?? "none"}:${emergencyPause.paused ? 1 : 0}:${explorerCallerKind}:${explorerAgentId}`;
                const simEntry = explorerSimResults[`${callerKey}:${row.key}`];
                const decision =
                  simEntry?.status === "ok" ? simEntry.result.decision : null;
                return (
                  <tr key={row.key}>
                    <td>
                      <div className="approvals-mono">{row.name}</div>
                      <small className="record-caption">
                        {row.subtitle}
                        {row.categories.length > 0
                          ? ` · ${row.categories.map((c) => GOVERNANCE_CATEGORY_LABELS[c]).join(", ")}`
                          : ""}
                      </small>
                    </td>
                    <td>
                      <span
                        className={`badge${row.riskTier === "admin" || row.riskTier === "external_effect" ? " warn" : ""}`}
                      >
                        {RISK_LABELS[row.riskTier]}
                      </span>
                    </td>
                    <td>
                      {decision ? (
                        <span className={`badge${OUTCOME_TONE[decision.outcome]}`}>
                          {OUTCOME_LABELS[decision.outcome]}
                        </span>
                      ) : simEntry?.status === "error" ? (
                        <span className="badge danger" title={simEntry.message}>
                          Error
                        </span>
                      ) : (
                        <span className="record-caption">Simulating…</span>
                      )}
                      {decision?.requiredApproverRole === "owner_only" && (
                        <>
                          {" "}
                          <span className="badge warn">Owner only</span>
                        </>
                      )}
                      {decision?.requireFourEyes && (
                        <>
                          {" "}
                          <span className="badge">Four-eyes</span>
                        </>
                      )}
                    </td>
                    <td>
                      {decision ? (
                        <div>
                          <span className="badge">
                            {DECIDING_LAYER_LABELS[decision.decidingLayer]}
                          </span>
                          {decision.matchedExtraCheckIds.length > 0 && (
                            <div className="record-caption">
                              Rules: {decision.matchedExtraCheckIds.join(", ")}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="record-caption">—</span>
                      )}
                    </td>
                    <td>
                      {row.kind === "external_tool" ? (
                        <a className="text-link" href="/catalog">
                          Catalog
                        </a>
                      ) : explorerCallerKind === "agent" ? (
                        <a className="text-link" href="/agents?tab=registered">
                          Agents
                        </a>
                      ) : (
                        <span className="record-caption">Workspace policy</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {visibleExplorerRows.length === 0 && (
                <tr>
                  <td colSpan={5} className="empty-message">
                    No matching governable actions or external tools.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {explorerRows.length > explorerLimit && (
          <div className="table-footer">
            <span>
              Showing {visibleExplorerRows.length} of {explorerRows.length}
            </span>
            <button
              type="button"
              className="quiet"
              onClick={() =>
                setExplorerLimit((prev) => prev + EXPLORER_PAGE_SIZE)
              }
            >
              Show more
            </button>
          </div>
        )}
      </section>

      <section
        className="module-section"
        aria-labelledby="policy-simulator-heading"
      >
        <div className="module-section-heading">
          <div>
            <h2 id="policy-simulator-heading">Policy Simulator</h2>
            <p>
              Test how the currently published policy evaluates a specific
              action, external tool, caller, and context facts.
            </p>
          </div>
        </div>

        <form
          className="approvals-policy-card"
          onSubmit={(event) => void runSimulator(event)}
        >
          <fieldset className="record-fields" disabled={simBusy || loading}>
            <div className="record-field-pair">
              <label>
                Action
                <select
                  value={simForm.action}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      action: event.target.value,
                    }))
                  }
                >
                  <option value="">Select an action…</option>
                  {catalog.actions.map((action) => (
                    <option key={action.name} value={action.name}>
                      {action.name} ({RISK_LABELS[action.riskTier]})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Caller kind
                <select
                  value={simForm.requesterKind}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      requesterKind: event.target.value as RequesterKind,
                    }))
                  }
                >
                  {REQUESTER_KIND_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="record-field-pair">
              {simForm.requesterKind === "agent" && (
                <label>
                  Agent
                  <select
                    value={simForm.agentId}
                    onChange={(event) =>
                      setSimForm((prev) => ({
                        ...prev,
                        agentId: event.target.value,
                      }))
                    }
                  >
                    <option value="">Simulated default agent</option>
                    {catalog.managedAgents.map((agent) => (
                      <option key={agent.agentId} value={agent.agentId}>
                        {agent.name
                          ? `${agent.name} (${agent.agentId})`
                          : agent.agentId}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {simForm.requesterKind === "automation" && (
                <label>
                  Automation rule ID (optional)
                  <input
                    type="text"
                    value={simForm.automationRuleId}
                    placeholder="rule-id"
                    onChange={(event) =>
                      setSimForm((prev) => ({
                        ...prev,
                        automationRuleId: event.target.value,
                      }))
                    }
                  />
                </label>
              )}
              {simForm.requesterKind === "personal_ai" && (
                <label>
                  Personal AI token ID (optional)
                  <input
                    type="text"
                    value={simForm.personalTokenId}
                    placeholder="token-id"
                    onChange={(event) =>
                      setSimForm((prev) => ({
                        ...prev,
                        personalTokenId: event.target.value,
                      }))
                    }
                  />
                </label>
              )}
              <label>
                Installed external tool (optional)
                <select
                  value={simForm.externalToolKey}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      externalToolKey: event.target.value,
                    }))
                  }
                >
                  <option value="">None</option>
                  {catalog.installedExternalTools.map((tool) => (
                    <option
                      key={`${tool.appId}:${tool.toolName}`}
                      value={`${tool.appId}:${tool.toolName}`}
                    >
                      {tool.appSlug} · {tool.toolName}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="record-field-pair">
              <label>
                Amount (minor units, optional)
                <input
                  type="number"
                  min={0}
                  step={1}
                  placeholder="e.g. 50000"
                  value={simForm.amountMinor}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      amountMinor: event.target.value,
                    }))
                  }
                />
              </label>
              <label>
                Currency (optional)
                <input
                  type="text"
                  maxLength={8}
                  placeholder="USD"
                  value={simForm.currency}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      currency: event.target.value,
                    }))
                  }
                />
              </label>
            </div>

            <div className="record-field-pair">
              <label>
                Recipient count (optional)
                <input
                  type="number"
                  min={0}
                  step={1}
                  placeholder="e.g. 25"
                  value={simForm.recipientCount}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      recipientCount: event.target.value,
                    }))
                  }
                />
              </label>
              <label>
                Custom module ID (optional)
                <input
                  type="text"
                  placeholder="custom-module-id"
                  value={simForm.customModuleId}
                  onChange={(event) =>
                    setSimForm((prev) => ({
                      ...prev,
                      customModuleId: event.target.value,
                    }))
                  }
                />
              </label>
            </div>
          </fieldset>

          {simError && (
            <p role="alert" className="notice danger">
              {simError}
            </p>
          )}

          <div className="approvals-policy-sim-actions">
            <button
              type="submit"
              className="primary"
              disabled={simBusy || loading}
            >
              <Play size={14} aria-hidden />
              {simBusy ? "Simulating…" : "Run simulation"}
            </button>
          </div>
        </form>

        {simResult && (
          <div
            className="approvals-policy-sim-result"
            aria-label="Simulation result"
          >
            <div className="approvals-policy-rule-head">
              <div>
                <ShieldCheck size={16} aria-hidden />{" "}
                <strong>Decision trace</strong>{" "}
                <span
                  className={`badge${OUTCOME_TONE[simResult.decision.outcome]}`}
                >
                  {OUTCOME_LABELS[simResult.decision.outcome]}
                </span>{" "}
                <span className="badge">
                  {DECIDING_LAYER_LABELS[simResult.decision.decidingLayer]}
                </span>
              </div>
              <span className="badge">
                {simResult.eligibleApproversCount} eligible{" "}
                {simResult.eligibleApproversCount === 1
                  ? "approver"
                  : "approvers"}
              </span>
            </div>
            <p className="record-caption">
              {DECIDING_LAYER_DESCRIPTIONS[simResult.decision.decidingLayer]}
            </p>
            <dl className="record-properties">
              <dt>Deciding layer</dt>
              <dd>
                <code>{simResult.decision.decidingLayer}</code>
              </dd>
              <dt>Approver role</dt>
              <dd>
                <code>{simResult.decision.requiredApproverRole}</code>
              </dd>
              <dt>Four-eyes</dt>
              <dd>{simResult.decision.requireFourEyes ? "Required" : "No"}</dd>
              <dt>Your role</dt>
              <dd>{simResult.effectiveRole}</dd>
              {simResult.decision.matchedExtraCheckIds.length > 0 && (
                <>
                  <dt>Matched checks</dt>
                  <dd>
                    <code>
                      {simResult.decision.matchedExtraCheckIds.join(", ")}
                    </code>
                  </dd>
                </>
              )}
              {simResult.decision.expiresAfterHours != null && (
                <>
                  <dt>Expires after</dt>
                  <dd>{simResult.decision.expiresAfterHours} hours</dd>
                </>
              )}
              {simResult.decision.blockedReason && (
                <>
                  <dt>Blocked reason</dt>
                  <dd>{simResult.decision.blockedReason}</dd>
                </>
              )}
              {Object.keys(simResult.decision.factsSnapshot).length > 0 && (
                <>
                  <dt>Facts snapshot</dt>
                  <dd>
                    <pre tabIndex={0}>
                      {JSON.stringify(
                        simResult.decision.factsSnapshot,
                        null,
                        2,
                      )}
                    </pre>
                  </dd>
                </>
              )}
            </dl>
          </div>
        )}
      </section>

      <section
        className="module-section"
        aria-labelledby="policy-history-heading"
      >
        <div className="module-section-heading">
          <div>
            <h2 id="policy-history-heading">Policy History &amp; Revert</h2>
            <p>
              Immutable policy revisions. Reverting configuration restores
              guardrails and extra checks from that revision and never clears an
              active Emergency Pause.
            </p>
          </div>
        </div>

        {history.length === 0 ? (
          <p className="module-empty">
            No published revisions yet. Workspace defaults are active.
          </p>
        ) : (
          <div className="table-scroll">
            <table className="list-table" aria-label="Approval policy history">
              <thead>
                <tr>
                  <th>Revision</th>
                  <th>Summary</th>
                  <th>Published</th>
                  <th>Author</th>
                  {isOwner && <th className="actions-col">Action</th>}
                </tr>
              </thead>
              <tbody>
                {history.map((rev) => (
                  <tr key={rev.id}>
                    <td>
                      <code>v{rev.revision}</code>{" "}
                      {rev.revision === policyRevision && (
                        <span className="badge accent">Current</span>
                      )}
                    </td>
                    <td>{revisionSummary(rev.content)}</td>
                    <td>
                      <time dateTime={rev.createdAt}>
                        {formatDateTime(rev.createdAt)}
                      </time>
                    </td>
                    <td>
                      <code>{rev.actor.id}</code>
                    </td>
                    {isOwner && (
                      <td className="actions-col">
                        <button
                          type="button"
                          className="quiet"
                          disabled={busy || rev.revision === policyRevision}
                          onClick={() => void revertToRevision(rev.revision)}
                        >
                          Revert to v{rev.revision}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {historyNextBefore && (
          <div className="table-footer">
            <span />
            <button
              type="button"
              className="quiet"
              disabled={historyLoading}
              onClick={() => void loadMoreHistory()}
            >
              {historyLoading ? "Loading…" : "Load older revisions"}
            </button>
          </div>
        )}
      </section>

      <Dialog
        ref={ruleDialog}
        aria-label={
          editingRuleIndex === "new" ? "Add extra check" : "Edit extra check"
        }
        onClose={() => setEditingRuleIndex(null)}
      >
        {editingRuleIndex !== null && (
          <form onSubmit={saveRuleDraft}>
            <h2>
              {editingRuleIndex === "new"
                ? "Add extra check rule"
                : "Edit extra check rule"}
            </h2>
            <fieldset className="record-fields">
              <div className="record-field-pair">
                <label>
                  Rule name
                  <input
                    required
                    maxLength={120}
                    placeholder="e.g. Owner approval for high-value invoices"
                    value={ruleDraft.name}
                    onChange={(event) =>
                      setRuleDraft((prev) => ({
                        ...prev,
                        name: event.target.value,
                      }))
                    }
                  />
                </label>
                <label>
                  Rule ID
                  <input
                    required
                    maxLength={80}
                    disabled={editingRuleIndex !== "new"}
                    value={ruleDraft.id}
                    onChange={(event) =>
                      setRuleDraft((prev) => ({
                        ...prev,
                        id: event.target.value,
                      }))
                    }
                  />
                </label>
              </div>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={ruleDraft.enabled}
                  onChange={(event) =>
                    setRuleDraft((prev) => ({
                      ...prev,
                      enabled: event.target.checked,
                    }))
                  }
                />
                <span>Rule enabled</span>
              </label>

              <fieldset>
                <legend>Governance categories (optional)</legend>
                <div className="approvals-policy-checks">
                  {GOVERNANCE_CATEGORIES.map((category) => (
                    <label key={category} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={ruleDraft.governanceCategories.includes(
                          category,
                        )}
                        onChange={() =>
                          setRuleDraft((prev) => ({
                            ...prev,
                            governanceCategories: toggleArrayItem(
                              prev.governanceCategories,
                              category,
                            ),
                          }))
                        }
                      />
                      <span>{GOVERNANCE_CATEGORY_LABELS[category]}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset>
                <legend>Modules &amp; Custom Modules (optional)</legend>
                <div className="approvals-policy-checks">
                  {moduleOptions.map((mod) => (
                    <label key={mod.id} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={ruleDraft.modules.includes(mod.id)}
                        onChange={() =>
                          setRuleDraft((prev) => ({
                            ...prev,
                            modules: toggleArrayItem(prev.modules, mod.id),
                          }))
                        }
                      />
                      <span>{mod.label}</span>
                    </label>
                  ))}
                </div>
                <div className="approvals-policy-inline-add">
                  <input
                    type="text"
                    placeholder="Add module ID or custom module ID"
                    value={customModuleInput}
                    onChange={(event) =>
                      setCustomModuleInput(event.target.value)
                    }
                  />
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => {
                      const trimmed = customModuleInput.trim();
                      if (!trimmed) return;
                      setRuleDraft((prev) => ({
                        ...prev,
                        modules: prev.modules.includes(trimmed)
                          ? prev.modules
                          : [...prev.modules, trimmed],
                      }));
                      setCustomModuleInput("");
                    }}
                  >
                    Add module
                  </button>
                </div>
              </fieldset>

              <label>
                Specific actions (optional)
                <select
                  multiple
                  size={Math.min(6, Math.max(3, governableActions.length))}
                  value={ruleDraft.actions}
                  onChange={(event) => {
                    const selected = Array.from(
                      event.target.selectedOptions,
                      (opt) => opt.value,
                    );
                    setRuleDraft((prev) => ({ ...prev, actions: selected }));
                  }}
                >
                  {governableActions.map((action) => (
                    <option key={action.name} value={action.name}>
                      {action.name}
                    </option>
                  ))}
                </select>
              </label>

              <PinnedExternalToolsFieldset
                installedExternalTools={ruleDraft.installedExternalTools}
                catalogTools={catalog.installedExternalTools}
                onChange={(next) =>
                  setRuleDraft((prev) => ({
                    ...prev,
                    installedExternalTools: next,
                  }))
                }
              />

              <fieldset>
                <legend>Caller selectors (optional)</legend>
                <div className="approvals-policy-checks">
                  {REQUESTER_KIND_OPTIONS.map((opt) => (
                    <label key={opt.value} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={ruleDraft.actorKinds.includes(opt.value)}
                        onChange={() =>
                          setRuleDraft((prev) => ({
                            ...prev,
                            actorKinds: toggleArrayItem(
                              prev.actorKinds,
                              opt.value,
                            ),
                          }))
                        }
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
                {catalog.managedAgents.length > 0 && (
                  <label>
                    Specific agent IDs (optional)
                    <select
                      multiple
                      size={Math.min(5, Math.max(2, catalog.managedAgents.length))}
                      value={ruleDraft.agentIds}
                      onChange={(event) => {
                        const selected = Array.from(
                          event.target.selectedOptions,
                          (opt) => opt.value,
                        );
                        setRuleDraft((prev) => ({
                          ...prev,
                          agentIds: selected,
                        }));
                      }}
                    >
                      {catalog.managedAgents.map((agent) => (
                        <option key={agent.agentId} value={agent.agentId}>
                          {agent.name
                            ? `${agent.name} (${agent.agentId})`
                            : agent.agentId}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <PreservedActorSelectorsNotice
                  automationRuleIds={ruleDraft.automationRuleIds}
                  scheduleIds={ruleDraft.scheduleIds}
                  personalTokenIds={ruleDraft.personalTokenIds}
                />
              </fieldset>

              <fieldset>
                <legend>Conditions (optional)</legend>
                <div className="record-field-pair">
                  <label>
                    Min amount (minor units)
                    <input
                      type="number"
                      min={0}
                      step={1}
                      placeholder="e.g. 10000"
                      value={ruleDraft.minAmountMinor}
                      onChange={(event) =>
                        setRuleDraft((prev) => ({
                          ...prev,
                          minAmountMinor: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label>
                    Currency
                    <input
                      type="text"
                      maxLength={8}
                      placeholder="USD"
                      value={ruleDraft.currency}
                      onChange={(event) =>
                        setRuleDraft((prev) => ({
                          ...prev,
                          currency: event.target.value,
                        }))
                      }
                    />
                  </label>
                </div>
                <div className="record-field-pair">
                  <label>
                    Min recipients
                    <input
                      type="number"
                      min={1}
                      step={1}
                      placeholder="e.g. 50"
                      value={ruleDraft.minRecipients}
                      onChange={(event) =>
                        setRuleDraft((prev) => ({
                          ...prev,
                          minRecipients: event.target.value,
                        }))
                      }
                    />
                  </label>
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={ruleDraft.externalSendOnly}
                      onChange={(event) =>
                        setRuleDraft((prev) => ({
                          ...prev,
                          externalSendOnly: event.target.checked,
                        }))
                      }
                    />
                    <span>External sends only</span>
                  </label>
                </div>
              </fieldset>

              <fieldset>
                <legend>Outcome</legend>
                <div className="record-field-pair">
                  <label>
                    Effect
                    <select
                      value={ruleDraft.effect}
                      onChange={(event) =>
                        setRuleDraft((prev) => ({
                          ...prev,
                          effect: event.target.value as
                            | "require_approval"
                            | "block",
                        }))
                      }
                    >
                      <option value="require_approval">Require approval</option>
                      <option value="block">Block</option>
                    </select>
                  </label>
                  {ruleDraft.effect === "require_approval" && (
                    <label>
                      Approver eligibility
                      <select
                        value={ruleDraft.approverEligibility}
                        onChange={(event) =>
                          setRuleDraft((prev) => ({
                            ...prev,
                            approverEligibility: event.target
                              .value as ApproverEligibility,
                          }))
                        }
                      >
                        <option value="any_approver">
                          Any eligible approver
                        </option>
                        <option value="owner_only">Workspace owners only</option>
                      </select>
                    </label>
                  )}
                </div>
                {ruleDraft.effect === "require_approval" && (
                  <div className="record-field-pair">
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={ruleDraft.requireFourEyes}
                        onChange={(event) =>
                          setRuleDraft((prev) => ({
                            ...prev,
                            requireFourEyes: event.target.checked,
                          }))
                        }
                      />
                      <span>Require Four-Eyes approval</span>
                    </label>
                    <label>
                      Expires after (hours, optional)
                      <input
                        type="number"
                        min={1}
                        max={720}
                        step={1}
                        placeholder="e.g. 24"
                        value={ruleDraft.expiresAfterHours}
                        onChange={(event) =>
                          setRuleDraft((prev) => ({
                            ...prev,
                            expiresAfterHours: event.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>
                )}
              </fieldset>
            </fieldset>

            {ruleFormError && (
              <p role="alert" className="notice danger">
                {ruleFormError}
              </p>
            )}

            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                onClick={() => setEditingRuleIndex(null)}
              >
                Cancel
              </button>
              <button type="submit" className="primary">
                Save rule to draft
              </button>
            </div>
          </form>
        )}
      </Dialog>
    </div>
  );
}
