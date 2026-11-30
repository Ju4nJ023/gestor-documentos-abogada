import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { apiFetch, setApiCsrfToken } from '../services/apiClient';

interface SessionResponse {
  authenticated: boolean;
  csrfToken: string | null;
  error?: string;
}

interface LocalSessionGateProps {
  children: ReactNode;
}

export function LocalSessionGate({ children }: LocalSessionGateProps) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const initializeSession = useCallback(async () => {
    setReady(false);
    setError(null);
    try {
      const response = await apiFetch('/api/auth/session');
      const data = await response.json() as SessionResponse;
      if (!response.ok || !data.authenticated || !data.csrfToken) {
        throw new Error(data.error || 'No se pudo preparar la sesión local.');
      }
      setApiCsrfToken(data.csrfToken);
      setReady(true);
    } catch (sessionError) {
      setError(sessionError instanceof Error ? sessionError.message : 'No se pudo conectar con el servidor local.');
    }
  }, []);

  useEffect(() => {
    void initializeSession();
  }, [initializeSession]);

  if (ready) return children;

  return (
    <main className="local-session-screen" role={error ? 'alert' : 'status'}>
      <section className="local-session-card">
        <h1>Lex<span>Vault</span></h1>
        <p>{error || 'Preparando el espacio local…'}</p>
        {error && (
          <button type="button" onClick={() => void initializeSession()}>
            Reintentar conexión
          </button>
        )}
      </section>
    </main>
  );
}
