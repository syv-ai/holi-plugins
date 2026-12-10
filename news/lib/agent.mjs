const MAX_PROMPT = 100_000;

function loopbackEndpoint(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch { return null; }
}

export function createAgent({ url = process.env.HOLI_AGENT_URL, token = process.env.HOLI_AGENT_TOKEN } = {}) {
  const endpoint = loopbackEndpoint(url);
  const available = Boolean(endpoint && token);
  async function call(payload) {
    if (!available) throw Object.assign(new Error('Approved agent unavailable'), { code: 'UNAVAILABLE' });
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'X-Holi-Plugin-Token': token },
      body: JSON.stringify(payload)
    });
    if (!response.ok) throw Object.assign(new Error('Agent service unavailable'), { code: 'UNAVAILABLE' });
    const text = await response.text();
    if (text.length > 1_000_000) throw Object.assign(new Error('Agent response too large'), { code: 'UNAVAILABLE' });
    try { return JSON.parse(text); } catch { throw Object.assign(new Error('Invalid agent response'), { code: 'UNAVAILABLE' }); }
  }
  return {
    available,
    start({ prompt, name }) {
      if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT || typeof name !== 'string' || !name.trim() || name.length > 120) throw Object.assign(new Error('Invalid agent request'), { code: 'INVALID' });
      return call({ method: 'start', prompt, name });
    },
    list: () => call({ method: 'list' }),
    stop: id => call({ method: 'stop', id })
  };
}
