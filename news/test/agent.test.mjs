import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createAgent } from "../lib/agent.mjs";

const record = {
  id: "owned-run",
  provider: "pi",
  name: "Daily edition",
  state: "running",
};
async function bridge(t, handler) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    await handler(req, res, JSON.parse(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return createAgent({
    url: `http://127.0.0.1:${server.address().port}/private`,
    token: "machine-private-secret",
  });
}
function reply(res, value) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

test("starts, lists, and stops owned runs using the private bridge contract", async (t) => {
  const agent = await bridge(t, (req, res, body) => {
    assert.equal(req.method, "POST");
    assert.equal(req.headers["x-holi-plugin-token"], "machine-private-secret");
    assert.equal(req.headers.origin, undefined);
    if (body.method === "start") {
      assert.deepEqual(body, {
        method: "start",
        prompt: "Prepare an edition",
        name: "Daily edition",
      });
      reply(res, record);
    } else if (body.method === "list") reply(res, [record]);
    else {
      assert.deepEqual(body, { method: "stop", id: record.id });
      reply(res, { ...record, state: "stopped" });
    }
  });
  assert.equal(agent.available, true);
  assert.deepEqual(
    await agent.start({ prompt: "Prepare an edition", name: record.name }),
    record,
  );
  assert.deepEqual(await agent.list(), [record]);
  assert.equal((await agent.stop(record.id)).state, "stopped");
});

test("validates prompt and name limits locally and accepts real terminal bridge states", async (t) => {
  const agent = await bridge(t, (_req, res) =>
    reply(res, { ...record, state: "completed" }),
  );
  for (const [prompt, name] of [
    ["", record.name],
    ["x".repeat(100001), record.name],
    ["Prompt", "n".repeat(101)],
    ["Prompt", "bad\nname"],
  ]) {
    assert.throws(() => agent.start({ prompt, name }), { code: "INVALID" });
  }
  assert.equal((await agent.stop(record.id)).state, "completed");
  assert.throws(() => agent.stop(""), { code: "INVALID" });
});

test("refuses remote endpoints and malformed run records without leaking endpoint or token", async (t) => {
  for (const url of [
    "https://127.0.0.1/private",
    "http://example.com/private",
    "http://user:pass@localhost/private",
    "http://127.0.0.1/private?token=secret",
  ]) {
    const agent = createAgent({ url, token: "secret" });
    assert.equal(agent.available, false);
    await assert.rejects(agent.list(), { code: "UNAVAILABLE" });
  }
  const agent = await bridge(t, (_req, res) =>
    reply(res, [{ ...record, state: "cancelled" }]),
  );
  await assert.rejects(
    agent.list(),
    (error) =>
      error.code === "UNAVAILABLE" &&
      !/private|machine-private-secret|127\.0\.0\.1/.test(error.message),
  );
});

test("never follows private bridge redirects", async (t) => {
  const agent = await bridge(t, (_req, res) => {
    res.writeHead(302, { location: "http://127.0.0.1:1/leaked" });
    res.end("secret");
  });
  await assert.rejects(agent.list(), { code: "UNAVAILABLE" });
});

test("cancels oversized streamed responses before buffering an unbounded body", async (t) => {
  let responseClosed;
  const closed = new Promise((resolve) => {
    responseClosed = resolve;
  });
  const agent = await bridge(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.on("close", responseClosed);
    res.write("[" + " ".repeat(1_000_001));
  });
  await assert.rejects(agent.list(), { code: "UNAVAILABLE" });
  await closed;
});

test("sanitizes transport and malformed JSON failures", async (t) => {
  const agent = await bridge(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{machine-private-secret");
  });
  await assert.rejects(
    agent.list(),
    (error) =>
      error.code === "UNAVAILABLE" && !error.message.includes("machine-private-secret"),
  );
  const offline = createAgent({
    url: "http://127.0.0.1:1/private",
    token: "machine-private-secret",
  });
  await assert.rejects(
    offline.list(),
    (error) =>
      error.code === "UNAVAILABLE" &&
      !/private|127\.0\.0\.1|secret/.test(error.message),
  );
});

test("validates failed run records without exposing provider diagnostics", async (t) => {
  const agent = await bridge(t, (_req, res) =>
    reply(res, [
      {
        ...record,
        state: "failed",
        error: "/Users/person/private token=machine-private-secret",
      },
    ]),
  );
  const runs = await agent.list();
  assert.equal(runs[0].state, "failed");
  assert.equal(typeof runs[0].error, "string");
  assert.doesNotMatch(runs[0].error, /Users|private|secret/);
});
