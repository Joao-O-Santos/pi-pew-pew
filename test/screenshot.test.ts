import assert from "node:assert/strict";
import { access, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Chromium } from "../src/chromium.js";

// Stand in for Chromium on its actual fd 3/4 transport to exercise navigation and cleanup.
test("Chromium denies downloads, waits for the requested load, and rejects redirects and overlap", async (t) => {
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
let denied = false;
let loader = 'blank';
let scenario;
let data = '';
fs.createReadStream(null, { fd: 3, encoding: 'utf8' }).on('data', chunk => {
  const messages = (data + chunk).split('\\0');
  data = messages.pop();
  for (const raw of messages) {
    const { id, method, params, sessionId } = JSON.parse(raw);
    const reply = (result = {}) => send({ id, sessionId, result });
    const event = (method, params) => send({ sessionId, method, params });
    const loaded = loaderId => event('Page.lifecycleEvent', { frameId: 'main', name: 'load', loaderId });
    const started = (loaderId, frameId = 'main') => event('Page.frameStartedNavigating', { frameId, loaderId });
    switch (method) {
      case 'Browser.setDownloadBehavior':
        assert.equal(sessionId, undefined);
        assert.equal(params.behavior, 'deny');
        denied = true;
        reply();
        break;
      case 'Target.createTarget':
        assert.ok(denied, 'downloads must be denied before creating a page');
        reply({ targetId: 'target' });
        break;
      case 'Target.attachToTarget': reply({ sessionId: 'session' }); break;
      case 'Page.getFrameTree': reply({ frameTree: { frame: { id: 'main', loaderId: loader } } }); break;
      case 'Page.navigate':
        scenario = new URL(params.url).pathname;
        loaded('blank');
        loader = 'requested';
        started(loader);
        if (scenario === '/replace-before-reply') started('replacement');
        reply({ loaderId: loader });
        if (scenario === '/replace-before-load') {
          started('replacement');
          break; // The requested loader will never complete.
        }
        setTimeout(() => {
          loadedAt = performance.now();
          loaded(loader);
          started('child', 'subframe');
          if (scenario === '/cancel') fs.writeFileSync(${JSON.stringify(marker)}, '');
          if (scenario === '/replace-during-wait') setTimeout(() => started('replacement'), 10);
        }, 60);
        break;
      case 'Page.captureScreenshot':
        assert.equal(scenario, '/visual');
        assert.ok(performance.now() - loadedAt >= 45, 'capture must wait after requested load');
        reply({ data: 'eA==' });
        break;
      case 'DOM.getDocument':
        assert.ok(loadedAt, 'DOM read must wait for the requested load');
        reply({ root: { nodeId: 1 } });
        break;
      case 'DOM.getOuterHTML': reply({ outerHTML: '<p>Synthetic</p>' }); break;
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
  for (const scenario of ["replace-before-reply", "replace-before-load"]) {
    await assert.rejects(
      browser.screenshot(`https://example.test/${scenario}`, AbortSignal.timeout(5_000), 150),
      /new top-level navigation/,
    );
  }

  // The navigation error must win even when the wait would outlast the deadline.
  await assert.rejects(
    browser.screenshot(
      "https://example.test/replace-during-wait",
      AbortSignal.timeout(5_000),
      20_000,
    ),
    /new top-level navigation/,
  );

  const alias = join(directory, "alias");
  await symlink(profile, alias);
  const sameProfile = new Chromium(alias);
  const deadline = AbortSignal.timeout(5_000);
  const controller = new AbortController();
  const pending = browser.screenshot(
    "https://example.test/cancel",
    AbortSignal.any([controller.signal, deadline]),
    20_000,
  );
  const cancelAfterLoad = async () => {
    while (
      !(await access(marker).then(
        () => true,
        () => false,
      ))
    ) {
      await delay(10, undefined, { signal: deadline });
    }
    try {
      await assert.rejects(
        sameProfile.render("https://example.test/busy", deadline),
        /another inspection is using the Chromium profile/,
      );
    } finally {
      controller.abort(new Error("cancelled"));
    }
  };
  await Promise.all([assert.rejects(pending, /cancelled/), cancelAfterLoad()]);
  assert.deepEqual(
    await sameProfile.render("https://example.test/dom", AbortSignal.timeout(5_000)),
    {
      dom: "<p>Synthetic</p>",
    },
  );
});
