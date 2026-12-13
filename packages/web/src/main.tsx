import { StrictMode, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { buildStore } from './api/builds';
import { ApiError } from './api/rpc';
import { App } from './App';
import { ToastProvider } from './components/Toast';
import { LanguageProvider } from './i18n';
import { consumeSetupFromUrl, consumeTokenFromUrl, getToken, subscribeToken } from './lib/auth';
import './index.css';

consumeTokenFromUrl();
consumeSetupFromUrl();

const createClient = () => new QueryClient({
  defaultOptions: {
    queries: {
      // Live updates arrive via WebSocket, so data stays fresh without aggressive refetching.
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && ['unauthorized', 'forbidden', 'not_found', 'bad_request'].includes(err.code)) && count < 2,
    },
  },
});

// A late query or event from the previous identity cannot populate a new session's caches.
function Session() {
  const [queryClient] = useState(createClient);
  return (
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <ToastProvider>
          <App />
        </ToastProvider>
      </LanguageProvider>
    </QueryClientProvider>
  );
}

let generation = 0;
let lastToken = getToken();
subscribeToken(() => {
  if (lastToken === getToken()) return;
  lastToken = getToken();
  generation++;
  buildStore.clear();
});

function Root() {
  const session = useSyncExternalStore(subscribeToken, () => generation);
  return <Session key={session} />;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>);
