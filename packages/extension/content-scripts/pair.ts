import { isPairingId } from 'agentdeck/agent/encryption';
import { isRelayUrl } from 'agentdeck/config';
import { updateAgentPanelState } from '../shared/agent-session-store';

/** Keep in sync with the setup page URL built by `agentdeckd extension`. */
const PAIR_MARKER = 'agentdeck_pair';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

// Let the setup page tell the extension is installed, even if pairing fails.
document.documentElement.dataset.agentdeckExtension = '1';

const token = readPairToken();
if (token) void pair(token);

/** Only the daemon's setup page carries the marker, so unrelated localhost pages never pair. */
function readPairToken() {
  const params = new URLSearchParams(location.search);
  if (location.pathname !== '/' || params.get(PAIR_MARKER) !== '1') return '';
  const token = params.get('token') ?? '';
  return TOKEN_PATTERN.test(token) ? token : '';
}

/** Fetch this host's pairing info and report the outcome on the setup page. */
async function pair(token: string) {
  try {
    const response = await fetch(`/pair/${token}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`pairing endpoint responded with ${response.status}`);
    const data = (await response.json()) as { pairingId?: string; relayUrl?: string };
    const pairingId = data.pairingId;
    if (!pairingId || !isPairingId(pairingId)) throw new Error('invalid pairing ID');
    const relayUrl = data.relayUrl && isRelayUrl(data.relayUrl) ? data.relayUrl : '';
    await updateAgentPanelState((state) => ({ ...state, relayId: pairingId, relayUrl }));
    setStatus('Paired. Open the AgentDeck side panel from your browser toolbar.');
  } catch (error) {
    console.error('AgentDeck extension pairing failed', error);
    setStatus('Pairing failed. Run `agentdeckd extension` again to retry.');
  }
}

/** document_start runs before the page body exists. */
function setStatus(text: string) {
  const apply = () => {
    const status = document.getElementById('status');
    if (status) status.textContent = text;
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply, { once: true });
  } else {
    apply();
  }
}
