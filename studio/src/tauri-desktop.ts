import type { DesktopApi } from './desktop-tools';

declare global {
  interface Window {
    __TAURI__?: { core: { invoke<T>(command: string, args: Record<string, unknown>): Promise<T> } };
  }
}

if (window.__TAURI__) {
  const call = <T>(operation: string, ...args: unknown[]) =>
    window.__TAURI__!.core.invoke<T>('desktop_call', { operation, args });
  const api: DesktopApi = {
    ensureSession: async () => {
      const operatorCode = await call<string>('ensure-session');
      const response = await fetch('/studio/api/session', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ operator_code: operatorCode }),
      });
      if (!response.ok) throw Error('Could not open the local Studio session.');
      return true;
    },
    home: () => call<boolean>('home'),
    run: (id, values, projectId) => call('run', id, values, projectId),
    lastResult: () => call('last-result'),
    connection: (kind, projectId) => call('connection', kind, projectId),
    endpoint: (action, projectId, tokenEnv) => call('endpoint', action, projectId, tokenEnv),
    status: () => call('status'),
    watch: enabled => call('watch', enabled),
    update: () => call('update'),
    installUpdate: () => call('install-update'),
    onUpdate: () => () => {},
    onSessions: callback => {
      let previous = -1;
      const timer = window.setInterval(() => {
        void api.status().then(state => {
          if (state.sessions !== previous) { previous = state.sessions; callback(previous); }
        }).catch(() => {});
      }, 1500);
      return () => window.clearInterval(timer);
    },
  };
  window.umbDesktop = api;
  // Renew the local HTTP-only session before it expires.
  window.setInterval(() => { void api.ensureSession().catch(() => {}); }, 6 * 60 * 60 * 1000);
}
