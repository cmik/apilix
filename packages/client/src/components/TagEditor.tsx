import { useId, useState } from 'react';
import { normalizeTag, MAX_TAG, MAX_TAGS_PER_ITEM } from '../utils/itemTags';

interface Props {
  tags: string[];
  onChange: (tags: string[]) => void;
  /** Tags already used in the collection, offered as suggestions. */
  suggestions?: string[];
  /** Tags inherited from folders: shown, not editable. */
  inherited?: string[];
  label?: string;
}

/** Edit a list of tags as chips: Enter, comma or Tab adds, Backspace on an empty field removes the last one. */
export default function TagEditor({ tags, onChange, suggestions = [], inherited = [], label = 'Tags' }: Props) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const listId = useId();
  const full = tags.length >= MAX_TAGS_PER_ITEM;

  function add(raw: string): boolean {
    const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) return true;
    const next = [...tags];
    for (const part of parts) {
      const tag = normalizeTag(part);
      if (!tag) {
        setError(`"${part}" is not a valid tag: letters, digits and . _ : / - only, up to ${MAX_TAG} characters.`);
        return false;
      }
      if (!next.includes(tag)) {
        if (next.length >= MAX_TAGS_PER_ITEM) { setError(`At most ${MAX_TAGS_PER_ITEM} tags.`); break; }
        next.push(tag);
      }
    }
    if (next.length !== tags.length) onChange(next);
    return true;
  }

  function commit() {
    if (add(draft)) { setDraft(''); }
  }

  const offered = suggestions.filter(s => !tags.includes(s) && !inherited.includes(s));

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs text-slate-400 font-medium">{label}</label>
      <div className="flex flex-wrap items-center gap-1.5 bg-slate-800 border border-slate-600 rounded px-2 py-1.5 focus-within:border-orange-500">
        {inherited.map(tag => (
          <span key={`i-${tag}`} title="Inherited from a folder" className="text-xs px-1.5 py-0.5 rounded bg-slate-700/60 text-slate-400 border border-dashed border-slate-600">
            {tag}
          </span>
        ))}
        {tags.map(tag => (
          <span key={tag} className="flex items-center gap-1 text-xs pl-1.5 pr-1 py-0.5 rounded bg-orange-500/15 text-orange-300 border border-orange-500/30">
            {tag}
            <button
              type="button"
              aria-label={`Remove tag ${tag}`}
              onClick={() => onChange(tags.filter(t => t !== tag))}
              className="text-orange-300/70 hover:text-orange-200 leading-none"
            >
              ×
            </button>
          </span>
        ))}
        <input
          id={inputId}
          list={listId}
          value={draft}
          disabled={full}
          placeholder={full ? `${MAX_TAGS_PER_ITEM} tags max` : tags.length === 0 ? 'e.g. smoke, auth' : ''}
          onChange={e => { setDraft(e.target.value); setError(null); }}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ',' || (e.key === 'Tab' && draft.trim())) { e.preventDefault(); commit(); }
            else if (e.key === 'Backspace' && !draft && tags.length > 0) onChange(tags.slice(0, -1));
          }}
          onBlur={() => { if (draft.trim()) commit(); }}
          className="flex-1 min-w-[6rem] bg-transparent text-xs text-slate-100 focus:outline-none placeholder:text-slate-500"
        />
        <datalist id={listId}>
          {offered.map(s => <option key={s} value={s} />)}
        </datalist>
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
