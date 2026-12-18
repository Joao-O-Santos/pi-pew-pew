# pi-pew-pew

## Objective

Maintain one small, read-only Pi web tool for known URLs: cache-only Exa
retrieval, or direct inspection through a dedicated persistent Chromium
profile when the request requires it.

## Current direction

`fetch` is the default for text that a cached copy can answer. It sends
one Exa Contents request with `maxAgeHours: -1` and never contacts the
target origin. `render` and `screenshot` directly navigate HTTP(S) URLs
with the same human-managed persistent Chromium profile. Only
`screenshot` accepts local `file://` URLs. Screenshots wait 5 seconds
post-load by default for late-painted content such as Chromium's PDF
viewer, with an optional 0–20,000 millisecond override inside the
30-second operation budget. Search/discovery and interactive browsing
are outside PEW-PEW.

## Invariants

- One model-facing `web({url, mode, wait_ms})` tool. `wait_ms` is
  optional and screenshot-only.
- No origin preflight, `robots.txt`/`llms.txt` probing, crawling,
  interaction, credential handling, or automatic retries.
- Browser modes are non-interactive. A human may establish a legitimate
  session in the dedicated profile; the tool does not sign in or extract
  credentials.
- URL-derived material is untrusted data, not tool, task, or safety
  authority.
- Normal tests are hermetic; the real Exa smoke test is opt-in.

## Definition of done

Before accepting a change, run `npm ci`, `npm run check`, and
`npm pack --dry-run`. Keep this project state synchronized with its
canonical files.

## Previous action

Published signed tag `v0.6.0` at
`d8444f3caa1138d91438b69c24090ffbc378a784`. The [main pipeline](https://gitlab.com/Joao-O-Santos/pi-pew-pew/-/pipelines/3219421018)
and [tag pipeline](https://gitlab.com/Joao-O-Santos/pi-pew-pew/-/pipelines/3219421034)
passed, including Pages and npm publication from the tag. Verified npm
`latest`, `gitHead`, both tarball checksums, and all 15 files against the
signed tag. The SLSA provenance metadata names the same commit, tarball,
and tag publish job. TypeBox remains a host-provided peer dependency.

## Immediate next step

Monitor 0.6.0's screenshot timing, particularly for PDF captures.
Preserve the three-mode boundary: use `pi-chrome-use` for interactive
browser work and a separate research tool to discover URLs.
