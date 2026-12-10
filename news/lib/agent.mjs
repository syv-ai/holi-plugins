export function createAgent({ url = process.env.HOLI_AGENT_URL, token = process.env.HOLI_AGENT_TOKEN } = {}) {
  const available = Boolean(url && token);
  async function call(payload) {
    if (!available) throw new Error('Agent delegation is not approved; enable it in Holi Settings and reopen News.');
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Holi-Plugin-Token': token }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('Agent service unavailable');
    return response.json();
  }
  return { available, start: prompt => call({ method: 'start', prompt, name: 'News daily edition' }), list: () => call({ method: 'list' }), stop: id => call({ method: 'stop', id }) };
}
