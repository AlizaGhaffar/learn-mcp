// Live check of the list-changed notification against a REAL local Worker
// (wrangler's startWorker), where each HTTP call is its own request, exactly
// as in production. Run with: npm run test:live
import { test } from "node:test";
import assert from "node:assert/strict";
import { unstable_startWorker } from "wrangler";

const V = "2026-07-28";
const meta = {
  "io.modelcontextprotocol/protocolVersion": V,
  "io.modelcontextprotocol/clientInfo": { name: "node-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function post(base, method, params, name) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": V,
    "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  return fetch(new URL("/mcp", base), {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
  });
}

test("subscriptions/listen receives resources/list_changed after create_note and delete_note", async () => {
  const worker = await unstable_startWorker({ config: "wrangler.jsonc", dev: { server: { port: 0 }, inspector: false } });
  try {
    await worker.ready;
    const base = await worker.url;

    const listen = await post(base, "subscriptions/listen", { notifications: { resourcesListChanged: true } });
    assert.equal(listen.status, 200);
    const reader = listen.body.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const countOf = (s) => seen.split(s).length - 1;
    const waitFor = async (needle, times = 1) => {
      const deadline = Date.now() + 10_000;
      while (countOf(needle) < times) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got:\n${seen}`);
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream closed before ${needle}`);
        seen += decoder.decode(value, { stream: true });
      }
    };

    await waitFor("notifications/subscriptions/acknowledged");

    const created = await (await post(base, "tools/call", { name: "create_note", arguments: { title: "Live notify", body: "x" } }, "create_note")).text();
    const id = created.match(/"id":"([0-9a-f-]{36})"/)?.[1];
    assert.ok(id, `create_note failed: ${created}`);
    await waitFor("notifications/resources/list_changed", 1);

    await (await post(base, "tools/call", { name: "delete_note", arguments: { id } }, "delete_note")).text();
    await waitFor("notifications/resources/list_changed", 2);

    await reader.cancel();
  } finally {
    await worker.dispose();
  }
});
