import type { AppCollection, CollectionItem, RunPreset } from '../types';
import { DEFAULT_PRESET_OPTIONS, MAX_NAME, MAX_PRESETS, buildPreset, presetNameTaken, presetsOf, withPresets } from './runPresets';
import type { PresetRunOptions } from './runPresets';

export interface RequestChoice { id: string; name: string; /** Folders it sits in, "A / B"; empty at the top. */ folder: string }

/** The requests of a collection in tree order, each with the folders it sits in. */
export function listRequestChoices(items: CollectionItem[]): RequestChoice[] {
  const out: RequestChoice[] = [];
  const walk = (nodes: CollectionItem[], path: string[]) => {
    for (const it of nodes) {
      if (it.item) walk(it.item, [...path, it.name]);
      else if (it.request && it.id) out.push({ id: it.id, name: it.name, folder: path.join(' / ') });
    }
  };
  walk(items, []);
  return out;
}

export interface NewPresetInput {
  name: string;
  /** Selected request ids, in any order (the preset keeps tree order). */
  requestIds: string[];
  iterations: number;
  delay: number;
}

export type NewPresetResult = { ok: true; collection: AppCollection; preset: RunPreset } | { ok: false; error: string };

/** Add a preset made from a name, a set of requests and two options to a collection (what the Runner's "Save preset" stores). */
export function addPresetToCollection(collection: AppCollection, input: NewPresetInput, id: string): NewPresetResult {
  const name = input.name.trim();
  const presets = presetsOf(collection);
  if (!name) return { ok: false, error: 'Give the preset a name.' };
  if (name.length > MAX_NAME) return { ok: false, error: `The name is limited to ${MAX_NAME} characters.` };
  if (presetNameTaken(presets, name)) return { ok: false, error: 'Another preset of this collection has this name.' };
  if (presets.length >= MAX_PRESETS) return { ok: false, error: `A collection holds at most ${MAX_PRESETS} presets.` };
  const wanted = new Set(input.requestIds);
  const ordered = listRequestChoices(collection.item).map(r => r.id).filter(rid => wanted.has(rid));
  if (ordered.length === 0) return { ok: false, error: 'Select at least one request.' };
  const options: PresetRunOptions = {
    ...DEFAULT_PRESET_OPTIONS,
    iterations: clampInt(input.iterations, 1, 100, 1),
    delay: clampInt(input.delay, 0, 5000, 0),
  };
  const preset = buildPreset(id, name, collection, ordered, options);
  if (!preset) return { ok: false, error: 'The preset could not be created.' };
  // append to what is stored: presets the sanitiser would not keep (and their extra fields) are left as they are
  const stored = Array.isArray(collection.apilix?.presets) ? (collection.apilix!.presets as RunPreset[]) : [];
  return { ok: true, collection: withPresets(collection, [...stored, preset]), preset };
}

function clampInt(v: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : fallback;
}

/** The collection without these presets (used to undo a preset made in a schedule form that was then cancelled). */
export function removePresets(collection: AppCollection, ids: ReadonlySet<string>): AppCollection {
  const stored = Array.isArray(collection.apilix?.presets) ? (collection.apilix!.presets as RunPreset[]) : [];
  const kept = stored.filter(p => !ids.has(p.id));
  return kept.length === stored.length ? collection : withPresets(collection, kept);
}
