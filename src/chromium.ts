import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { LIMITS } from "./constants.js";
import { inspectPage } from "./devtools.js";
import { executableWorks, runProcess } from "./process.js";

const activeProfiles = new Set<string>();

export interface ChromiumResult {
  dom?: string;
  screenshot?: Buffer;
}

export function chromiumProfilePath(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const explicit = env.PEW_PEW_CHROMIUM_PROFILE?.trim();
  if (explicit) return resolve(explicit);
  const config = env.XDG_CONFIG_HOME?.trim() ? resolve(env.XDG_CONFIG_HOME) : join(home, ".config");
  return join(config, "pi", "pi-pew-pew", "chromium");
}

export function chromiumArguments(
  args: string[],
  url: string | undefined,
  profile = chromiumProfilePath(),
): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    `--user-data-dir=${profile}`,
    ...args,
    ...(url ? [url] : []),
  ];
}

export class Chromium {
  private discovered?: Promise<string | undefined>;

  constructor(private readonly profile = chromiumProfilePath()) {}

  async executable(signal?: AbortSignal): Promise<string> {
    this.discovered ??= this.findExecutable(signal);
    let executable: string | undefined;
    try {
      executable = await this.discovered;
    } catch (error) {
      if (signal?.aborted) this.discovered = undefined;
      throw error;
    }
    if (!executable) {
      throw new Error(
        "PEW-PEW: Chromium could not render this page. Try an interactive browser tool such as pi-chrome-use if the task requires browser automation or manual interaction.",
      );
    }
    return executable;
  }

  private async findExecutable(signal?: AbortSignal): Promise<string | undefined> {
    const candidates = [
      process.env.PEW_PEW_CHROMIUM,
      "chromium",
      "chromium-browser",
      "google-chrome",
    ].filter((value): value is string => Boolean(value));
    for (const candidate of candidates) {
      if (await executableWorks(candidate, signal)) return candidate;
    }
    return undefined;
  }

  private async run(url: string, signal: AbortSignal, waitMs?: number): Promise<ChromiumResult> {
    signal.throwIfAborted();
    await mkdir(this.profile, { recursive: true, mode: 0o700 });
    const profile = await realpath(this.profile);
    signal.throwIfAborted();
    if (activeProfiles.has(profile)) {
      throw new Error("PEW-PEW: another inspection is using the Chromium profile");
    }
    activeProfiles.add(profile);
    try {
      const executable = await this.executable(signal);
      const args = ["--no-startup-window", "--remote-debugging-pipe"];
      if (waitMs !== undefined) args.push("--hide-scrollbars");
      let inspection: ChromiumResult | undefined;
      const result = await runProcess(executable, chromiumArguments(args, undefined, profile), {
        signal,
        timeoutMs: LIMITS.chromiumTimeoutMs,
        maxStdoutBytes: 64 * 1024,
        maxStderrBytes: LIMITS.processStderrBytes,
        async pipe(input, output, signal) {
          inspection = await inspectPage(input, output, signal, url, waitMs);
        },
      });
      if (result.code !== 0 || !inspection) {
        throw new Error(`PEW-PEW: Chromium inspection failed (exit code ${result.code})`);
      }
      return inspection;
    } finally {
      activeProfiles.delete(profile);
    }
  }

  async render(url: string, signal: AbortSignal): Promise<ChromiumResult> {
    return this.run(url, signal);
  }

  async screenshot(url: string, signal: AbortSignal, waitMs: number): Promise<ChromiumResult> {
    return this.run(url, signal, waitMs);
  }
}
