# Architecture documentation

- `../README.md`: setup, current behavior and operational guidance.
- `../src/contracts/README.md`: public interface and lifecycle contracts.
- `voice-bridge-visual.html`: visual architecture and dated implementation findings.
- `speech-playback-latency.md`: native player diagnosis, changes and live measurements.

The original design and implementation plans named by the visual page live in
private planning notes; they are not additional files in this repository.
Historical measurements keep their dates. Update current behavior in the README,
contracts and visual page together when an architecture change affects them.

## Regenerate the README cover

`voice-bridge-overview.png` is a browser rendering of `#architecture-overview` in
`voice-bridge-visual.html`, including its SVG and CSS. Do not edit the bitmap or
maintain a second diagram source. Run on macOS for the same system typography.

With Playwright installed in a temporary directory:

```sh
npm install --prefix /tmp/hey-bob-docs-render --no-save playwright
/tmp/hey-bob-docs-render/node_modules/.bin/playwright install chromium
PLAYWRIGHT_MODULE=/tmp/hey-bob-docs-render/node_modules/playwright \
  node scripts/render-docs-overview.mjs
```

If Playwright is already available to Node in this checkout, omit the environment
variable. An optional output path writes a preview instead of replacing the cover.
Inspect the resulting image for clipped text, overlapping arrows and readable
labels before committing the HTML and PNG together. Check the HTML in both light
and dark themes; narrow screens intentionally scroll the architecture diagrams.
