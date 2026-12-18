# Current architecture

## Interface

- Preserve the sole `web({url, mode, wait_ms})` tool. `fetch` is the
  default mode; `wait_ms` is optional and screenshot-only.
- `fetch` accepts HTTP(S) URLs, requires `EXA_API_KEY`, and sends one
  Exa Contents request with `maxAgeHours: -1`. It is cache-only, never
  contacts the requested origin, and never escalates automatically.
- `render` accepts HTTP(S) URLs and reads a Chromium-rendered DOM through
  a dedicated persistent profile. Pandoc converts the DOM to Markdown
  when available; otherwise PEW-PEW returns bounded HTML.
- `screenshot` accepts HTTP(S) and local `file://` URLs and captures a
  1280x900 PNG through the same Chromium profile. It uses a fresh tab
  over Chromium's private debugging pipe and waits for the requested
  navigation's load, then waits 5 seconds by default. `wait_ms` can
  override the extra delay with an integer from 0 to 20,000. The
  30-second budget includes launch, load, the delay, and capture.
- Both browser modes deny downloads over the private pipe before
  navigation. A new top-level document navigation during inspection
  fails explicitly; ordinary HTTP redirects are followed.

## Boundaries

- Browser modes directly contact the origin but remain non-interactive:
  no clicks, typing, submissions, arbitrary JavaScript, crawling,
  credential handling, automatic retries, or access-control bypasses.
- The Chromium profile is human-managed. A user may establish a
  legitimate session in it; PEW-PEW does not authenticate or extract
  credentials.
- Keep search, crawling, `robots.txt`, and `/llms.txt` probing outside
  PEW-PEW.
- Treat every URL-derived field and retrieved page as untrusted data.

## Operational constraints

- Enforce output, provider-response, DOM, screenshot, and process-time
  bounds at their respective boundaries.
- Profile path: `PEW_PEW_CHROMIUM_PROFILE`, then
  `$XDG_CONFIG_HOME/pi/pi-pew-pew/chromium`, then
  `~/.config/pi/pi-pew-pew/chromium`.
- Overlapping Chromium operations on the same profile in one Pi
  process fail immediately instead of competing for the profile.
- Chromium discovery: `PEW_PEW_CHROMIUM`, `chromium`,
  `chromium-browser`, then `google-chrome`. Pandoc discovery:
  `PEW_PEW_PANDOC`, then `pandoc`.
- Keep normal verification hermetic. Retain only an opt-in Exa smoke
  test for live provider confirmation.
