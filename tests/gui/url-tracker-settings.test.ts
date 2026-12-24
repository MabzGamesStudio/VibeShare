// The Nodes-tab Ethereum URL tracker card and the app-state due checks. These
// source-level checks pin the client contract: the card is at the bottom of Nodes,
// controls bind to settings.urlTracker with validation, wallet/none-wallet states use
// the shared helper, Check now forces a check and refreshes, cached records show trust
// delay state, and the auto checker only runs while the setting is enabled.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (relative: string): string => readFileSync(resolve(import.meta.dirname, '../..', relative), 'utf8');
const nodesPage = read('gui/src/pages/Nodes.tsx');
const card = read('gui/src/components/UrlTrackerSettings.tsx');
const state = read('gui/src/state.tsx');
const ethereum = read('src/shared/ethereum.ts');
const styles = read('gui/src/styles.css');
const trackerCss = styles.slice(styles.indexOf('/* ------------------------------------------- Nodes tab: Ethereum URL tracker card */'));

describe('Nodes Ethereum URL tracker card entry', () => {
  it('mounts the card after Content providers and before the Nodes modals', () => {
    assert.match(nodesPage, /import \{ UrlTrackerSettings \} from '\.\.\/components\/UrlTrackerSettings';/);
    const provider = nodesPage.indexOf('<NodeSection type="provider" title="Content providers"');
    const tracker = nodesPage.indexOf('<UrlTrackerSettings />');
    const discovered = nodesPage.indexOf('{discovered !== null && (');
    assert.ok(provider >= 0, 'the Content providers section exists');
    assert.ok(tracker > provider, 'the tracker card comes after Content providers');
    assert.ok(discovered > tracker, 'the tracker card comes before the first Nodes modal');
    assert.equal((nodesPage.match(/<UrlTrackerSettings \/>/g) ?? []).length, 1, 'the card is mounted once');
  });

  it('has the heading, explanation, off-by-default/no-ETH/cache/trust copy and deployment guide link', () => {
    assert.match(card, /className="card form-stack url-tracker-card"/);
    assert.ok(card.includes('<h2>Ethereum URL tracker</h2>'));
    assert.ok(card.includes('Optionally resolve this client’s node URLs from an Ethereum contract'));
    assert.ok(card.includes('Off by default.'));
    assert.ok(card.includes('This card only reads chain data; no ETH moves and no transaction is sent.'));
    assert.ok(card.includes('URLs are cached locally'));
    assert.ok(card.includes('not trusted until the configured trust delay has elapsed'));
    assert.ok(card.includes("const URL_TRACKER_DOCS = 'https://github.com/MabzGamesStudio/VibeShare/blob/main/docs/ETHEREUM.md';"));
    assert.match(card, /href=\{URL_TRACKER_DOCS\}/);
    assert.ok(card.includes('Deployment guide (docs/ETHEREUM.md)'));
    assert.match(card, /target="_blank" rel="noreferrer"/);
  });
});

describe('URL tracker settings controls', () => {
  it('binds the toggle and fields to settings.urlTracker via updateSettings and shows the required ranges', () => {
    assert.match(card, /const saveTracker = async \(patch: Partial<UrlTrackerClientSettings>\): Promise<boolean> => \{[\s\S]*?return updateSettings\(\{ urlTracker: \{ \.\.\.tracker, \.\.\.patch \} \}\);/);
    assert.match(card, /const changeEnabled = async \(enabled: boolean\) => \{[\s\S]*?await saveTracker\(\{ enabled \}\);/);
    assert.match(card, /<Switch checked=\{tracker\.enabled\} onChange=\{\(enabled\) => void changeEnabled\(enabled\)\} label="Enable Ethereum URL tracking" \/>/);
    assert.ok(card.includes('Off by default.'));
    assert.ok(card.includes('The default refresh interval is 24 hours.'));
    assert.match(card, /Contract address <span className="hint">optional<\/span>/);
    assert.ok(card.includes('Blank uses the contract each node advertises.'));
    assert.ok(card.includes('A node’s own contract is advertised when Ethereum URL tracking is enabled on that'));
    assert.match(card, /RPC URL[\s\S]*?type="url"[\s\S]*?onBlur=\{\(\) => void saveRpc\(\)\}/);
    assert.match(card, /Chain ID[\s\S]*?min=\{1\}[\s\S]*?onBlur=\{\(\) => void saveChainId\(\)\}/);
    assert.match(card, /Refresh interval \(hours\)[\s\S]*?min=\{1\}[\s\S]*?max=\{8760\}[\s\S]*?onBlur=\{\(\) => void saveRefreshHours\(\)\}/);
    assert.match(card, /Trust delay \(minutes\)[\s\S]*?min=\{0\}[\s\S]*?max=\{525600\}[\s\S]*?onBlur=\{\(\) => void saveTrustDelay\(\)\}/);
    assert.ok(card.includes('Checked once per day by default. Range 1–8760 hours.'));
    assert.ok(card.includes('Default 60 minutes; 0 trusts a change immediately. Range 0–525600.'));
    assert.match(card, /import \{ DEFAULT_URL_TRACKER_SETTINGS, type UrlTrackerCacheEntry, type UrlTrackerClientSettings \} from '\.\.\/\.\.\/\.\.\/src\/shared\/ethereum';/);
    assert.match(card, /<UrlTrackerCard tracker=\{state\.settings\.urlTracker \?\? DEFAULT_URL_TRACKER_SETTINGS\} nodes=\{state\.nodes\} \/>/);
    // Shared defaults: off, 24h refresh, 60m trust delay, mainnet chain.
    assert.match(ethereum, /export const DEFAULT_URL_TRACKER_SETTINGS: UrlTrackerClientSettings = \{[\s\S]*?enabled: false,[\s\S]*?chainId: 1,[\s\S]*?refreshHours: 24,[\s\S]*?trustDelayMinutes: 60,/);
  });

  it('validates contract, RPC, chain, refresh and trust values with clear error toasts', () => {
    assert.match(card, /const saveContract = async \(\) => \{[\s\S]*?normalizeEthereumAddress\(raw\)[\s\S]*?toast\('Enter a valid Ethereum contract address, or leave it blank to use each node’s advertised contract\.', 'error'\)/);
    assert.match(card, /const saveRpc = async \(\) => \{[\s\S]*?new URL\(raw\)[\s\S]*?parsed\.protocol !== 'http:' && parsed\.protocol !== 'https:'[\s\S]*?toast\('The RPC URL must be an http\(s\) URL, for example https:\/\/rpc\.example\.', 'error'\)/);
    assert.match(card, /const saveChainId = async \(\) => \{[\s\S]*?!Number\.isInteger\(value\) \|\| value < 1[\s\S]*?toast\('Chain ID must be a positive whole number \(for example 1 for Ethereum mainnet\)\.', 'error'\)/);
    assert.match(card, /const saveRefreshHours = async \(\) => \{[\s\S]*?value < 1 \|\| value > 8760[\s\S]*?toast\('Refresh interval must be between 1 and 8760 hours\.', 'error'\)/);
    assert.match(card, /const saveTrustDelay = async \(\) => \{[\s\S]*?!Number\.isInteger\(value\) \|\| value < 0 \|\| value > 525600[\s\S]*?toast\('Trust delay must be a whole number of minutes between 0 and 525600\.', 'error'\)/);
  });
});

describe('wallet connection', () => {
  it('imports and uses the shared Ethereum wallet helper and renders the connected address and chain', () => {
    assert.match(card, /import \{[\s\S]*?NO_ETHEREUM_WALLET_MESSAGE,[\s\S]*?connectEthereumWallet,[\s\S]*?hasEthereumWallet,[\s\S]*?normalizeEthereumAddress,[\s\S]*?walletErrorMessage,[\s\S]*?\} from '\.\.\/ethereumWallet';/);
    assert.ok(card.includes('const walletAvailable = hasEthereumWallet();'));
    assert.match(card, /const connectWallet = async \(\) => \{[\s\S]*?if \(!hasEthereumWallet\(\)\) \{[\s\S]*?setWalletError\(NO_ETHEREUM_WALLET_MESSAGE\);[\s\S]*?const connection = await connectEthereumWallet\(\);[\s\S]*?setWallet\(\{ address: connection\.address, chainId: connection\.chainId \}\);/);
    assert.match(card, /setWalletError\(walletErrorMessage\(error, NO_ETHEREUM_WALLET_MESSAGE\)\)/);
    assert.ok(card.includes('onClick={() => void connectWallet()}'));
    assert.ok(card.includes('Connect wallet'));
    assert.ok(card.includes('wallet.address'));
    assert.ok(card.includes('wallet.chainId'));
    assert.ok(card.includes('chain {wallet.chainId}'));
    // A clear message is shown when no injected wallet exists; the wallet stays optional.
    assert.ok(card.includes('const walletNotice ='));
    assert.ok(card.includes('walletError ??'));
    assert.ok(card.includes('!walletAvailable && !wallet'));
    assert.ok(card.includes('Wallet connection is optional for reads; URL checks use the RPC URL.'));
  });
});

describe('Check now and tracked nodes', () => {
  it('posts force:true, refreshes state, and disables the button while checking', () => {
    assert.match(card, /const checkNow = async \(\) => \{[\s\S]*?if \(checking\) return;[\s\S]*?setChecking\(true\);[\s\S]*?const report = await api<UrlTrackerReport>\('\/api\/url-tracker\/check', \{ method: 'POST', body: \{ force: true \} \}\);/);
    assert.ok(card.includes('const nextOverview = await loadOverview();'));
    assert.ok(card.includes('setCheckSummary(summarizeTrackerCheck(report));'));
    assert.match(card, /await refresh\(\);/);
    assert.match(card, /setCheckError\(detail\);[\s\S]*?toast\(detail, 'error'\);/);
    assert.match(card, /<button type="button" className="primary" onClick=\{\(\) => void checkNow\(\)\} disabled=\{checking\}>/);
    assert.ok(card.includes("checking ? 'Checking…' : 'Check now'"));
    assert.ok(card.includes('Forces an immediate check and refresh'));
    assert.ok(card.includes('role="status"'));
    assert.ok(card.includes('role="alert"'));
  });

  it('loads GET /api/url-tracker for cache/report status and refetches it after a check', () => {
    assert.match(card, /interface UrlTrackerOverview \{[\s\S]*?report\?: UrlTrackerReport \| null;[\s\S]*?lastCheckAt\?: string \| null;/);
    assert.match(card, /const loadOverview = useCallback\(async \(\): Promise<UrlTrackerOverview \| null> => \{[\s\S]*?return await api<UrlTrackerOverview>\('\/api\/url-tracker'\);/);
    assert.match(card, /\}, \[loadOverview, tracker\.cache\]\);/);
    assert.match(card, /const reportSummary = checkSummary \?\? \(overview\?\.report \? summarizeTrackerCheck\(overview\.report\) : null\);/);
    assert.ok(card.includes('Last completed check:'));
    // Final report semantics: updated = cache records, applied = node URL relocations.
    assert.ok(card.includes("const updated ="));
    assert.ok(card.includes("['applied', 'appliedUrls', 'appliedNodes', 'relocated', 'relocations']"));
    assert.ok(card.includes('cache record${updated === 1'));
    assert.ok(card.includes('node URL${applied === 1'));
    assert.ok(card.includes('pending trust'));
    assert.ok(card.includes('skipped'));
  });

  it('lists tracked nodes from state.nodes and the cache, falling back to advertised info and showing pending trust/errors', () => {
    assert.match(card, /const cache = \{ \.\.\.\(overview\?\.cache \?\? \{\}\), \.\.\.\(tracker\.cache \?\? \{\}\) \};/);
    assert.match(card, /for \(const node of nodes\) \{[\s\S]*?const entry = cache\[node\.id\];[\s\S]*?const info = node\.info\?\.urlTracker;[\s\S]*?if \(!entry && !info\) continue;/);
    assert.ok(card.includes('ethereumAddress: entry?.ethereumAddress ?? info?.ethereumAddress ?? advertisedAddress'));
    assert.ok(card.includes('cachedUrls: Array.isArray(entry?.urls) ? entry.urls.length : 0'));
    assert.ok(card.includes('updatedAt:'));
    assert.ok(card.includes('checkedAt: entry?.checkedAt'));
    assert.ok(card.includes('appliedUrl: entry?.appliedUrl'));
    assert.ok(card.includes('error: entry?.error'));
    assert.match(card, /<dt>Ethereum address<\/dt>/);
    assert.ok(card.includes('<dt>Cached URLs</dt>'));
    assert.ok(card.includes('<dt>Record updated</dt>'));
    assert.ok(card.includes('<dt>Last checked</dt>'));
    assert.match(card, /const trustAt = typeof updatedAt === 'number' \? updatedAt \+ tracker\.trustDelayMinutes \* 60 : undefined;/);
    assert.match(card, /const pendingTrust =\s*typeof updatedAt === 'number' && nowSeconds < updatedAt \+ tracker\.trustDelayMinutes \* 60;/);
    assert.ok(card.includes('Pending trust'));
    assert.ok(card.includes('A changed URL is not used until the trust delay ends'));
    assert.ok(card.includes('The current URL stays in use.'));
    assert.ok(card.includes("No nodes advertise URL tracking yet"));
    assert.ok(card.includes('Nodes that advertise Ethereum URL tracking or have a cached on-chain record.'));
    assert.ok(card.includes('const [now, setNow] = useState(() => Date.now());'));
    assert.match(card, /window\.setInterval\(\(\) => setNow\(Date\.now\(\)\), 30_000\);/);
    assert.ok(card.includes('appliedUrl'));
    assert.ok(card.includes('Applied URL:'));
    assert.match(card, /error && \([\s\S]*?<div>\{error\}<\/div>/);
  });
});

describe('automatic due checks in app state', () => {
  it('runs only while urlTracker.enabled, skips overlapping checks, refreshes after success, and cleans up its timer', () => {
    assert.match(state, /const URL_TRACKER_CHECK_MS = 5 \* 60 \* 1000;/);
    assert.match(state, /const urlTrackerCheckInFlight = useRef\(false\);/);
    assert.match(state, /const urlTrackerEnabled = state\?\.settings\.urlTracker\?\.enabled === true;/);
    assert.match(state, /useEffect\(\(\) => \{[\s\S]*?if \(!urlTrackerEnabled\) return;[\s\S]*?let cancelled = false;[\s\S]*?const check = async \(\) => \{[\s\S]*?if \(cancelled \|\| urlTrackerCheckInFlight\.current\) return;[\s\S]*?urlTrackerCheckInFlight\.current = true;[\s\S]*?await api<unknown>\('\/api\/url-tracker\/check', \{ method: 'POST', body: \{ force: false \} \}\);[\s\S]*?if \(!cancelled\) await refresh\(\);[\s\S]*?urlTrackerCheckInFlight\.current = false;[\s\S]*?void check\(\);[\s\S]*?timer = window\.setInterval\(\(\) => void check\(\), URL_TRACKER_CHECK_MS\);[\s\S]*?return \(\) => \{[\s\S]*?cancelled = true;[\s\S]*?window\.clearInterval\(timer\);[\s\S]*?\};[\s\S]*?\}, \[urlTrackerEnabled, refresh\]\);/);
    assert.ok(state.includes('A background check must not disturb the page.'));
    assert.ok(!/body: \{ force: true \}/.test(state), 'automatic checks never force');
    assert.ok(state.includes('force: false'));
  });
});

describe('URL tracker responsive CSS', () => {
  it('styles the card, wallet, tracked list, pending state and narrow screens', () => {
    for (const selector of [
      '.url-tracker-card',
      '.url-tracker-enable',
      '.url-tracker-grid',
      '.url-tracker-wallet',
      '.url-tracker-wallet-status',
      '.url-tracker-address',
      '.url-tracker-check',
      '.url-tracker-node-list',
      '.url-tracker-node',
      '.url-tracker-node-head',
      '.url-tracker-node-url',
      '.url-tracker-node-facts',
      '.url-tracker-pending',
    ]) {
      assert.ok(trackerCss.includes(selector), `missing ${selector} styles`);
    }
    assert.match(trackerCss, /\.url-tracker-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(220px,\s*1fr\)\)/);
    assert.match(trackerCss, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.url-tracker-grid\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(trackerCss, /@media \(max-width: 700px\)\s*\{[\s\S]*?\.url-tracker-node-facts\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });
});
