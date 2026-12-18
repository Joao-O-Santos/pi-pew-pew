import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { LIMITS } from "./constants.js";

export const SCREENSHOT_VIEWPORT = { width: 1280, height: 900, fullPage: false } as const;

interface Message {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: { name?: string; loaderId?: string };
  result?: unknown;
  error?: { message: string };
}

// Chromium's private debugging pipe carries NUL-delimited JSON, with no listening port.
async function* messages(output: Duplex): AsyncGenerator<Message> {
  const maxBytes = Math.ceil(LIMITS.screenshotBytes / 3) * 4 + 1024;
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of output as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(0, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      size += part.length;
      if (size > maxBytes) throw new Error("PEW-PEW: Chromium produced an oversized response");
      chunks.push(part);
      if (end === -1) break;
      yield JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      chunks = [];
      size = 0;
      start = end + 1;
    }
  }
}

export async function captureScreenshot(
  input: Duplex,
  output: Duplex,
  signal: AbortSignal,
  url: string,
  waitMs: number,
): Promise<Buffer> {
  const incoming = messages(output);
  let id = 0;
  let sessionId: string | undefined;
  const loaded = new Set<string>();
  const next = async () => {
    signal.throwIfAborted();
    const { value, done } = await incoming.next();
    if (done) throw new Error("PEW-PEW: Chromium closed its screenshot pipe");
    if (
      value.sessionId === sessionId &&
      value.method === "Page.lifecycleEvent" &&
      value.params?.name === "load" &&
      value.params.loaderId
    ) {
      loaded.add(value.params.loaderId);
    }
    return value;
  };
  const write = (method: string, params?: object) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      input.write(`${JSON.stringify({ id: ++id, method, params, sessionId })}\0`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  const send = async <T>(method: string, params?: object): Promise<T> => {
    await write(method, params);
    for (;;) {
      const message = await next();
      if (message.id !== id) continue;
      if (message.error) throw new Error(`PEW-PEW: Chromium ${method}: ${message.error.message}`);
      return message.result as T;
    }
  };

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
  });
  ({ sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  }));
  const { width, height } = SCREENSHOT_VIEWPORT;
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.enable");
  await send("Page.setLifecycleEventsEnabled", { enabled: true });
  const navigation = await send<{ loaderId?: string; errorText?: string; isDownload?: boolean }>(
    "Page.navigate",
    { url },
  );
  if (!navigation.loaderId || navigation.errorText || navigation.isDownload) {
    throw new Error("PEW-PEW: Chromium could not load the screenshot URL");
  }
  // In particular, about:blank's initial load is not the load we are waiting for.
  while (!loaded.has(navigation.loaderId)) await next();
  if (waitMs > 0) await delay(waitMs, undefined, { signal });
  const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  const screenshot = Buffer.from(data, "base64");
  if (screenshot.length === 0 || screenshot.length > LIMITS.screenshotBytes) {
    throw new Error("PEW-PEW: Chromium produced an invalid or oversized screenshot");
  }
  sessionId = undefined;
  // Let Chromium flush the persistent profile. Closing may end the pipe before a reply.
  await write("Browser.close");
  // Drain the pipe through EOF so the child process can finish closing its stdio.
  while (!(await incoming.next()).done) {}
  return screenshot;
}
