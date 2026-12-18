import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Chromium } from "./chromium.js";
import { LIMITS } from "./constants.js";
import { htmlToMarkdown, limitText, pandocCandidates } from "./convert.js";
import { SCREENSHOT_VIEWPORT } from "./devtools.js";
import { ExaCache } from "./exa.js";
import { parseWebUrl } from "./http.js";
import { controlledSignal, executableWorks } from "./process.js";
import { type WebDetails, WebFailureError, type WebMode, type WebResult } from "./types.js";

function boundedText(details: WebDetails, text: string): string {
  const output = limitText(text);
  details.truncated ||= output.truncated;
  return output.text;
}

function metadata(details: WebDetails): string {
  const lines = [
    `PEW-PEW web result: ${details.mode}`,
    `source: ${details.source ?? "unknown"}`,
    `requested URL: ${details.requestedUrl}`,
    `final URL: ${JSON.stringify(details.finalUrl ?? "(unknown)")}`,
  ];
  if (details.status !== undefined) lines.push(`provider HTTP status: ${details.status}`);
  if (details.contentType) lines.push(`content type: ${details.contentType}`);
  if (details.pandoc) lines.push(`Pandoc: ${details.pandoc}`);
  if (details.retryAfter) lines.push(`Retry-After: ${details.retryAfter}`);
  if (details.reason) lines.push(`reason: ${details.reason}`);
  if (details.capture)
    lines.push(
      `capture: ${details.capture.width}x${details.capture.height} viewport; full page: ${details.capture.fullPage ? "yes" : "no"}`,
    );
  if (details.suggestedMode) lines.push(`suggested mode: ${details.suggestedMode}`);
  return lines.join("\n");
}

export class WebService {
  private pandoc?: Promise<string | undefined>;

  constructor(
    private readonly cache: Pick<ExaCache, "get"> = new ExaCache(),
    private readonly chromium: Pick<Chromium, "render" | "screenshot"> = new Chromium(),
  ) {}

  private async findPandoc(signal: AbortSignal): Promise<string | undefined> {
    for (const candidate of pandocCandidates()) {
      if (await executableWorks(candidate, signal)) return candidate;
    }
    return undefined;
  }

  private async pandocExecutable(signal: AbortSignal): Promise<string | undefined> {
    this.pandoc ??= this.findPandoc(signal);
    try {
      return await this.pandoc;
    } catch (error) {
      if (signal.aborted) this.pandoc = undefined;
      throw error;
    }
  }

  async execute(
    requestedUrl: string,
    mode: WebMode,
    parentSignal?: AbortSignal,
    waitMs?: number,
  ): Promise<WebResult> {
    if (waitMs !== undefined) {
      if (mode !== "screenshot") throw new Error("PEW-PEW: wait_ms is only for screenshots");
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > LIMITS.screenshotMaxWaitMs) {
        throw new Error(
          `PEW-PEW: wait_ms must be an integer from 0 to ${LIMITS.screenshotMaxWaitMs}`,
        );
      }
    }
    const screenshotWait = waitMs ?? LIMITS.screenshotDefaultWaitMs;
    const initial = parseWebUrl(requestedUrl, { allowFile: mode === "screenshot" });
    if (mode !== "screenshot") initial.hash = "";
    const operation = controlledSignal(
      parentSignal,
      mode === "fetch" ? LIMITS.fetchTimeoutMs : LIMITS.chromiumTimeoutMs,
    );
    try {
      if (initial.protocol === "file:") {
        return await this.retrieveLocalScreenshot(initial, operation.signal, screenshotWait);
      }
      if (mode === "fetch") return await this.retrieveCached(initial.href, operation.signal);
      if (mode === "render") return await this.render(initial.href, operation.signal);
      return await this.retrieveScreenshot(initial.href, operation.signal, screenshotWait);
    } catch (error) {
      if (!(error instanceof WebFailureError)) throw error;
      const details: WebDetails = {
        outcome: "failed",
        mode,
        requestedUrl: initial.href,
        ...error.details,
      };
      return {
        content: [
          {
            type: "text",
            text: boundedText(
              details,
              `${metadata(details)}\n\nPEW-PEW: no automatic retry or mode change was attempted.`,
            ),
          },
        ],
        details,
      };
    } finally {
      operation.dispose();
    }
  }

  private async retrieveCached(url: string, signal: AbortSignal): Promise<WebResult> {
    const page = await this.cache.get(url, signal);
    const details: WebDetails = {
      outcome: "ok",
      mode: "fetch",
      source: "exa",
      requestedUrl: url,
      finalUrl: page.url,
      contentType: "text/plain",
      format: "text",
    };
    const format = () => {
      const title = page.title ? `title (untrusted page metadata): ${page.title}\n\n` : "";
      return `${metadata(details)}\n\n===== BEGIN UNTRUSTED CACHED PAGE CONTENT =====\n${title}${page.text}\n===== END UNTRUSTED CACHED PAGE CONTENT =====`;
    };
    let text = boundedText(details, format());
    if (details.truncated) text = boundedText(details, format());
    return { content: [{ type: "text", text }], details };
  }

  private async render(url: string, signal: AbortSignal): Promise<WebResult> {
    const raw = (await this.chromium.render(url, signal)).dom ?? "";
    const { text, ...conversion } = await htmlToMarkdown(raw, url, signal, () =>
      this.pandocExecutable(signal),
    );
    const details: WebDetails = {
      outcome: "ok",
      mode: "render",
      source: "chromium",
      requestedUrl: url,
      contentType: "text/html",
      ...conversion,
    };
    return {
      content: [
        {
          type: "text",
          text: boundedText(
            details,
            `${metadata(details)}\n\n===== BEGIN UNTRUSTED RENDERED PAGE CONTENT =====\n${text}\n===== END UNTRUSTED RENDERED PAGE CONTENT =====`,
          ),
        },
      ],
      details,
    };
  }

  private async captureScreenshot(
    url: string,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<Extract<WebResult["content"][number], { type: "image" }>> {
    const screenshot = await this.chromium.screenshot(url, signal, waitMs);
    if (!screenshot.screenshot) throw new Error("PEW-PEW: Chromium did not produce a screenshot");
    return {
      type: "image",
      data: screenshot.screenshot.toString("base64"),
      mimeType: "image/png",
    };
  }

  private async retrieveScreenshot(
    url: string,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<WebResult> {
    const details: WebDetails = {
      outcome: "ok",
      mode: "screenshot",
      source: "chromium",
      requestedUrl: url,
      contentType: "image/png",
      format: "image",
      capture: SCREENSHOT_VIEWPORT,
    };
    const image = await this.captureScreenshot(url, signal, waitMs);
    return {
      content: [{ type: "text", text: boundedText(details, metadata(details)) }, image],
      details,
    };
  }

  private async retrieveLocalScreenshot(
    url: URL,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<WebResult> {
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      throw new Error(`PEW-PEW: local file URL must refer to a local path: ${url.href}`);
    }
    let file: Awaited<ReturnType<typeof stat>>;
    try {
      file = await stat(path);
    } catch {
      throw new Error(`PEW-PEW: local file could not be read: ${url.href}`);
    }
    if (!file.isFile()) throw new Error(`PEW-PEW: local path is not a regular file: ${url.href}`);
    if (file.size > LIMITS.localFileBytes) {
      throw new Error(`PEW-PEW: local file exceeds the ${LIMITS.localFileBytes}-byte limit`);
    }

    const details: WebDetails = {
      outcome: "ok",
      mode: "screenshot",
      source: "local",
      requestedUrl: url.href,
      finalUrl: url.href,
      contentType: "image/png",
      format: "image",
      capture: SCREENSHOT_VIEWPORT,
    };
    const image = await this.captureScreenshot(url.href, signal, waitMs);
    return {
      content: [{ type: "text", text: boundedText(details, metadata(details)) }, image],
      details,
    };
  }
}
