# Changelog

## 0.6.1

- Clarify model-facing guidance on Exa URL privacy, bounded render
  output, and viewport-only screenshots.

## 0.6.0

- Screenshots now wait for page load and then pause for 5 seconds by
  default so late-painted content, such as Chromium's PDF viewer, can
  appear. The screenshot-only `wait_ms` option accepts an integer from
  0 to 20,000; `0` skips only the extra delay. The 30-second Chromium
  operation budget still applies.
- Screenshots preserve URL fragments, including PDF page selectors.
- Both Chromium modes deny downloads before navigating. They follow
  ordinary HTTP redirects but report an error if a new top-level
  document navigation starts during inspection.

## 0.5.3

- Use TypeBox directly for extension parameter schemas compatible with
  Pi 1.5.1.
