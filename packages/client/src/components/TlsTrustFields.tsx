import VarInput from './VarInput';
import type { VariableSuggestion } from '../utils/variableAutocomplete';

interface Props {
  idPrefix: string;
  sslRejectUnauthorized?: boolean;
  sslCAPath?: string;
  onChange: (next: { sslRejectUnauthorized?: boolean; sslCAPath?: string }) => void;
  variableSuggestions?: VariableSuggestion[];
}

/** Trust settings of a TLS database connection: CA file and "accept invalid certificates". */
export default function TlsTrustFields({ idPrefix, sslRejectUnauthorized, sslCAPath, onChange, variableSuggestions }: Props) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <input
          id={`${idPrefix}-ssl-insecure`}
          type="checkbox"
          checked={sslRejectUnauthorized === false}
          onChange={e => onChange({ sslRejectUnauthorized: !e.target.checked })}
          className="accent-orange-500"
        />
        <label htmlFor={`${idPrefix}-ssl-insecure`} className="text-sm text-slate-300">
          Accept invalid certificates <span className="text-slate-500">(self-signed or unknown CA: not recommended, prefer the CA file below)</span>
        </label>
      </div>
      <div>
        <label className="block text-xs font-medium text-slate-400 mb-1">CA File Path (optional)</label>
        <VarInput
          value={sslCAPath || ''}
          onChange={v => onChange({ sslCAPath: v })}
          variableSuggestions={variableSuggestions}
          placeholder="/path/to/ca.pem"
          className="w-full bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-200 focus:outline-none focus:border-orange-500"
        />
        <div className="mt-1 text-[10px] text-slate-500">The CA certificates from Settings are trusted too.</div>
      </div>
    </div>
  );
}
