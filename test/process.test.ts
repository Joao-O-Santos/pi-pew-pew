import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import test from "node:test";
import { runProcess } from "../src/process.js";

test("an already-cancelled process does not start", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const marker = `/tmp/pi-pew-pew-process-${process.pid}-${Date.now()}`;
  await assert.rejects(
    runProcess(process.execPath, ["-e", `require('fs').writeFileSync('${marker}', 'started')`], {
      signal: controller.signal,
      timeoutMs: 1_000,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
    }),
    /cancelled/,
  );
  await assert.rejects(access(marker));
});

test("a pipe timeout does not wait for inherited stdout and stderr to close", async () => {
  let connection: Socket | undefined;
  const server = createServer((socket) => {
    connection = socket;
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const descendant = `require('node:net').connect(${address.port}, '127.0.0.1')`;
  const launcher = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}],
      { stdio: ['ignore', 1, 2] }).unref();`;
  const watchdog = setTimeout(() => connection?.destroy(), 3_000);
  try {
    await assert.rejects(
      runProcess(process.execPath, ["-e", launcher], {
        timeoutMs: 1_000,
        maxStdoutBytes: 1024,
        maxStderrBytes: 1024,
        pipe: async () => {},
      }),
      /timed out/,
    );
    assert.ok(connection && !connection.destroyed, "must reject before the descendant disconnects");
  } finally {
    clearTimeout(watchdog);
    connection?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
