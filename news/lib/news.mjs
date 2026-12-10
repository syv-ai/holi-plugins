import { selectEdition } from './edition.mjs';
import { createHash, randomUUID } from 'node:crypto';
export function createNews({ store, sources, agent, now = () => new Date() }) {
  let busy = false;
  async function snapshot() {
    const data = await store.read();
    return { preferences: data.preferences, preferenceError: data.preferenceError, feedback: data.feedback,
      edition: data.edition, run: data.attempt, agentAvailable: agent.available, warnings: data.edition?.warnings ?? [],
      limits: { maxSources: 20, minEditionSize: 1, maxEditionSize: 12, sourceKinds: ['auto','feed','page'], topicPreferences: ['normal','less','hide'] },
      feedbackActions: ['not-interested','less-topic','reset-dismissed'] };
  }
  return {
    snapshot,
    async savePreferences({ revision, preferences }) { await store.writePreferences(revision, preferences); return snapshot(); },
    async feedback({ revision, articleId, action }) {
      const data = await store.read();
      if (data.preferences.revision !== revision) throw Object.assign(new Error('Preferences changed'), { code: 'CONFLICT' });
      if (!['not-interested','less-topic','reset-dismissed'].includes(action)) throw Object.assign(new Error('Unknown feedback action'), { code: 'INVALID' });
      if (action !== 'reset-dismissed' && !data.edition?.stories?.some(s => s.id === articleId)) throw Object.assign(new Error('Unknown article'), { code: 'INVALID' });
      if (action === 'not-interested') data.feedback.dismissedArticleIds = [...new Set([...data.feedback.dismissedArticleIds, articleId])];
      if (action === 'reset-dismissed') data.feedback.dismissedArticleIds = [];
      if (action === 'less-topic') {
        const story = data.edition.stories.find(s => s.id === articleId);
        const preferences = structuredClone(data.preferences.value); preferences.topics[story.topic] = 'less';
        await store.writePreferences(revision, preferences);
      }
      await store.writeFeedback(data.feedback); return snapshot();
    },
    async prepare() {
      if (busy) throw Object.assign(new Error('Preparation already running'), { code: 'BUSY' });
      busy = true;
      try {
        const data = await store.read(); if (data.preferenceError) throw Object.assign(new Error(data.preferenceError), { code: 'INVALID' });
        const collection = await sources.collect(data.preferences.value.sources);
        const day = now().toISOString().slice(0,10);
        const stories = selectEdition(collection.articles, data.preferences.value, data.feedback.dismissedArticleIds);
        const edition = { day, mode: 'source', generatedAt: now().toISOString(), stories, warnings: collection.warnings };
        await store.writeEdition(edition); return snapshot();
      } finally { busy = false; }
    },
    async stop() { return snapshot(); },
    async close() {}
  };
}
