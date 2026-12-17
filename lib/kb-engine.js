// The panel's side of the knowledge base: loads the documents' text and
// gives each answer its knowledge context.
//   small knowledge base: the whole text goes to the AI, the same string every time
//   big knowledge base:   the best passages go to the AI
// Both are numbered sources (S1, S2…), so answers can cite them as evidence.
// Either way the index in kb-worker.js also finds the passages the panel shows
// word for word ("From your notes").

import { numberSources } from './evidence.js';
import { BUDGETS, FULL_LIMIT, loadTexts, totalChars, wholeParts } from './knowledge.js';

export class KnowledgeEngine {
  constructor({ onStatus } = {}) {
    this.onStatus = onStatus || (() => {});
    this.whole = null; // { text, sources } of a small knowledge base
    this.worker = null;
    this.ready = Promise.resolve();
    this.pending = new Map();
    this.nextId = 0;
    this.version = 0;
    this.status = { state: 'empty' };
  }

  setStatus(status) {
    this.status = status;
    this.onStatus(status);
  }

  call(message) {
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id });
    });
  }

  startWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./kb-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      const waiting = this.pending.get(data.id);
      if (!waiting) return;
      this.pending.delete(data.id);
      if (data.error) waiting.reject(new Error(data.error));
      else waiting.resolve(data);
    };
  }

  // Called when the list of documents changes.
  async load(meta) {
    const version = (this.version += 1);
    const docs = meta.enabled ? meta.docs : [];
    this.whole = null;
    if (!docs.length) {
      this.setStatus({ state: 'empty' });
      return;
    }
    const texts = await loadTexts(docs);
    if (version !== this.version) return;
    const small = totalChars(texts) <= FULL_LIMIT;
    this.whole = small ? numberSources(wholeParts(texts)) : null;
    this.startWorker();
    this.setStatus({ state: small ? 'whole' : 'indexing' });
    this.ready = this.call({ type: 'index', docs: texts }).then(
      ({ passages, ms }) => {
        if (version === this.version && !small) this.setStatus({ state: 'indexed', passages, ms });
      },
      (err) => this.setStatus({ state: 'error', message: err.message }),
    );
    await this.ready;
  }

  // { text, mode: 'none' | 'full' | 'relevant', parts, matches, sources }
  async context({ query, context, budget }) {
    const none = { text: '', mode: 'none', parts: 0, matches: [], sources: [] };
    if (!this.worker || !['whole', 'indexing', 'indexed'].includes(this.status.state)) return none;
    await this.ready;
    const { passages, matches } = await this.call({
      type: 'search',
      query,
      context,
      budget: this.whole ? 0 : BUDGETS[budget] || BUDGETS.small,
    });
    if (this.whole) return { ...this.whole, mode: 'full', parts: 0, matches };
    if (!passages.length) return none;
    return { ...numberSources(passages), mode: 'relevant', parts: passages.length, matches };
  }
}
