import { Brain } from "@phosphor-icons/react/Brain";
import { useEffect, useRef, useState } from "react";
import type { MemoryEntry } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";

export interface InterviewQuestion {
  id: string;
  title: string;
  kind: MemoryEntry["kind"];
  prompt: string;
  helper: string;
  placeholder: string;
  tags: readonly string[];
}

export const INTERVIEW_QUESTIONS: readonly InterviewQuestion[] = [
  {
    id: "overview",
    title: "Business overview",
    kind: "fact",
    prompt: "What does your business do in 2–3 plain sentences?",
    helper:
      "Give people and agents a crisp baseline description they can reuse across emails, docs, and proposals.",
    placeholder:
      "We help regional businesses reach local audiences through curated weekly guides and community sponsorships…",
    tags: ["onboarding", "company"],
  },
  {
    id: "customers",
    title: "Target customers & problem",
    kind: "fact",
    prompt: "Who do you serve, and what problem do they pay you to solve?",
    helper:
      "Include buyer roles, company size, geography, or common triggers that make someone ready to buy.",
    placeholder:
      "Local venues, hospitality owners, and event organizers looking for predictable weekend foot traffic…",
    tags: ["onboarding", "icp"],
  },
  {
    id: "offers",
    title: "Products, offers & pricing",
    kind: "fact",
    prompt: "What are your core products, tiers, or packages and how are they priced?",
    helper:
      "Agents use this entry when drafting proposals, answering pricing questions, or qualifying deals in CRM.",
    placeholder:
      "Starter tier at $99/mo, Growth tier at $299/mo, plus a one-time onboarding package…",
    tags: ["onboarding", "pricing"],
  },
  {
    id: "voice",
    title: "Voice, tone & communication guardrails",
    kind: "playbook",
    prompt:
      "How should your team and agents communicate — and what should they never say or promise?",
    helper:
      "Capture tone preferences, off-limits claims, discount rules, or approval requirements.",
    placeholder:
      "Direct, helpful, and concise. Never promise custom timelines or unapproved discounts without owner sign-off…",
    tags: ["onboarding", "voice"],
  },
  {
    id: "priorities",
    title: "Current focus & key decisions",
    kind: "decision",
    prompt:
      "What is your #1 goal for the next 60–90 days, and what are you intentionally not doing?",
    helper:
      "Keeps projects, deals, and agent suggestions aligned with what matters right now.",
    placeholder:
      "Focus 100% on closing our first 10 paying customers; defer secondary integrations until after Q1…",
    tags: ["onboarding", "strategy"],
  },
  {
    id: "workflow",
    title: "Primary operating workflow",
    kind: "playbook",
    prompt:
      "Which repeatable workflow do you want your team and agents to run first?",
    helper:
      "Describe the steps from trigger to human approval (e.g. inbound lead triage, outreach drafting, support replies).",
    placeholder:
      "Research new leads added to CRM, draft a personalized intro email, and pause in the Approvals Inbox for review…",
    tags: ["onboarding", "operations"],
  },
];

export interface InterviewEntryDraft {
  questionId: string;
  kind: MemoryEntry["kind"];
  title: string;
  body: string;
  scopeKind: "workspace";
  tags: string[];
  sourceKind: "manual";
}

export function buildInterviewEntries(
  answers: Readonly<Record<string, string>>,
  titleOverrides: Readonly<Record<string, string>> = {},
): InterviewEntryDraft[] {
  const out: InterviewEntryDraft[] = [];
  for (const question of INTERVIEW_QUESTIONS) {
    const body = (answers[question.id] ?? "").trim();
    if (!body) continue;
    const title = (titleOverrides[question.id] ?? question.title).trim() || question.title;
    out.push({
      questionId: question.id,
      kind: question.kind,
      title,
      body,
      scopeKind: "workspace",
      tags: [...question.tags],
      sourceKind: "manual",
    });
  }
  return out;
}

const EXTERNAL_INTERVIEW_PROMPT =
  "Interview me one question at a time about our business, offerings, pricing, target customers, and operating playbooks. As we go, save each confirmed fact, decision, and playbook into OwnEverything shared memory.";

const KIND_LABELS: Record<MemoryEntry["kind"], string> = {
  fact: "Fact",
  decision: "Decision",
  playbook: "Playbook",
  learning: "Learning",
};

export function MemoryInterviewDialog({
  open,
  actions,
  Dialog = "dialog",
  onClose,
  onSaved,
}: {
  open: boolean;
  actions: ActionClient;
  Dialog?: ModulePageProps["Dialog"];
  onClose: () => void;
  onSaved: (createdCount: number) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [savedIds, setSavedIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const idempotencyKeys = useRef(new Map<string, string>());

  const isReview = step >= INTERVIEW_QUESTIONS.length;
  const current = !isReview ? INTERVIEW_QUESTIONS[step]! : null;
  const drafts = buildInterviewEntries(answers, titles);

  useEffect(() => {
    const node = dialogRef.current;
    if (!node) return;
    if (open) {
      if (!node.open && typeof node.showModal === "function") node.showModal();
    } else if (node.open) {
      node.close();
    }
  }, [open]);

  if (!open) return null;

  function resetAndClose() {
    if (saving) return;
    setStep(0);
    setAnswers({});
    setTitles({});
    setSavedIds(new Set());
    setError("");
    setCopiedPrompt(false);
    idempotencyKeys.current.clear();
    onClose();
  }

  async function saveAll() {
    if (saving || drafts.length === 0) return;
    setSaving(true);
    setError("");
    let created = 0;
    const completed = new Set(savedIds);
    try {
      for (const draft of drafts) {
        if (completed.has(draft.questionId)) continue;
        const payload = {
          kind: draft.kind,
          title: draft.title,
          body: draft.body,
          scopeKind: draft.scopeKind,
          tags: draft.tags,
          sourceKind: draft.sourceKind,
        };
        const fingerprint = `${draft.questionId}:${JSON.stringify(payload)}`;
        let key = idempotencyKeys.current.get(fingerprint);
        if (!key) {
          key = crypto.randomUUID();
          idempotencyKeys.current.set(fingerprint, key);
        }
        await actions.execute("memory.entry.create", payload, key);
        completed.add(draft.questionId);
        setSavedIds(new Set(completed));
        created += 1;
      }
      setSaving(false);
      setStep(0);
      setAnswers({});
      setTitles({});
      setSavedIds(new Set());
      idempotencyKeys.current.clear();
      onSaved(created);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Unable to save interview entries.",
      );
      setSaving(false);
    }
  }

  const progressPercent = isReview
    ? 100
    : Math.round(((step + 1) / (INTERVIEW_QUESTIONS.length + 1)) * 100);

  return (
    <Dialog
      ref={dialogRef}
      className="memory-interview-dialog"
      aria-label="Guided business memory interview"
      aria-busy={saving}
      onCancel={(event) => {
        event.preventDefault();
        resetAndClose();
      }}
    >
      <div className="memory-interview-head">
        <div>
          <p className="eyebrow">
            {isReview
              ? "Final step · Review & save"
              : `Question ${step + 1} of ${INTERVIEW_QUESTIONS.length}`}
          </p>
          <h2>
            {isReview
              ? "Review your business memory"
              : current!.title}
          </h2>
        </div>
        <span className="memory-badge">
          {drafts.length} {drafts.length === 1 ? "entry" : "entries"} ready
        </span>
      </div>

      <div className="memory-interview-progress" aria-hidden="true">
        <span style={{ width: `${progressPercent}%` }} />
      </div>

      {!isReview && current ? (
        <div className="memory-interview-step">
          <p className="memory-interview-prompt">{current.prompt}</p>
          <p className="record-caption">{current.helper}</p>
          <label className="memory-form-field">
            Your answer
            <textarea
              rows={5}
              maxLength={4000}
              placeholder={current.placeholder}
              value={answers[current.id] ?? ""}
              onChange={(event) =>
                setAnswers((prev) => ({
                  ...prev,
                  [current.id]: event.target.value,
                }))
              }
            />
          </label>
          <div className="memory-interview-meta">
            <span className={`memory-badge memory-kind-${current.kind}`}>
              Saves as {KIND_LABELS[current.kind]}
            </span>
            <span className="record-caption">
              Tags: {current.tags.map((t) => `#${t}`).join(" ")}
            </span>
          </div>
        </div>
      ) : (
        <div className="memory-interview-review">
          {drafts.length === 0 ? (
            <div className="empty-state">
              <Brain size={20} aria-hidden />
              <h3>No answers entered yet</h3>
              <p>
                Go back and answer at least one question to seed your shared
                business memory.
              </p>
            </div>
          ) : (
            <ul className="memory-interview-list">
              {drafts.map((draft) => (
                <li key={draft.questionId} className="memory-interview-item">
                  <div className="memory-interview-item-head">
                    <input
                      aria-label={`Title for ${draft.questionId}`}
                      maxLength={200}
                      value={titles[draft.questionId] ?? draft.title}
                      disabled={saving}
                      onChange={(event) =>
                        setTitles((prev) => ({
                          ...prev,
                          [draft.questionId]: event.target.value,
                        }))
                      }
                    />
                    <span className={`memory-badge memory-kind-${draft.kind}`}>
                      {KIND_LABELS[draft.kind]}
                    </span>
                  </div>
                  <p className="memory-entry-excerpt">{draft.body}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="catalog-alert">
          {error}
        </p>
      )}

      <div className="memory-interview-mcp-tip">
        <span className="record-caption">
          Prefer a live back-and-forth with your connected AI assistant?
        </span>
        <div className="memory-interview-tip-actions">
          <a href="/agents?tab=mcp" className="memory-interview-link">
            Open MCP setup
          </a>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              void navigator.clipboard?.writeText(EXTERNAL_INTERVIEW_PROMPT);
              setCopiedPrompt(true);
            }}
          >
            {copiedPrompt ? "Interview prompt copied" : "Copy MCP interview prompt"}
          </button>
        </div>
      </div>

      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={saving}
          onClick={resetAndClose}
        >
          Cancel
        </button>
        {step > 0 && (
          <button
            type="button"
            disabled={saving}
            onClick={() => setStep((s) => Math.max(0, s - 1))}
          >
            Back
          </button>
        )}
        {!isReview ? (
          <>
            <button
              type="button"
              className="quiet"
              onClick={() => setStep((s) => s + 1)}
            >
              Skip
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => setStep((s) => s + 1)}
            >
              {step === INTERVIEW_QUESTIONS.length - 1 ? "Review entries" : "Next"}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={saving || drafts.length === 0}
            onClick={() => void saveAll()}
          >
            {saving
              ? "Saving to memory…"
              : `Save ${drafts.length} ${drafts.length === 1 ? "entry" : "entries"}`}
          </button>
        )}
      </div>
    </Dialog>
  );
}
