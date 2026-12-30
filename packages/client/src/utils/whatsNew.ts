import { isVersionGreater } from './versionUtils';

/**
 * The "What's new" tab, shown once after an update. Every released version needs an entry here (`items: []` when there
 * is nothing worth a tab): a test fails when the version of package.json has none. Newest first.
 */
export interface WhatsNewItem {
  title: string;
  text: string;
  /** Page of the wiki/ folder, with an optional heading: `Scripting#secret-variables`. */
  wiki: string;
  /** Something that worked before now behaves differently. */
  behaviorChange?: boolean;
}

export interface WhatsNewRelease {
  version: string;
  items: WhatsNewItem[];
}

export const RELEASES: WhatsNewRelease[] = [
  {
    version: '1.0.0-beta.42',
    items: [
      {
        title: 'Flows: wait, switch, clean up',
        text: 'Three new blocks: wait until a request gives what you expect, choose between several paths, and clean up at the end, also after a failure. Version 1.0.0-beta.41 cannot run a flow that uses them, and older versions remove flows from a shared workspace: update every device.',
        wiki: 'Flows#the-blocks',
      },
      {
        title: 'Flows: see what happens in a run',
        text: 'Pause on a block, look at the variables at each step, and open the last runs again. The values of the inputs are asked before a run, and a CSV or JSON file can give those of many runs.',
        wiki: 'Flows#run-a-flow',
      },
      {
        title: 'Flows: in the browser, on a phone, in a file',
        text: 'Flows now run in the web version without the local agent and can be edited on a phone. Give one to someone as a file, or export it to n8n.',
        wiki: 'Flows#give-a-flow-to-someone-else',
      },
      {
        title: 'Schedule a flow or a run in one click',
        text: 'Schedule… on a flow, or on a run of the Runner, opens the form already filled in. What is left is how often, and who to alert.',
        wiki: 'Flows#run-a-flow-on-a-schedule',
      },
      {
        title: 'Import your WSDL files again',
        text: 'Requests made from a WSDL could be wrong without any error: with some services the parameters were ignored. New imports are right; those you already have are not corrected.',
        wiki: 'Import-and-Export',
        behaviorChange: true,
      },
      {
        title: 'Renewed OAuth 2.0 tokens are kept',
        text: 'A token renewed while a request is sent is now saved, so providers that accept each refresh token only once no longer refuse the next renewal.',
        wiki: 'Authentication',
      },
    ],
  },
  {
    version: '1.0.0-beta.41',
    items: [
      {
        title: 'Flows: chain requests on a canvas',
        text: 'The new Flows page links requests with conditions, loops, parallel branches, scripts and other flows. Run a flow in the app, on a schedule or from the command line (the web version needs the local agent). Update every device that shares a workspace first: version 1.0.0-beta.40 and earlier remove its flows when they save it.',
        wiki: 'Flows',
      },
      {
        title: 'Server certificates are checked',
        text: 'Apilix now refuses a server whose certificate cannot be trusted, in requests, scripts and token calls. For a server of your own with a self-signed certificate, click "Trust this server" in the response. The check is turned on once for everyone, also if you had turned it off. The CLI checks certificates too.',
        wiki: 'Security-and-Encrypted-Data#tls-and-ssl-verification',
        behaviorChange: true,
      },
      {
        title: 'A question before the first terminal',
        text: 'The desktop app asks once before it opens a terminal, or starts a capture browser that is not a usual one. The page can no longer use files you did not pick yourself.',
        wiki: 'Security-and-Encrypted-Data#file-system-path-protection',
        behaviorChange: true,
      },
    ],
  },
  {
    version: '1.0.0-beta.40',
    items: [
      {
        title: 'Database and sync credentials are encrypted on disk',
        text: 'The desktop app now encrypts the passwords of your databases and the tokens of your sync with the key of your computer, like secret variables. Files already saved are converted at the first start. An older version of Apilix, or the CLI reading a workspace file of the app, cannot use them.',
        wiki: 'Security-and-Encrypted-Data#database-and-sync-credentials',
        behaviorChange: true,
      },
    ],
  },
  {
    version: '1.0.0-beta.39',
    items: [
      {
        title: 'Secret variables are hidden from scripts',
        text: 'Scripts can no longer read a variable marked secret; requests still use its value. If a script needs one, for example to sign a request, allow it in the settings of its collection.',
        wiki: 'Scripting#secret-variables',
        behaviorChange: true,
      },
      {
        title: 'A list of allowed domains per collection',
        text: 'A request or a script that calls a domain outside the list is blocked, and Apilix offers to add it. Your existing collections start with the domains already written in them; new and imported ones start empty.',
        wiki: 'Scripting#allowed-domains',
        behaviorChange: true,
      },
      {
        title: 'Redirects to another site no longer carry your credentials',
        text: 'When a server redirects a request to another host or port, the authorization, API keys and cookies of the request are left out, and the response says so. To call that site with them, send the request to its address.',
        wiki: 'Collections-and-Requests#redirect-chain-tab',
        behaviorChange: true,
      },
      {
        title: 'Scripts run in a stricter sandbox',
        text: 'Each request, MongoDB or mock script now runs in a clean context of its own. The apx API is the same; eval no longer sees the local variables of the script that calls it.',
        wiki: 'Security-and-Encrypted-Data#script-sandbox-isolation',
        behaviorChange: true,
      },
      {
        title: 'New scripts received by sync wait for your review',
        text: 'A script that a sync brings and that is not already enabled on this computer no longer runs until you review it. Your teammates and the remote are not affected.',
        wiki: 'Sync-and-Collaboration#new-scripts-wait-for-your-review',
        behaviorChange: true,
      },
      {
        title: 'Scripts can really remove a variable',
        text: 'unset() and clear() on the environment, the collection variables and the globals now remove what was saved before the script, not only what it wrote itself. Secret variables are only removed by name, with unset().',
        wiki: 'Scripting#variable-stores',
        behaviorChange: true,
      },
      {
        title: 'Know what imported scripts do before enabling them',
        text: 'The review of imported scripts now starts with a summary of what they appear to do, such as sending requests of their own.',
        wiki: 'Import-and-Export#imported-scripts-are-disabled-until-you-review-them',
      },
      {
        title: 'Read-only workspaces keep your changes',
        text: 'Pull and Quick Sync no longer replace what you changed in a read-only workspace: they merge the remote changes with yours and send nothing. The Sync tab has a button to go back to the remote version.',
        wiki: 'Sync-and-Collaboration#read-only-workspaces',
        behaviorChange: true,
      },
      {
        title: 'Remote MySQL servers without TLS may need a setting',
        text: 'If a MySQL 8 server asks to send its public key without TLS, Apilix now refuses, because the password could be intercepted. Turn on SSL for the connection, or allow public key retrieval in its settings.',
        wiki: 'Settings-and-Configuration#mysql-without-tls',
        behaviorChange: true,
      },
      {
        title: 'MongoDB 4.4 is now the oldest supported version',
        text: 'The MongoDB driver was updated for its security fixes and no longer connects to a 4.2 server. MONGODB-CR and MONGODB-AWS authentication are not supported, and a socketTimeoutMS or timeoutMS in the URI now limits requests too. In a MongoDB script, ObjectId no longer accepts a number: use ObjectId.createFromTime().',
        wiki: 'MongoDB-Requests#connection-tab',
        behaviorChange: true,
      },
      {
        title: 'The desktop app needs macOS 13 or later',
        text: 'Electron, which the desktop app is built on, was updated to version 45 for its security fixes. It no longer runs on macOS 12. To run Apilix from its source, Node.js 22.14 or later is needed.',
        wiki: 'Getting-Started#prerequisites',
        behaviorChange: true,
      },
      {
        title: 'Quitting the desktop app is safer',
        text: 'The window no longer closes by itself while it asks about unsaved changes, and on macOS Quit really quits. SQLite databases now work in the Intel version for Mac.',
        wiki: 'Settings-and-Configuration#closing-the-desktop-app',
      },
      {
        title: 'Be told when a new version is out',
        text: 'Apilix shows a card at startup when a newer version is published. You can skip a version, or turn the check off in Settings > About.',
        wiki: 'Settings-and-Configuration#about',
      },
    ],
  },
  {
    version: '1.0.0-beta.38',
    items: [
      {
        title: 'Apilix in the browser, without a server',
        text: 'Requests, variables, assertions, scripts and the Runner work in a browser tab with nothing to install. An optional local agent adds databases, the mock server and schedules.',
        wiki: 'Web-Version',
      },
      {
        title: 'Runner data from a database',
        text: 'Use the rows of a table, a collection or a query as the data set of a run, in the app and in the CLI.',
        wiki: 'Collection-Runner#data-set-from-a-database',
      },
    ],
  },
];

/** Tests run without the build-time constant. */
export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

/** The last version without this tab: an app updated from it, or from an older one, has no version on record. */
export const LAST_VERSION_WITHOUT_RECORD = '1.0.0-beta.38';

export const wikiUrl = (page: string) => `https://github.com/cmik/apilix/wiki/${page}`;
export const releaseNotesUrl = (version: string) => `https://github.com/cmik/apilix/releases/tag/v${version}`;

/** The releases with something to show after `since`, up to `current`. */
export function releasesSince(since: string, current: string, releases = RELEASES): WhatsNewRelease[] {
  return releases.filter(r => r.items.length > 0 && isVersionGreater(r.version, since) && !isVersionGreater(r.version, current));
}

/** What the tab lists. Opened by hand (`since` null): the latest release with something to show. */
export function releasesToShow(since: string | null, current: string, releases = RELEASES): WhatsNewRelease[] {
  return since === null
    ? releases.filter(r => r.items.length > 0 && !isVersionGreater(r.version, current)).slice(0, 1)
    : releasesSince(since, current, releases);
}

/**
 * Decided once at start, from the saved settings (null on a first install, which has nothing to compare with).
 * `showSince` is the version to start from, or null when the tab stays closed.
 */
export function whatsNewAtStart(
  saved: { lastSeenVersion?: string } | null,
  current: string,
  releases = RELEASES,
): { lastSeenVersion: string; showSince: string | null } {
  if (!saved) return { lastSeenVersion: current, showSince: null };
  const since = saved.lastSeenVersion ?? LAST_VERSION_WITHOUT_RECORD;
  // back to an older version: keep the newest one seen, so that updating again does not show the same news
  const lastSeenVersion = saved.lastSeenVersion && isVersionGreater(saved.lastSeenVersion, current) ? saved.lastSeenVersion : current;
  return { lastSeenVersion, showSince: releasesSince(since, current, releases).length ? since : null };
}
