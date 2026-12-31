# Daily Pulse — Reference OwnEverything Runtime UI Plugin

A zero-deploy interactive dashboard ([ADR 0107](../../../docs/adr/0107-runtime-ui-plugins.md)) combining:

- **30-day Mood, Meditation & Workout SVG heatmap** backed by a `daily-checkins` ADR 0081 Custom Module.
- **Quick-Log Daily Check-in form** that writes straight into `workspace.customModule.record.create`.
- **Active Focus Tasks panel** synced live with `projects.task.list` and 1-click completion via `projects.task.update`.

## Local preview (zero server setup)

```sh
pnpm ui-plugin validate examples/ui-plugins/daily-pulse
pnpm ui-plugin dev examples/ui-plugins/daily-pulse
```

## Publish to your OwnEverything workspace

> Requires the built-in **Projects** module (included in the starter web app) and a `daily-checkins` Custom Module.

1. Create a `daily-checkins` Custom Module in your workspace (with fields `date`, `mood`, `meditated`, `meditation_minutes`, `worked_out`, `workout_note`).
2. Push this folder as a draft revision using a Personal AI token:

```sh
OWNEVERYTHING_TOKEN=oe_user_... pnpm ui-plugin push examples/ui-plugins/daily-pulse \
  --url https://your-workspace.example.com
```

3. Open `/ui/daily-pulse`, inspect the capability grants, preview with synthetic data, and click **Approve & Publish**.
