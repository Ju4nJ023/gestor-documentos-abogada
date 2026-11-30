import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Cloud, RefreshCw, XCircle } from 'lucide-react';
import { apiFetch } from '../services/apiClient';

interface MiNubeStatus {
  configured: boolean;
  connected: boolean;
  fileCount?: number;
  folderCount?: number;
  message?: string;
  error?: string;
}

export const MiNubeConnectionStatus = () => {
  const [status, setStatus] = useState<MiNubeStatus | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);

  const checkConnection = useCallback(async () => {
    setIsChecking(true);
    setRequestError(null);

    try {
      const response = await apiFetch('/api/minube/status');
      const result = await response.json() as MiNubeStatus;

      if (!response.ok) {
        throw new Error(result.error || `Error HTTP ${response.status}.`);
      }

      setStatus(result);
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : 'No se pudo comprobar la conexión.');
    } finally {
      setIsChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkConnection();
  }, [checkConnection]);

  const connected = status?.connected === true;
  const message = requestError || status?.error || status?.message;

  return (
    <section
      aria-label="Conexión con MiNube"
      style={{
        background: 'rgba(30, 41, 59, 0.72)',
        border: `1px solid ${connected ? 'rgba(34, 197, 94, 0.45)' : 'rgba(148, 163, 184, 0.2)'}`,
        borderRadius: '12px',
        padding: '14px 16px',
        marginBottom: '18px'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '9px' }}>
          <Cloud size={19} style={{ color: '#38bdf8' }} />
          <strong>Conexión con MiNube</strong>
          {connected
            ? <CheckCircle2 size={17} aria-label="Conectada" style={{ color: '#4ade80' }} />
            : <XCircle size={17} aria-label="Sin conexión" style={{ color: '#f87171' }} />}
        </div>
        <button
          type="button"
          onClick={() => void checkConnection()}
          disabled={isChecking}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '7px',
            background: 'rgba(56, 189, 248, 0.16)',
            border: '1px solid rgba(56, 189, 248, 0.4)',
            color: '#7dd3fc',
            padding: '7px 10px',
            borderRadius: '8px',
            cursor: isChecking ? 'wait' : 'pointer'
          }}
        >
          <RefreshCw size={14} className={isChecking ? 'animate-spin-slow' : ''} />
          {isChecking ? 'Comprobando...' : 'Comprobar'}
        </button>
      </div>

      <p role="status" style={{ margin: '9px 0 0', color: '#cbd5e1', fontSize: '0.82rem', lineHeight: 1.5 }}>
        {requestError
          ? requestError
          : connected
            ? `Conectada: ${status.fileCount ?? 0} documentos y ${status.folderCount ?? 0} carpetas. Esta comprobación no transmite documentos.`
            : message || 'Aún no se ha comprobado la conexión.'}
      </p>

      {!connected && !requestError && (
        <p style={{ margin: '7px 0 0', color: '#94a3b8', fontSize: '0.76rem', lineHeight: 1.5 }}>
          Configura MINUBE_URL y MINUBE_SYNC_TOKEN en el archivo .env del servidor Node y reinícialo. No pongas el token en el navegador.
        </p>
      )}
    </section>
  );
};
