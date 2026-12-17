// Holds the search index of the knowledge base in a background thread, so
// building it (under a second for a million words) never freezes the panel.
//   { type: 'index', id, docs }            -> { id, passages, ms }
//   { type: 'search', id, query, context, budget } -> { id, passages, matches }
//   passages: what goes to the AI; matches: what the panel shows word for word

import { buildIndex, findMatches, searchIndex } from './knowledge.js';

let index = null;

self.onmessage = ({ data }) => {
  try {
    if (data.type === 'index') {
      const started = performance.now();
      index = buildIndex(data.docs);
      self.postMessage({ id: data.id, passages: index.chunks.length, ms: Math.round(performance.now() - started) });
    } else if (data.type === 'search') {
      const passages = index && data.budget ? searchIndex(index, data.query, data.budget, data.context) : [];
      const matches = index ? findMatches(index, data.query) : [];
      self.postMessage({ id: data.id, passages, matches });
    }
  } catch (err) {
    self.postMessage({ id: data.id, error: err.message });
  }
};
