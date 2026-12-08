if (process.env["OWNEVERYTHING_SKIP_MIGRATIONS"] !== "1") {
  try {
    const { bootMigrate } = await import("./migrate.mjs");
    await bootMigrate();
  } catch (error) {
    console.error(
      "Startup failed before serving requests:",
      error instanceof Error ? error.message : "Unknown migration error",
    );
    process.exit(1);
  }
}

await import("./.output/server/index.mjs");
