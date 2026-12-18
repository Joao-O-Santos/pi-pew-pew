import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { LIMITS } from "./constants.js";

export const SCREENSHOT_VIEWPORT = { width: 1280, height: 900, fullPage: false } as const;

interface Message {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: {
    name?: string;
    frameId?: string;
    loaderId?: string;
    frame?: { id: string; loaderId: string };
  };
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

export async function inspectPage(
  input: Duplex,
  output: Duplex,
  signal: AbortSignal,
  url: string,
  waitMs?: number,
) {
  const incoming = messages(output);
  let id = 0;
  let sessionId: string | undefined;
  let mainFrame: string | undefined;
  let requestedLoader: string | undefined;
  const loaded = new Set<string>();
  const started = new Set<string>();
  const checkNavigation = (loader: string) => {
    if (loader !== requestedLoader) {
      throw new Error(
        "PEW-PEW: the Chromium page started a new top-level navigation during inspection",
      );
    }
  };
  const next = async () => {
    signal.throwIfAborted();
    const { value, done } = await incoming.next();
    if (done) throw new Error("PEW-PEW: Chromium closed its inspection pipe");
    if (value.sessionId !== sessionId) return value;
    const { method, params } = value;
    const frame = method === "Page.frameNavigated" ? params?.frame?.id : params?.frameId;
    const loader = method === "Page.frameNavigated" ? params?.frame?.loaderId : params?.loaderId;
    if (frame !== mainFrame || !loader) return value;
    if (method === "Page.frameStartedNavigating" || method === "Page.frameNavigated") {
      if (requestedLoader) checkNavigation(loader);
      else started.add(loader); // A navigation event can precede the Page.navigate reply.
    } else if (method === "Page.lifecycleEvent" && params?.name === "load") {
      loaded.add(loader);
    }
    return value;
  };
  const write = (id: number, method: string, params?: object) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  const send = async <T>(method: string, params?: object, wait = 0): Promise<T> => {
    const commandId = ++id;
    const receive = async () => {
      for (;;) {
        const message = await next();
        if (message.id !== commandId) continue;
        if (message.error) throw new Error(`PEW-PEW: Chromium ${method}: ${message.error.message}`);
        return message.result as T;
      }
    };
    if (wait === 0) {
      await write(commandId, method, params);
      return receive();
    }
    // Keep reading events before the delayed command is sent and until its reply arrives.
    const timer = new AbortController();
    try {
      const command = delay(wait, undefined, {
        signal: AbortSignal.any([signal, timer.signal]),
      }).then(() => write(commandId, method, params));
      const [, result] = await Promise.all([command, receive()]);
      return result;
    } finally {
      timer.abort();
    }
  };

  await send("Browser.setDownloadBehavior", { behavior: "deny" });
  const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
  });
  ({ sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  }));
  if (waitMs !== undefined) {
    const { width, height } = SCREENSHOT_VIEWPORT;
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  await send("Page.enable");
  await send("Page.setLifecycleEventsEnabled", { enabled: true });
  const frameTree = (wait = 0) =>
    send<{ frameTree: { frame: { id: string; loaderId: string } } }>(
      "Page.getFrameTree",
      undefined,
      wait,
    );
  mainFrame = (await frameTree()).frameTree.frame.id;
  const navigation = await send<{ loaderId?: string; errorText?: string; isDownload?: boolean }>(
    "Page.navigate",
    { url },
  );
  if (!navigation.loaderId || navigation.errorText || navigation.isDownload) {
    throw new Error("PEW-PEW: Chromium could not load the inspection URL");
  }
  requestedLoader = navigation.loaderId;
  for (const loader of started) checkNavigation(loader);
  // In particular, about:blank's initial load is not the load we are waiting for.
  while (!loaded.has(requestedLoader)) await next();

  let result: { dom: string } | { screenshot: Buffer };
  if (waitMs === undefined) {
    const { root } = await send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { outerHTML } = await send<{ outerHTML: string }>("DOM.getOuterHTML", {
      nodeId: root.nodeId,
    });
    if (Buffer.byteLength(outerHTML) > LIMITS.chromiumBytes) {
      throw new Error("PEW-PEW: Chromium produced an oversized DOM");
    }
    result = { dom: outerHTML };
  } else {
    if (waitMs > 0) {
      // Check the document at the end of the wait before requesting pixels.
      checkNavigation((await frameTree(waitMs)).frameTree.frame.loaderId);
    }
    const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    const screenshot = Buffer.from(data, "base64");
    if (screenshot.length === 0 || screenshot.length > LIMITS.screenshotBytes) {
      throw new Error("PEW-PEW: Chromium produced an invalid or oversized screenshot");
    }
    result = { screenshot };
  }
  sessionId = undefined;
  // Let Chromium flush the persistent profile. Closing may end the pipe before a reply.
  await write(++id, "Browser.close");
  // Drain the pipe through EOF so the child process can finish closing its stdio.
  while (!(await incoming.next()).done) {}
  return result;
}
