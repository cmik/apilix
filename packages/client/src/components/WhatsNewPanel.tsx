import { useApp } from '../store';
import { APP_VERSION, releaseNotesUrl, releasesToShow, wikiUrl } from '../utils/whatsNew';

const linkClass = 'text-orange-400 hover:text-orange-300 hover:underline';

/** Content of the "What's new" tab. */
export default function WhatsNewPanel() {
  const { state } = useApp();
  const releases = releasesToShow(state.whatsNew?.since ?? null, APP_VERSION);
  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-slate-950">
      <div className="max-w-3xl mx-auto px-6 py-8">
        <h1 className="text-xl font-semibold text-slate-100">What's new in Apilix</h1>
        <p className="mt-1 text-sm text-slate-400">You are using version {APP_VERSION}.</p>
        {releases.map(r => (
          <section key={r.version} className="mt-8" aria-label={`Version ${r.version}`}>
            <div className="flex items-baseline justify-between gap-4 border-b border-slate-800 pb-2">
              <h2 className="text-sm font-mono text-slate-300">v{r.version}</h2>
              <a href={releaseNotesUrl(r.version)} target="_blank" rel="noopener noreferrer" className={`text-xs ${linkClass}`}>Full release notes</a>
            </div>
            <ul className="mt-4 space-y-3">
              {r.items.map(item => (
                <li key={item.title} className="rounded-lg border border-slate-700 bg-slate-900 p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-medium text-slate-100">{item.title}</h3>
                    {item.behaviorChange && (
                      <span className="rounded border border-orange-500/60 px-1.5 py-0.5 text-[10px] text-orange-400">Changes existing behavior</span>
                    )}
                  </div>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-400">{item.text}</p>
                  <a href={wikiUrl(item.wiki)} target="_blank" rel="noopener noreferrer" aria-label={`Learn more: ${item.title}`} className={`mt-2 inline-block text-xs ${linkClass}`}>Learn more</a>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {releases.length === 0 && <p className="mt-8 text-sm text-slate-400">Nothing to show for this version.</p>}
      </div>
    </div>
  );
}
