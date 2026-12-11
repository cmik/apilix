import { useRef, useState } from 'react';
import TagEditor from './TagEditor';
import type { TagEditorHandle } from './TagEditor';
import { IconClose } from './Icons';

interface Props {
  kind: 'request' | 'folder';
  name: string;
  tags: string[];
  /** Tags of the folders above this item. */
  inherited: string[];
  suggestions: string[];
  onSave: (tags: string[]) => void;
  onClose: () => void;
}

/** Edit the tags of one request or folder. */
export default function ItemTagsModal({ kind, name, tags: initial, inherited, suggestions, onSave, onClose }: Props) {
  const [tags, setTags] = useState(initial);
  const editor = useRef<TagEditorHandle>(null);

  function save() {
    // Text still in the field counts; an invalid one keeps the dialog open with its error shown.
    const final = editor.current ? editor.current.flush() : tags;
    if (!final) return;
    onSave(final);
    onClose();
  }
  return (
    <div
      className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => { if (e.key === 'Escape') onClose(); }}
    >
      <div role="dialog" aria-label={`Tags of ${name}`} className="bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-[480px] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-700">
          <div className="min-w-0">
            <p className="text-xs text-slate-500 uppercase tracking-wider font-medium">{kind === 'folder' ? 'Folder' : 'Request'} · Tags</p>
            <h2 className="text-slate-100 font-semibold text-base mt-0.5 truncate">{name}</h2>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-slate-500 hover:text-slate-300 ml-4 p-1">
            <IconClose className="w-5 h-5" />
          </button>
        </div>
        <div className="p-5 flex flex-col gap-3">
          <TagEditor ref={editor} tags={tags} onChange={setTags} suggestions={suggestions} inherited={inherited} />
          <p className="text-xs text-slate-500">
            {kind === 'folder'
              ? 'Every request in this folder carries these tags too.'
              : inherited.length > 0 ? 'Dashed tags come from a folder and are edited there.' : null}
            {' '}Pick requests by tag in the Runner, or run them with <code className="text-slate-400">apilix run --tag</code>.
          </p>
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-slate-700">
          <button onClick={onClose} className="px-4 py-1.5 text-sm text-slate-400 hover:text-slate-200 transition-colors rounded">Cancel</button>
          <button
            onClick={save}
            className="px-4 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-sm rounded font-medium transition-colors"
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
