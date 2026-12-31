const { h, svg, mount } = window.oe.ui;
const root = document.getElementById("oe-root");

const state = {
  loading: true,
  saving: false,
  statusMsg: "",
  errorMsg: "",
  checkins: [],
  projects: [],
  tasks: [],
  mood: 4,
  meditated: true,
  meditationMinutes: 15,
  workedOut: false,
  workoutNote: "",
  note: "",
  previewMode: "synthetic",
};

function localDateIso(offsetDays = 0) {
  const d = new Date(Date.now() - offsetDays * 86_400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function todayIso() {
  return localDateIso(0);
}

function moodColor(mood) {
  if (!mood) return "var(--border)";
  if (mood >= 5) return "var(--hue-green)";
  if (mood === 4) return "var(--hue-blue)";
  if (mood === 3) return "var(--hue-amber)";
  return "var(--hue-red)";
}

function computeStats(checkins) {
  const byDate = new Map();
  for (const row of checkins) {
    const data = row.data || {};
    const d = typeof data.date === "string" ? data.date.slice(0, 10) : String(row.createdAt || "").slice(0, 10);
    if (d && !byDate.has(d)) byDate.set(d, data);
  }
  const days = [];
  for (let i = 29; i >= 0; i -= 1) {
    const d = localDateIso(i);
    days.push({ date: d, data: byDate.get(d) || null });
  }
  const logged = days.filter((d) => d.data);
  const moods = logged
    .map((d) => Number(d.data.mood))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 5);
  const avgMood = moods.length
    ? (moods.reduce((a, b) => a + b, 0) / moods.length).toFixed(1)
    : "—";
  const meditatedCount = logged.filter((d) => Boolean(d.data.meditated)).length;
  const workoutCount = logged.filter((d) => Boolean(d.data.worked_out)).length;
  return { days, avgMood, meditatedCount, workoutCount };
}

function renderHeatmap(days) {
  const cell = 18;
  const gap = 4;
  const cols = 15;
  const width = cols * (cell + gap);
  const height = 2 * (cell + gap) + 4;
  const rects = days.map((entry, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const mood = entry.data ? Number(entry.data.mood) : 0;
    const title = entry.data
      ? `${entry.date}: mood ${mood || "—"}/5${entry.data.meditated ? " · meditated" : ""}${entry.data.worked_out ? " · worked out" : ""}`
      : `${entry.date}: no check-in`;
    return svg(
      "rect",
      {
        x: col * (cell + gap),
        y: row * (cell + gap),
        width: cell,
        height: cell,
        rx: 4,
        fill: moodColor(mood),
      },
      svg("title", null, title),
    );
  });
  return svg(
    "svg",
    {
      viewBox: `0 0 ${width} ${height}`,
      width: "100%",
      style: { maxWidth: `${width}px`, display: "block" },
      role: "img",
      "aria-label": "30-day mood and habit check-in heatmap",
    },
    ...rects,
  );
}

async function handleCheckinSubmit(event) {
  event.preventDefault();
  if (state.saving) return;
  state.saving = true;
  state.errorMsg = "";
  state.statusMsg = "";
  render();
  try {
    const date = todayIso();
    const res = await window.oe.action(
      "workspace.customModule.record.create",
      {
        moduleSlug: "daily-checkins",
        title: `Check-in ${date}`,
        description: state.note.trim(),
        data: {
          date,
          mood: state.mood,
          meditated: state.meditated,
          meditation_minutes: state.meditated ? Number(state.meditationMinutes) || 0 : 0,
          worked_out: state.workedOut,
          workout_note: state.workedOut ? state.workoutNote.trim() : "",
        },
      },
      { idempotencyKey: `daily-checkin-${date}-${Date.now()}` },
    );
    if (res && typeof res === "object" && res.status === "pending_approval") {
      state.statusMsg = `Check-in for ${date} is awaiting workspace approval.`;
    } else {
      state.note = "";
      state.workoutNote = "";
      state.statusMsg = `Logged check-in for ${date}.`;
      await loadData();
    }
  } catch (err) {
    state.errorMsg = err && err.message ? err.message : "Could not save check-in";
  } finally {
    state.saving = false;
    render();
  }
}

async function handleCompleteTask(task) {
  state.errorMsg = "";
  try {
    const res = await window.oe.action(
      "projects.task.update",
      {
        id: task.id,
        expectedVersion: task.version,
        status: "done",
      },
      { idempotencyKey: `complete-task-${task.id}-v${task.version}` },
    );
    if (res && typeof res === "object" && res.status === "pending_approval") {
      state.statusMsg = `Completion of "${task.title}" is awaiting workspace approval.`;
    } else {
      state.statusMsg = `Completed "${task.title}".`;
      await loadData();
    }
  } catch (err) {
    state.errorMsg = err && err.message ? err.message : "Could not update task";
    render();
  }
}

function render() {
  const { days, avgMood, meditatedCount, workoutCount } = computeStats(state.checkins);
  const projectNameById = new Map(state.projects.map((p) => [p.id, p.name]));
  const openTasks = state.tasks.filter(
    (t) => t.statusCategory !== "completed" && t.status !== "done",
  );

  mount(
    root,
    h(
      "div",
      { className: "dp-shell" },
      h(
        "div",
        { className: "dp-header" },
        h(
          "div",
          null,
          h("h1", null, "Daily Pulse"),
          h(
            "p",
            { className: "dp-subtitle" },
            state.previewMode === "synthetic"
              ? "Synthetic preview — approve this plugin to connect live Daily Check-ins and Projects."
              : "Live workspace overview across Daily Check-ins and Projects.",
          ),
        ),
        h(
          "button",
          {
            type: "button",
            onClick: () => void loadData(),
          },
          "Refresh",
        ),
      ),

      h(
        "div",
        { className: "dp-stats" },
        h(
          "div",
          { className: "dp-stat" },
          h("div", { className: "dp-stat-label" }, "30d Avg Mood"),
          h("div", { className: "dp-stat-value" }, `${avgMood} / 5`),
        ),
        h(
          "div",
          { className: "dp-stat" },
          h("div", { className: "dp-stat-label" }, "Meditations (30d)"),
          h("div", { className: "dp-stat-value" }, String(meditatedCount)),
        ),
        h(
          "div",
          { className: "dp-stat" },
          h("div", { className: "dp-stat-label" }, "Workouts (30d)"),
          h("div", { className: "dp-stat-value" }, String(workoutCount)),
        ),
        h(
          "div",
          { className: "dp-stat" },
          h("div", { className: "dp-stat-label" }, "Open Tasks"),
          h(
            "div",
            { className: "dp-stat-value" },
            state.tasks.length >= 50 ? `${openTasks.length}+` : String(openTasks.length),
          ),
        ),
      ),

      state.statusMsg ? h("p", { className: "dp-status-msg", role: "status" }, state.statusMsg) : null,
      state.errorMsg ? h("p", { className: "dp-error-msg", role: "alert" }, state.errorMsg) : null,

      h(
        "div",
        { className: "dp-grid" },
        h(
          "section",
          { className: "dp-card" },
          h(
            "div",
            { className: "dp-card-head" },
            h("h2", null, "Daily Check-in"),
            h("span", { className: "dp-task-meta" }, todayIso()),
          ),
          h(
            "div",
            { className: "dp-heatmap-wrap" },
            renderHeatmap(days),
            h(
              "div",
              { className: "dp-legend" },
              h("span", null, "Last 30 days"),
              h("span", null, "Green = 5 · Blue = 4 · Amber = 3 · Red = 1–2"),
            ),
          ),
          h(
            "form",
            { className: "dp-form", onSubmit: handleCheckinSubmit },
            h(
              "div",
              { className: "dp-row" },
              h("span", { style: { fontSize: "12px", color: "var(--muted)" } }, "Mood:"),
              h(
                "div",
                { className: "dp-mood-group", role: "group", "aria-label": "Mood rating" },
                ...[1, 2, 3, 4, 5].map((n) =>
                  h(
                    "button",
                    {
                      type: "button",
                      className: `dp-mood-btn${state.mood === n ? " selected" : ""}`,
                      "aria-pressed": state.mood === n ? "true" : "false",
                      onClick: () => {
                        state.mood = n;
                        render();
                      },
                    },
                    String(n),
                  ),
                ),
              ),
            ),
            h(
              "div",
              { className: "dp-row" },
              h(
                "label",
                { className: "dp-check" },
                h("input", {
                  type: "checkbox",
                  checked: state.meditated,
                  onChange: (e) => {
                    state.meditated = e.target.checked;
                    render();
                  },
                }),
                "Meditated",
              ),
              state.meditated
                ? h("input", {
                    type: "number",
                    min: "0",
                    max: "180",
                    value: String(state.meditationMinutes),
                    style: { width: "76px" },
                    "aria-label": "Meditation minutes",
                    onInput: (e) => {
                      state.meditationMinutes = Number(e.target.value);
                    },
                  })
                : null,
              h(
                "label",
                { className: "dp-check" },
                h("input", {
                  type: "checkbox",
                  checked: state.workedOut,
                  onChange: (e) => {
                    state.workedOut = e.target.checked;
                    render();
                  },
                }),
                "Worked out",
              ),
            ),
            state.workedOut
              ? h("input", {
                  type: "text",
                  placeholder: "Workout note (e.g. Lift 40m, Run 5k)",
                  value: state.workoutNote,
                  onInput: (e) => {
                    state.workoutNote = e.target.value;
                  },
                })
              : null,
            h("textarea", {
              rows: "2",
              placeholder: "Quick daily reflection or top intention…",
              value: state.note,
              onInput: (e) => {
                state.note = e.target.value;
              },
            }),
            h(
              "div",
              { className: "dp-row" },
              h(
                "button",
                {
                  type: "submit",
                  className: "primary",
                  disabled: state.saving,
                },
                state.saving ? "Saving…" : "Log check-in",
              ),
            ),
          ),
        ),

        h(
          "section",
          { className: "dp-card" },
          h(
            "div",
            { className: "dp-card-head" },
            h("h2", null, "Active Focus Tasks"),
            h(
              "button",
              {
                type: "button",
                onClick: () => window.oe.navigate({ module: "projects" }),
              },
              "Open Projects",
            ),
          ),
          state.loading
            ? h("p", { className: "dp-subtitle" }, "Loading tasks…")
            : openTasks.length === 0
              ? h("p", { className: "dp-subtitle" }, "All caught up — no open tasks.")
              : h(
                  "ul",
                  { className: "dp-task-list" },
                  ...openTasks.slice(0, 10).map((task) =>
                    h(
                      "li",
                      { className: "dp-task-item" },
                      h(
                        "div",
                        { className: "dp-task-main" },
                        h("span", { className: "dp-task-title" }, task.title),
                        h(
                          "span",
                          { className: "dp-task-meta" },
                          `${projectNameById.get(task.projectId) || "Project"} · ${task.status}`,
                        ),
                      ),
                      h(
                        "button",
                        {
                          type: "button",
                          onClick: () => void handleCompleteTask(task),
                        },
                        "Done",
                      ),
                    ),
                  ),
                ),
        ),
      ),
    ),
  );
}

async function loadData() {
  const ctx = await window.oe.ready;
  state.previewMode = ctx.previewMode;
  state.loading = true;
  render();
  try {
    const [checkinsRes, projectsRes, tasksRes] = await Promise.allSettled([
      window.oe.action("workspace.customModule.record.list", {
        moduleSlug: "daily-checkins",
        limit: 60,
      }),
      window.oe.action("projects.project.list", { limit: 50 }),
      window.oe.action("projects.task.list", { limit: 50 }),
    ]);
    const failures = [];
    if (checkinsRes.status === "fulfilled" && Array.isArray(checkinsRes.value)) {
      state.checkins = checkinsRes.value;
    } else if (checkinsRes.status === "rejected") {
      state.checkins = [];
      failures.push(`check-ins (${checkinsRes.reason?.message || "unavailable"})`);
    }
    if (projectsRes.status === "fulfilled" && Array.isArray(projectsRes.value)) {
      state.projects = projectsRes.value;
    } else if (projectsRes.status === "rejected") {
      state.projects = [];
      failures.push(`projects (${projectsRes.reason?.message || "unavailable"})`);
    }
    if (tasksRes.status === "fulfilled" && Array.isArray(tasksRes.value)) {
      state.tasks = tasksRes.value;
    } else if (tasksRes.status === "rejected") {
      state.tasks = [];
      failures.push(`tasks (${tasksRes.reason?.message || "unavailable"})`);
    }
    state.errorMsg = failures.length
      ? `Some workspace feeds could not load: ${failures.join("; ")}.`
      : "";
  } catch (err) {
    state.errorMsg = err && err.message ? err.message : "Failed to load workspace data";
  } finally {
    state.loading = false;
    render();
  }
}

window.oe.onRefresh(() => void loadData());
void loadData();
