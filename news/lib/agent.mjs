const MAX_PROMPT = 100_000;
const MAX_RESPONSE = 1_000_000;
const fail = (code, message) => Object.assign(new Error(message), { code });
const states = ["starting", "running", "stopped", "failed", "completed"];
const line = (value, max) =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= max &&
  !/[\r\n\0]/.test(value);

function loopbackEndpoint(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    return url;
  } catch {
    return null;
  }
}
function validRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) =>
      ["id", "provider", "name", "state", "error"].includes(key),
    ) &&
    line(value.id, 256) &&
    typeof value.provider === "string" &&
    value.provider.length <= 100 &&
    line(value.name, 100) &&
    states.includes(value.state) &&
    (value.error === undefined ||
      (typeof value.error === "string" && value.error.length <= 10000))
  );
}

export function createAgent({
  url = process.env.HOLI_AGENT_URL,
  token = process.env.HOLI_AGENT_TOKEN,
} = {}) {
  const endpoint = loopbackEndpoint(url);
  const available = Boolean(
    endpoint && typeof token === "string" && token.length && !/[\r\n]/.test(token),
  );
  async function call(payload) {
    if (!available) throw fail("UNAVAILABLE", "Approved agent unavailable");
    let reader;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/json", "X-Holi-Plugin-Token": token },
        body: JSON.stringify(payload),
      });
      if (
        !response.ok ||
        !/^application\/json(?:\s*;|$)/i.test(
          response.headers.get("content-type") ?? "",
        )
      ) {
        await response.body?.cancel();
        throw Error();
      }
      if (Number(response.headers.get("content-length")) > MAX_RESPONSE) {
        await response.body?.cancel();
        throw Error();
      }
      reader = response.body?.getReader();
      if (!reader) throw Error();
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE) throw Error();
        chunks.push(Buffer.from(value));
      }
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (payload.method === "list") {
        if (
          !Array.isArray(value) ||
          value.length > 10000 ||
          !value.every(validRecord) ||
          new Set(value.map((row) => row.id)).size !== value.length
        )
          throw Error();
      } else if (
        !validRecord(value) ||
        (payload.method === "start" && value.name !== payload.name) ||
        (payload.method === "stop" && value.id !== payload.id)
      )
        throw Error();
      const safe = (row) =>
        row.error === undefined ? row : { ...row, error: "Approved agent run failed" };
      return Array.isArray(value) ? value.map(safe) : safe(value);
    } catch {
      throw fail("UNAVAILABLE", "Approved agent service unavailable");
    } finally {
      if (reader) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
  }
  return {
    available,
    start({ prompt, name }) {
      if (
        typeof prompt !== "string" ||
        !prompt.trim() ||
        prompt.length > MAX_PROMPT ||
        !line(name, 100)
      )
        throw fail("INVALID", "Invalid agent request");
      return call({ method: "start", prompt, name });
    },
    list: () => call({ method: "list" }),
    stop(id) {
      if (!line(id, 256)) throw fail("INVALID", "Invalid run identifier");
      return call({ method: "stop", id });
    },
  };
}
