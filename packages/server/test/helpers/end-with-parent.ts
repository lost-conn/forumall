/**
 * Imported by a process that a test starts with an IPC channel: it ends when the
 * test process is gone, however that ended, rather than run on as an orphan.
 */
export {};

process.on("disconnect", () => process.exit(1));
