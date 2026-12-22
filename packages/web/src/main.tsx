import './storage-migration';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App, type AppStart } from './App';
import { loadToken, saveToken } from './api';
import {
  cardTicketFailureMessageKey,
  exchangeCardTicket,
  extractCardTicketFromLocation,
  nextTokenAfterTicket,
  shouldExchangeCardTicket,
} from './card-auth';
import { loadHost, saveHost } from './hosts';
import { localeTag, t } from './i18n';
import './styles.css';
import './liquid-glass.css';
import './desktop-chrome.css';
import './content-width.css';
import 'katex/dist/katex.min.css';
import './markdown-html.css';
import './components/markdown-table.css';
import './components/sent-images.css';
import './components/image-quote.css';
import './components/selection-menu.css';
import './components/supervision-feed.css';
import './components/agent-notice.css';
import './components/thin-result.css';
import './components/pending-decision.css';
import './components/quiet-decisions.css';
import './components/decision-brief.css';
import './components/quota-pace.css';
import './components/sidebar-focus.css';
import './components/lark-reference.css';
import './components/work-crab.css';
import './components/links.css';
import './components/image-strip.css';
import './components/html-preview.css';
import './components/message-origin.css';
import './components/model-recovery-card.css';
import './components/aui-card.css';
import './components/global-hub.css';

// The language was settled when the i18n module loaded; the page says so for fonts, screen readers and spell check.
document.documentElement.lang = localeTag();

// Erase the ticket before the router or any observability code can see the URL. It stays in the
// fragment, so it was never sent in an HTTP request or a Referer header.
const cardLocation = extractCardTicketFromLocation(window.location);
if (cardLocation.hadAuth) {
  try { window.history.replaceState(null, '', cardLocation.cleanUrl); } catch { /* storage/history may be locked */ }
}
const initialToken = loadToken();
const ticketExchange = cardLocation.ticket && shouldExchangeCardTicket(initialToken)
  ? exchangeCardTicket(cardLocation.ticket)
  : null;

/**
 * Which machine the page shows, and whether it is connected at all. Each machine is a hub of its
 * own, and the demo is a workspace of its own, so switching either starts the app over.
 */
function Root() {
  const [at, setAt] = useState<{ hostId: string | null; start?: AppStart }>(() => ({ hostId: loadHost() }));
  const [token, setToken] = useState(initialToken);
  const [authPending, setAuthPending] = useState(Boolean(ticketExchange));
  // Set when the app starts over on the demo with the connect dialog open, and why.
  const [connect, setConnect] = useState<{ reason?: string } | undefined>();

  useEffect(() => {
    if (!ticketExchange) return;
    let live = true;
    void ticketExchange.then(result => {
      if (!live) return;
      if (result.ok) {
        // Re-read: another tab may have connected with the permanent token while the request was in flight.
        const next = nextTokenAfterTicket(loadToken(), result.token);
        if (next === result.token) saveToken(next);
        setConnect(undefined);
        setToken(next);
      } else if (!initialToken) {
        setConnect({ reason: t(cardTicketFailureMessageKey(result.reason)) });
      }
      setAuthPending(false);
    });
    return () => { live = false; };
  }, []);

  if (authPending) {
    return (
      <div className="onboard-loading" role="status" aria-live="polite" style={{ minHeight: '100vh' }}>
        {t('common.loading')}
      </div>
    );
  }

  // Without a token there is only the demo, which is no machine.
  const hostId = token ? at.hostId : null;
  return (
    <App
      key={`${token ? 'hub' : 'demo'}:${hostId ?? ''}`}
      token={token}
      hostId={hostId}
      start={at.start}
      connect={connect}
      onHost={(hostId, start) => {
        saveHost(hostId);
        setAt({ hostId, start });
      }}
      onToken={(next, reason) => {
        saveToken(next);
        setToken(next);
        setConnect(!next && reason ? { reason } : undefined);
        if (next) setAt({ hostId: loadHost() });
      }}
    />
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
