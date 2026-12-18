import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Chromium } from "../src/chromium.js";

// Stand in for Chromium on its actual fd 3/4 transport to exercise navigation and cleanup.
test("screenshot waits for the requested load and can be cancelled during the delay", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-pew-pew-chromium-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, "fake-chromium");
  const profile = join(directory, "profile");
  const marker = join(directory, "loaded");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) process.exit(0);
assert.ok(args.includes('--remote-debugging-pipe'));
assert.ok(args.includes(${JSON.stringify(`--user-data-dir=${profile}`)}));
assert.ok(!args.some(arg => arg.startsWith('--remote-debugging-port')));
const send = message => fs.writeSync(4, JSON.stringify(message) + '\\0');
let loadedAt;
let data = '';
fs.createReadStream(null, { fd: 3, encoding: 'utf8' }).on('data', chunk => {
  const messages = (data + chunk).split('\\0');
  data = messages.pop();
  for (const raw of messages) {
    const { id, method, params, sessionId } = JSON.parse(raw);
    const reply = (result = {}) => send({ id, sessionId, result });
    const loaded = loaderId => send({ sessionId, method: 'Page.lifecycleEvent', params: { name: 'load', loaderId } });
    switch (method) {
      case 'Target.createTarget': reply({ targetId: 'target' }); break;
      case 'Target.attachToTarget': reply({ sessionId: 'session' }); break;
      case 'Page.navigate':
        loaded('blank');
        reply({ loaderId: 'requested' });
        setTimeout(() => {
          loadedAt = performance.now();
          loaded('requested');
          if (params.url.endsWith('/cancel')) fs.writeFileSync(${JSON.stringify(marker)}, '');
        }, 60);
        break;
      case 'Page.captureScreenshot':
        assert.ok(performance.now() - loadedAt >= 45, 'capture must wait after requested load');
        reply({ data: 'eA==' });
        break;
      case 'Browser.close': reply(); process.exit(0);
      default: reply();
    }
  }
});
`,
    { mode: 0o700 },
  );
  const original = process.env.PEW_PEW_CHROMIUM;
  process.env.PEW_PEW_CHROMIUM = executable;
  t.after(() => {
    if (original === undefined) delete process.env.PEW_PEW_CHROMIUM;
    else process.env.PEW_PEW_CHROMIUM = original;
  });
  const browser = new Chromium(profile);
  const result = await browser.screenshot(
    "https://example.test/visual",
    AbortSignal.timeout(5_000),
    60,
  );
  assert.deepEqual(result.screenshot, Buffer.from("x"));
  await access(profile);

  const deadline = AbortSignal.timeout(5_000);
  const controller = new AbortController();
  const pending = browser.screenshot(
    "https://example.test/cancel",
    AbortSignal.any([controller.signal, deadline]),
    20_000,
  );
  const abortAfterLoad = async () => {
    while (
      !(await access(marker).then(
        () => true,
        () => false,
      ))
    ) {
      await delay(10, undefined, { signal: deadline });
    }
    controller.abort(new Error("cancelled"));
  };
  await Promise.all([assert.rejects(pending, /cancelled/), abortAfterLoad()]);
});
