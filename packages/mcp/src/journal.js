'use strict';

/**
 * Journal of what the agent changed (files mode): one JSON line per applied change in
 * <folder>/.apilix-journal/mcp-journal.jsonl: when, tool, target, what (names only, never values) and, for a
 * deletion, the `basis` the agent declared. In --app mode the app keeps its own journal (it is the one that writes).
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 5 * 1024 * 1024;

function createJournal({ dir, redactor, log = () => {} }) {
  const file = path.join(dir, '.apilix-journal', 'mcp-journal.jsonl');
  let failed = false;
  return {
    file,
    write({ tool, target, changes, basis }) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch { /* no journal yet */ }
        const entry = {
          at: new Date().toISOString(), tool, target: redactor ? redactor.text(String(target || ''), 300) : String(target || ''),
          changes: (Array.isArray(changes) ? changes : []).slice(0, 50).map((c) => (redactor ? redactor.text(String(c), 300) : String(c))),
          ...(basis ? { basis } : {}),
        };
        fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      } catch (e) {
        if (!failed) { failed = true; log(`warning: cannot write the journal (${e.code || e.message})`); }
      }
    },
  };
}

module.exports = { createJournal };
