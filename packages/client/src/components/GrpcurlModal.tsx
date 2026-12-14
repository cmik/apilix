import { useEffect, useState } from 'react';

/** The grpcurl command of a gRPC request (the Code button of an HTTP request has no meaning for gRPC). */
export default function GrpcurlModal({ command, shortService, reflected, onClose }: { command: string; shortService?: boolean; reflected?: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  async function copy() {
    try { await navigator.clipboard.writeText(command); setCopied(true); } catch { /* clipboard unavailable */ }
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-label="grpcurl" className="bg-slate-800 border border-slate-600 rounded-lg shadow-2xl w-full max-w-3xl mx-4 flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700 shrink-0">
          <h3 className="text-sm font-semibold text-slate-200">grpcurl</h3>
          <button onClick={onClose} aria-label="Close" className="text-slate-500 hover:text-slate-300 text-xl leading-none">×</button>
        </div>
        <div className="p-4 overflow-auto">
          <pre className="bg-slate-900 border border-slate-700 rounded p-3 text-xs text-slate-200 whitespace-pre-wrap break-all" data-testid="grpcurl-command">{command}</pre>
          <p className="text-xs text-slate-500 mt-3">Save the text of the Proto tab under the file name used after <code className="text-orange-400">-proto</code> (imports next to it); certificates are referenced by file name (<code className="text-orange-400">ca.pem</code>, <code className="text-orange-400">client.pem</code>, <code className="text-orange-400">client.key</code>: create them from the Settings tab or your certificate settings). Headers typed on the request and the inherited authorization are included; headers added by scripts are not.</p>
          {reflected && <p className="text-xs text-slate-400 mt-2" role="note">The schema of this request was read by server reflection: the command has no <code className="text-orange-400">-proto</code> and needs the server to have reflection enabled.</p>}
          {shortService && <p className="text-xs text-amber-400 mt-2" role="status">grpcurl needs the full service name (with its package); the request uses a short name.</p>}
          <button onClick={() => void copy()} className="mt-3 px-3 py-1.5 text-xs rounded bg-orange-600 hover:bg-orange-500 text-white">{copied ? 'Copied' : 'Copy'}</button>
        </div>
      </div>
    </div>
  );
}
