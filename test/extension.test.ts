import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import extension from "../src/index.js";

test("web schema preserves string enums and advertises the screenshot wait", () => {
  let schema: TSchema | undefined;
  let guidelines: string[] | undefined;
  extension({
    registerTool(definition: { parameters: TSchema; promptGuidelines: string[] }) {
      schema = definition.parameters;
      guidelines = definition.promptGuidelines;
    },
  } as ExtensionAPI);
  assert.ok(schema);
  const json = JSON.parse(JSON.stringify(schema));
  assert.deepEqual(json.required, ["url"]);
  assert.equal(json.properties.mode.type, "string");
  assert.deepEqual(json.properties.mode.enum, ["fetch", "render", "screenshot"]);
  assert.equal(json.properties.mode.default, "fetch");
  const description = json.properties.mode.description;
  assert.match(description, /requested URL including its query to Exa/);
  assert.match(description, /Markdown or fallback HTML, truncated to output limits/);
  assert.match(description, /only a 1280x900 viewport, not the full page/);
  const input = { url: "https://example.test" };
  assert.equal(Value.Check(schema, input), true);
  for (const mode of ["fetch", "render", "screenshot"]) {
    assert.equal(Value.Check(schema, { ...input, mode }), true);
  }
  for (const mode of ["invalid", 1, null]) {
    assert.equal(Value.Check(schema, { ...input, mode }), false);
  }
  assert.match(json.properties.wait_ms.description, /Screenshot only:.*5000.*0 for no extra wait/);
  assert.match(guidelines?.join(" ") ?? "", /Only set wait_ms for screenshots/);
  for (const wait_ms of [0, 20_000]) {
    assert.equal(Value.Check(schema, { ...input, mode: "screenshot", wait_ms }), true);
  }
  for (const wait_ms of [-1, 0.1, 20_001, "1000", null]) {
    assert.equal(Value.Check(schema, { ...input, mode: "screenshot", wait_ms }), false);
  }
});
