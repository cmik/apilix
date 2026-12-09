import { useState, useRef, useMemo } from 'react';
import { useApp, generateId } from '../store';
import { parseCurlCommand } from '../utils/curlUtils';
import { parseHurlFile } from '../utils/hurlUtils';
import { quarantineItems } from '../utils/scriptQuarantine';
import {
  parseOpenApiSpec,
  parseOpenApiSpecWithPreview,
  type OpenApiImportOptions,
  type OpenApiRequestPreview,
} from '../utils/openApiUtils';
import { parseHarFile } from '../utils/harUtils';
import { parseWsdlToCollection } from '../utils/wsdlUtils';
import { fetchWsdl } from '../api';
import { useToast } from './Toast';
import SmartImportPanel from './SmartImportPanel';
import { useImportFile } from '../utils/useImportFile';
import type { CollectionItem, CollectionAuth, CollectionBody } from '../types';

interface ImportModalProps {
  onClose: () => void;
}

function nameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : u.hostname;
  } catch {
    return 'Imported Request';
  }
}

type PasteFormat = 'json' | 'curl' | 'hurl' | 'openapi' | 'har' | 'wsdl';

const PASTE_FORMAT_OPTIONS: Array<{ value: PasteFormat; label: string }> = [
  { value: 'json', label: 'Postman JSON' },
  { value: 'curl', label: 'cURL' },
  { value: 'hurl', label: 'HURL' },
  { value: 'openapi', label: 'OpenAPI' },
  { value: 'har', label: 'HAR' },
  { value: 'wsdl', label: 'WSDL' },
];

const PASTE_EXAMPLES: Record<PasteFormat, string> = {
  json: '{\n  "info": {\n    "name": "My Collection",\n    "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"\n  },\n  "item": []\n}',
  curl: `curl -X POST https://api.example.com/users \\
  -H 'Content-Type: application/json' \\
  -d '{"name":"Alice"}'`,
  hurl: `GET https://api.example.com/users
Authorization: Bearer {{token}}

HTTP *


POST https://api.example.com/users
Content-Type: application/json

{"name":"Alice"}

HTTP *`,
  openapi: `openapi: 3.0.0
info:
  title: My API
  version: 1.0.0
paths:
  /users:
    get:
      summary: List users
      tags: [Users]`,
  har: '{\n  "log": {\n    "entries": [\n      { "request": { "method": "GET", "url": "https://api.example.com/users" } }\n    ]\n  }\n}',
  wsdl: `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://schemas.xmlsoap.org/wsdl/"
             xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
             targetNamespace="http://example.com/service">
  <!-- Paste WSDL here -->
</definitions>`,
};

const PASTE_LABELS: Record<PasteFormat, string> = {
  json: 'Paste Postman Collection, Environment, or Insomnia export (v4 JSON / v5 YAML)',
  curl: 'Paste cURL command',
  hurl: 'Paste HURL content',
  openapi: 'Paste OpenAPI or Swagger spec',
  har: 'Paste HAR JSON',
  wsdl: 'Paste WSDL XML',
};

export default function ImportModal({ onClose }: ImportModalProps) {
  const { state, dispatch } = useApp();
  const toast = useToast();
  const importFile = useImportFile();
  const [tab, setTab] = useState<'file' | 'url' | 'paste' | 'smart'>('file');
  const [pasteFormat, setPasteFormat] = useState<PasteFormat>('json');
  const [pasteText, setPasteText] = useState('');
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [urlLoading, setUrlLoading] = useState(false);
  const [urlEnableRequestSelection, setUrlEnableRequestSelection] = useState(false);
  const [urlEnableHostRewrite, setUrlEnableHostRewrite] = useState(false);
  const [urlOpenApiPreviewRequests, setUrlOpenApiPreviewRequests] = useState<OpenApiRequestPreview[] | null>(null);
  const [urlOpenApiHosts, setUrlOpenApiHosts] = useState<string[]>([]);
  const [urlFetchedText, setUrlFetchedText] = useState<string | null>(null);
  const [urlFetchedFilename, setUrlFetchedFilename] = useState<string | undefined>(undefined);
  const [urlFetchedSourceUrl, setUrlFetchedSourceUrl] = useState<string | undefined>(undefined);
  const [urlSelectedRequestIds, setUrlSelectedRequestIds] = useState<Set<string>>(new Set());
  const [urlRequestFilter, setUrlRequestFilter] = useState('');
  const [urlHostRewriteValues, setUrlHostRewriteValues] = useState<Record<string, string>>({});
  const [targetCollectionId, setTargetCollectionId] = useState<string>(
    state.collections[0]?._id ?? ''
  );

  function clearUrlOpenApiPreview() {
    setUrlOpenApiPreviewRequests(null);
    setUrlOpenApiHosts([]);
    setUrlFetchedText(null);
    setUrlFetchedFilename(undefined);
    setUrlFetchedSourceUrl(undefined);
    setUrlSelectedRequestIds(new Set());
    setUrlRequestFilter('');
    setUrlHostRewriteValues({});
  }

  async function parseAndImport(
    text: string,
    filename?: string,
    sourceUrl?: string,
    openApiOptions?: OpenApiImportOptions,
  ) {
    setError(null);
    const ok = await importFile(text, filename, sourceUrl, targetCollectionId, openApiOptions);
    if (ok) onClose();
  }

  function looksLikeWsdlUrl(url: string): boolean {
    const lower = url.toLowerCase();
    return lower.includes('?wsdl') || lower.includes('&wsdl') || lower.endsWith('.wsdl');
  }

  async function handleUrlImport() {
    setUrlError(null);
    if (!urlInput.trim()) {
      setUrlError('Please enter a URL.');
      return;
    }
    let url: string;
    try {
      url = new URL(urlInput.trim()).toString();
    } catch {
      setUrlError('Invalid URL.');
      return;
    }
    setUrlLoading(true);
    try {
      let text: string;
      const filename = new URL(url).pathname.split('/').pop() || '';
      if (looksLikeWsdlUrl(url)) {
        // Route WSDL fetches through the server proxy to avoid CORS
        text = await fetchWsdl(url);
      } else {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        text = await response.text();
      }

      if (urlEnableRequestSelection || urlEnableHostRewrite) {
        try {
          const parsed = parseOpenApiSpecWithPreview(text, filename);
          const ids = new Set(parsed.requestPreviews.map(req => req.id));
          const rewriteDefaults: Record<string, string> = {};
          parsed.detectedHosts.forEach(host => { rewriteDefaults[host] = ''; });

          setUrlOpenApiPreviewRequests(parsed.requestPreviews);
          setUrlOpenApiHosts(parsed.detectedHosts);
          setUrlSelectedRequestIds(ids);
          setUrlHostRewriteValues(rewriteDefaults);
          setUrlFetchedText(text);
          setUrlFetchedFilename(filename);
          setUrlFetchedSourceUrl(url);
          setUrlRequestFilter('');
          setUrlLoading(false);
          return;
        } catch {
          clearUrlOpenApiPreview();
          toast.info('URL is not an OpenAPI spec — importing without preview options.');
        }
      }

      setUrlLoading(false);
      await parseAndImport(text, filename, url);
    } catch (e) {
      setUrlLoading(false);
      const msg = `Failed to fetch: ${(e as Error).message}`;
      setUrlError(msg); toast.error(msg);
    }
  }

  function toggleUrlPreviewRequest(requestId: string) {
    setUrlSelectedRequestIds(prev => {
      const next = new Set(prev);
      if (next.has(requestId)) next.delete(requestId);
      else next.add(requestId);
      return next;
    });
  }

  async function handleUrlPreviewImport() {
    if (!urlFetchedText) {
      setUrlError('No fetched OpenAPI content found. Fetch the URL again.');
      return;
    }

    const options: OpenApiImportOptions = {};
    if (urlEnableRequestSelection) {
      options.selectedRequestIds = Array.from(urlSelectedRequestIds);
      if (options.selectedRequestIds.length === 0) {
        setUrlError('Select at least one request to import.');
        return;
      }
    }

    if (urlEnableHostRewrite && urlOpenApiHosts.length > 0) {
      options.hostReplacements = urlOpenApiHosts
        .map(from => ({ from, to: (urlHostRewriteValues[from] || '').trim() }))
        .filter(rule => rule.to.length > 0);
    }

    await parseAndImport(urlFetchedText, urlFetchedFilename, urlFetchedSourceUrl, options);
  }

  function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    Array.from(files).forEach(file => {
      const reader = new FileReader();
      reader.onload = async e => {
        const text = e.target?.result as string;
        await parseAndImport(text, file.name);
      };
      reader.readAsText(file);
    });
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    handleFiles(e.dataTransfer.files);
  }

  function handlePasteFormatChange(nextFormat: PasteFormat) {
    setPasteFormat(nextFormat);
    setPasteError(null);
    setError(null);
  }

  async function handlePasteImport() {
    setPasteError(null);
    setError(null);

    if (!pasteText.trim()) {
      setPasteError('Paste content to import.');
      return;
    }

    if (pasteFormat === 'json') {
      await parseAndImport(pasteText);
      return;
    }

    if (pasteFormat === 'curl') {
      const parsed = parseCurlCommand(pasteText);
      if (!parsed) {
        setPasteError('Could not parse cURL command. Make sure it starts with "curl".');
        return;
      }
      const col = state.collections.find(c => c._id === targetCollectionId);
      if (!col) {
        setPasteError('Please select a target collection.');
        return;
      }

      const auth: CollectionAuth | undefined = parsed.authType === 'basic'
        ? {
            type: 'basic',
            basic: [
              { key: 'username', value: parsed.authBasicUser },
              { key: 'password', value: parsed.authBasicPass },
            ],
          }
        : undefined;

      const body: CollectionBody | undefined = parsed.bodyMode !== 'none'
        ? {
            mode: parsed.bodyMode,
            raw: parsed.bodyMode === 'raw' ? parsed.bodyRaw : undefined,
            urlencoded: parsed.bodyMode === 'urlencoded' ? parsed.bodyUrlEncoded : undefined,
            formdata: parsed.bodyMode === 'formdata' ? parsed.bodyFormData : undefined,
            options: parsed.bodyMode === 'raw' ? { raw: { language: parsed.bodyRawLang } } : undefined,
          }
        : undefined;

      const newItem: CollectionItem = {
        id: generateId(),
        name: nameFromUrl(parsed.url),
        request: {
          method: parsed.method,
          url: { raw: parsed.url },
          header: parsed.headers.map(h => ({ key: h.key, value: h.value })),
          body,
          auth,
        },
      };

      dispatch({ type: 'UPDATE_COLLECTION', payload: { ...col, item: [...col.item, newItem] } });
      toast.success(`Request "${newItem.name}" added to "${col.info.name}".`);
      onClose();
      return;
    }

    if (pasteFormat === 'hurl') {
      const items = quarantineItems(parseHurlFile(pasteText));
      if (items.length === 0) {
        setPasteError('No valid HURL requests found. Make sure each entry starts with a method line like "GET https://…".');
        return;
      }
      const col = state.collections.find(c => c._id === targetCollectionId);
      if (col) {
        dispatch({ type: 'UPDATE_COLLECTION', payload: { ...col, item: [...col.item, ...items] } });
        toast.success(`${items.length} request(s) added to "${col.info.name}".`);
      } else {
        const newColId = generateId();
        dispatch({
          type: 'ADD_COLLECTION',
          payload: {
            _id: newColId,
            info: {
              name: 'HURL Import',
              schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
            },
            item: items,
          },
        });
        toast.success(`Collection "HURL Import" with ${items.length} request(s) created.`);
      }
      onClose();
      return;
    }

    if (pasteFormat === 'openapi') {
      try {
        const { collectionName, items, collectionAuth } = parseOpenApiSpec(pasteText);
        const newColId = generateId();
        dispatch({
          type: 'ADD_COLLECTION',
          payload: {
            _id: newColId,
            info: {
              name: collectionName,
              schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
            },
            item: items,
            ...(collectionAuth && { auth: collectionAuth }),
          },
        });
        const total = items.reduce((sum, i) => sum + (i.item ? i.item.length : 1), 0);
        toast.success(`Collection "${collectionName}" with ${total} request(s) imported!`);
        onClose();
      } catch (e) {
        setPasteError(`Parse error: ${(e as Error).message}`);
      }
      return;
    }

    if (pasteFormat === 'wsdl') {
      try {
        const { collectionName, items } = parseWsdlToCollection(pasteText);
        const newColId = generateId();
        dispatch({
          type: 'ADD_COLLECTION',
          payload: {
            _id: newColId,
            info: {
              name: collectionName,
              schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
            },
            item: items,
          },
        });
        const total = items.length;
        toast.success(`Collection "${collectionName}" with ${total} operation(s) imported from WSDL!`);
        onClose();
      } catch (e) {
        setPasteError(`WSDL parse error: ${(e as Error).message}`);
      }
      return;
    }

    try {
      const items = parseHarFile(pasteText);
      if (items.length === 0) {
        setPasteError('No requests found in the HAR data.');
        return;
      }
      const newColId = generateId();
      dispatch({
        type: 'ADD_COLLECTION',
        payload: {
          _id: newColId,
          info: {
            name: 'HAR Import',
            schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
          },
          item: items,
        },
      });
      const total = items.reduce((sum, i) => sum + (i.item ? i.item.length : 1), 0);
      toast.success(`Collection "HAR Import" with ${total} request(s) created.`);
      onClose();
    } catch (e) {
      setPasteError((e as Error).message);
    }
  }

  const filteredUrlPreviewRequests = useMemo(
    () => (urlOpenApiPreviewRequests ?? []).filter(req => {
      if (!urlRequestFilter.trim()) return true;
      const needle = urlRequestFilter.toLowerCase();
      return (
        req.name.toLowerCase().includes(needle) ||
        req.path.toLowerCase().includes(needle) ||
        req.method.toLowerCase().includes(needle) ||
        (req.tag?.toLowerCase().includes(needle) ?? false)
      );
    }),
    [urlOpenApiPreviewRequests, urlRequestFilter],
  );

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-slate-800 border border-slate-600 rounded-lg w-[540px] max-h-[80vh] flex flex-col shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-slate-600">
          <h2 className="text-white font-semibold text-lg">Import</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-white text-xl leading-none">×</button>
        </div>

        {/* Tabs */}
        <div className="flex border-b border-slate-600 overflow-x-auto">
          {(['file', 'url', 'paste', 'smart'] as const).map(t => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`px-5 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                tab === t
                  ? 'text-orange-400 border-b-2 border-orange-400 -mb-px'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t === 'file' ? 'Upload File' : t === 'url' ? 'URL' : t === 'paste' ? 'Paste' : 'From docs'}
            </button>
          ))}
        </div>

        <div className="p-4 overflow-y-auto flex-1">
          {tab === 'file' && (
            <div
              onDrop={handleDrop}
              onDragOver={e => e.preventDefault()}
              onClick={() => fileRef.current?.click()}
              className="border-2 border-dashed border-slate-600 hover:border-orange-500 rounded-lg p-10 text-center cursor-pointer transition-colors"
            >
              <div className="text-4xl mb-3">📂</div>
              <p className="text-slate-300 font-medium">Click to browse or drag & drop</p>
              <p className="text-slate-500 text-sm mt-1">Postman Collection v2.1 JSON, Environment JSON, Insomnia export (.json / .yaml), OpenAPI/Swagger (.yaml/.yml/.json), HURL (.hurl), HAR (.har), or WSDL (.wsdl)</p>
              <input
                ref={fileRef}
                type="file"
                accept=".json,.hurl,.yaml,.yml,.har,.wsdl,.xml"
                multiple
                className="hidden"
                onChange={e => handleFiles(e.target.files)}
              />
            </div>
          )}

          {tab === 'url' && (
            <div className="flex flex-col gap-3">
              <p className="text-slate-400 text-xs bg-slate-900/50 border border-slate-700 rounded p-2 leading-relaxed">
                Enter a public URL pointing to a Postman Collection, Environment JSON, Insomnia export, OpenAPI/Swagger spec, HURL file, HAR file, or WSDL. WSDL URLs (ending in <code className="text-orange-400">?WSDL</code>) are fetched via the local proxy to avoid CORS.
              </p>

              <div className="flex flex-col gap-2 bg-slate-900/30 border border-slate-700 rounded p-3">
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={urlEnableRequestSelection}
                    onChange={e => {
                      setUrlEnableRequestSelection(e.target.checked);
                      setUrlError(null);
                      clearUrlOpenApiPreview();
                    }}
                    className="accent-orange-500"
                  />
                  Select requests before import (OpenAPI only)
                </label>
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={urlEnableHostRewrite}
                    onChange={e => {
                      setUrlEnableHostRewrite(e.target.checked);
                      setUrlError(null);
                      clearUrlOpenApiPreview();
                    }}
                    className="accent-orange-500"
                  />
                  Rewrite hosts before import (OpenAPI only)
                </label>
              </div>

              <div className="flex gap-2">
                <input
                  type="url"
                  value={urlInput}
                  onChange={e => {
                    setUrlInput(e.target.value);
                    setUrlError(null);
                    clearUrlOpenApiPreview();
                  }}
                  onKeyDown={e => { if (e.key === 'Enter') handleUrlImport(); }}
                  placeholder="https://example.com/collection.json"
                  className="flex-1 bg-slate-900 border border-slate-600 rounded px-3 py-2 text-slate-100 text-sm focus:outline-none focus:border-orange-500"
                />
                <button
                  onClick={handleUrlImport}
                  disabled={urlLoading}
                  className="px-4 py-2 bg-orange-600 hover:bg-orange-500 disabled:bg-slate-600 text-white rounded text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {urlLoading ? 'Fetching…' : ((urlEnableRequestSelection || urlEnableHostRewrite) ? 'Fetch' : 'Import')}
                </button>
              </div>

              {urlOpenApiPreviewRequests && (
                <div className="flex flex-col gap-3 border border-slate-700 rounded p-3 bg-slate-900/40">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-slate-300">
                      OpenAPI preview ready. Tree and auth settings will be kept for imported requests.
                    </p>
                    <button
                      onClick={clearUrlOpenApiPreview}
                      className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
                    >
                      Clear preview
                    </button>
                  </div>

                  {urlEnableRequestSelection && (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center gap-2">
                        <input
                          value={urlRequestFilter}
                          onChange={e => setUrlRequestFilter(e.target.value)}
                          placeholder="Filter requests by name, method, path, or tag"
                          className="flex-1 bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
                        />
                        <button
                          onClick={() => setUrlSelectedRequestIds(new Set(filteredUrlPreviewRequests.map(req => req.id)))}
                          className="text-xs text-orange-400 hover:text-orange-300 transition-colors"
                        >
                          Select all
                        </button>
                        <button
                          onClick={() => setUrlSelectedRequestIds(new Set())}
                          className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
                        >
                          Clear
                        </button>
                      </div>

                      <div className="max-h-56 overflow-y-auto border border-slate-700 rounded bg-slate-900/60">
                        {filteredUrlPreviewRequests.map(req => (
                          <label key={req.id} className="flex items-center gap-2 px-2 py-1.5 border-b border-slate-800 last:border-b-0 hover:bg-slate-800/70 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={urlSelectedRequestIds.has(req.id)}
                              onChange={() => toggleUrlPreviewRequest(req.id)}
                              className="accent-orange-500"
                            />
                            <span className="text-[11px] font-mono font-semibold text-orange-300 w-16 shrink-0">{req.method}</span>
                            <span className="text-xs text-slate-200 truncate flex-1">{req.path}</span>
                            {req.tag && <span className="text-[11px] text-slate-400 truncate max-w-[120px]">{req.tag}</span>}
                          </label>
                        ))}
                        {filteredUrlPreviewRequests.length === 0 && (
                          <p className="text-xs text-slate-500 italic px-3 py-2">No requests match the filter.</p>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-400">
                        {urlSelectedRequestIds.size} request(s) selected
                      </p>
                    </div>
                  )}

                  {urlEnableHostRewrite && urlOpenApiHosts.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <p className="text-xs text-slate-300">Host replacements</p>
                      {urlOpenApiHosts.map(host => (
                        <div key={host} className="grid grid-cols-[1fr_16px_1fr] items-center gap-2">
                          <input
                            value={host}
                            disabled
                            className="bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-xs text-slate-400"
                          />
                          <span className="text-slate-500 text-xs text-center">→</span>
                          <input
                            value={urlHostRewriteValues[host] ?? ''}
                            onChange={e => setUrlHostRewriteValues(prev => ({ ...prev, [host]: e.target.value }))}
                            placeholder="https://new-host.tld or {{baseUrl}}"
                            className="bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-orange-500"
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  {urlEnableHostRewrite && urlOpenApiHosts.length === 0 && (
                    <p className="text-xs text-slate-500 italic">No absolute hosts detected in requests.</p>
                  )}

                  <div className="flex justify-end">
                    <button
                      onClick={handleUrlPreviewImport}
                      disabled={urlEnableRequestSelection && urlSelectedRequestIds.size === 0}
                      className="px-4 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-40 disabled:cursor-not-allowed text-white rounded text-sm font-medium transition-colors"
                    >
                      Import Previewed Requests
                    </button>
                  </div>
                </div>
              )}

              {urlError && (
                <p className="text-red-400 text-sm bg-red-900/20 border border-red-700 rounded p-2">{urlError}</p>
              )}
            </div>
          )}

          {tab === 'paste' && (
            <div className="flex flex-col gap-3">
              <p className="text-slate-400 text-xs bg-slate-900/50 border border-slate-700 rounded p-2 leading-relaxed">
                Select the pasted format, then edit or replace the example below. JSON, cURL, HURL, OpenAPI, and HAR imports all run from this tab.
              </p>
              <div className="flex flex-col gap-1">
                <label className="text-slate-400 text-sm">Format</label>
                <select
                  value={pasteFormat}
                  onChange={e => handlePasteFormatChange(e.target.value as PasteFormat)}
                  className="bg-slate-700 border border-slate-600 rounded px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
                >
                  {PASTE_FORMAT_OPTIONS.map(option => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              </div>
              {(pasteFormat === 'curl' || pasteFormat === 'hurl') && (
                state.collections.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <label className="text-slate-400 text-sm">Target collection</label>
                    <select
                      value={targetCollectionId}
                      onChange={e => setTargetCollectionId(e.target.value)}
                      className="bg-slate-700 border border-slate-600 rounded px-3 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-orange-500"
                    >
                      {state.collections.map(c => (
                        <option key={c._id} value={c._id}>{c.info.name}</option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <p className="text-amber-400 text-sm bg-amber-900/20 border border-amber-700 rounded p-3">
                    {pasteFormat === 'curl'
                      ? 'No collections found. Create a collection first, then import a cURL command into it.'
                      : 'No collections found. HURL import will create a new collection automatically.'}
                  </p>
                )
              )}
              <label className="text-slate-400 text-sm">{PASTE_LABELS[pasteFormat]}</label>
              <textarea
                value={pasteText}
                onChange={e => {
                  setPasteText(e.target.value);
                  setPasteError(null);
                  setError(null);
                }}
                rows={12}
                spellCheck={false}
                className="w-full bg-slate-900 border border-slate-600 rounded p-3 text-slate-100 text-sm font-mono resize-none focus:outline-none focus:border-orange-500"
                placeholder={PASTE_EXAMPLES[pasteFormat]}
              />
              {(pasteFormat === 'json' ? error : pasteError) && (
                <p className="text-red-400 text-sm bg-red-900/20 border border-red-700 rounded p-2">{pasteFormat === 'json' ? error : pasteError}</p>
              )}
              <button
                onClick={handlePasteImport}
                className="self-end px-4 py-2 bg-orange-600 hover:bg-orange-500 text-white rounded text-sm font-medium transition-colors"
              >
                Import
              </button>
            </div>
          )}

          {tab === 'smart' && <SmartImportPanel onClose={onClose} />}

          {tab === 'file' && error && (
            <p className="mt-3 text-red-400 text-sm bg-red-900/20 border border-red-700 rounded p-2">{error}</p>
          )}
        </div>
      </div>
    </div>
  );
}
