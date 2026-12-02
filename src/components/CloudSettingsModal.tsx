import React, { useState, useEffect } from 'react';
import { Cloud, CheckCircle2, Copy, Check, RefreshCw, Database, X, ExternalLink } from 'lucide-react';
import {
  getFrontendSupabaseCredentials,
  saveFrontendSupabaseCredentials
} from '../services/cloudClient';
import { MiNubeConnectionStatus } from './MiNubeConnectionStatus';
import { apiFetch } from '../services/apiClient';

interface CloudSettingsModalProps {
  onClose: () => void;
  onConfigSaved: () => void;
}

const DEFAULT_SQL = `-- Configuracion privada de Supabase para LexVault.
-- El acceso anonimo queda bloqueado; la sincronizacion requiere autenticacion privada.
-- 1. Tabla de Expedientes / Casos
CREATE TABLE IF NOT EXISTS public.cases (
    name TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Tabla de Documentos Jurídicos y Pruebas
CREATE TABLE IF NOT EXISTS public.documents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    original_name TEXT,
    type TEXT NOT NULL DEFAULT 'pdf',
    case_name TEXT NOT NULL,
    subfolder TEXT NOT NULL DEFAULT 'Otros',
    size TEXT DEFAULT '0.00 MB',
    date TEXT,
    status TEXT DEFAULT 'reviewed',
    confidence TEXT DEFAULT 'media',
    review_reason TEXT,
    summary TEXT,
    content_text TEXT,
    storage_path TEXT,
    public_url TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS asunto TEXT NOT NULL DEFAULT 'General';

GRANT USAGE ON SCHEMA public TO service_role;
REVOKE ALL ON TABLE public.cases FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.documents FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.cases TO service_role;
GRANT ALL ON TABLE public.documents TO service_role;

ALTER TABLE public.cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Acceso completo a cases" ON public.cases;
DROP POLICY IF EXISTS "Acceso completo a documents" ON public.documents;

INSERT INTO storage.buckets (id, name, public)
VALUES ('lexvault-files', 'lexvault-files', false)
ON CONFLICT (id) DO UPDATE SET public = false;

DROP POLICY IF EXISTS "Acceso publico lectura lexvault-files" ON storage.objects;
DROP POLICY IF EXISTS "Acceso subida lexvault-files" ON storage.objects;
DROP POLICY IF EXISTS "Acceso actualizacion lexvault-files" ON storage.objects;
DROP POLICY IF EXISTS "Acceso borrado lexvault-files" ON storage.objects;
-- No se crean políticas de acceso: RLS deniega anon/authenticated.
`;

export const CloudSettingsModal: React.FC<CloudSettingsModalProps> = ({
  onClose,
  onConfigSaved
}) => {
  const existing = getFrontendSupabaseCredentials();
  const [supabaseUrl, setSupabaseUrl] = useState(existing.url);
  const [supabaseKey, setSupabaseKey] = useState(existing.key);
  const [sqlScript, setSqlScript] = useState(DEFAULT_SQL);
  const [copiedSql, setCopiedSql] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showSql, setShowSql] = useState(false);

  useEffect(() => {
    apiFetch('/api/cloud/status')
      .then(res => res.json())
      .then(data => {
        if (data.supabaseUrl && !supabaseUrl) {
          setSupabaseUrl(data.supabaseUrl);
        }
        if (data.sqlScript) {
          setSqlScript(data.sqlScript);
        }
      })
      .catch(() => {});
  }, []);

  const handleCopySql = () => {
    navigator.clipboard.writeText(sqlScript);
    setCopiedSql(true);
    setTimeout(() => setCopiedSql(false), 2500);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setErrorMsg(null);
    setStatusMsg(null);

    try {
      if (import.meta.env.DEV) {
        const res = await apiFetch('/api/cloud/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            supabaseUrl: supabaseUrl.trim(),
            supabaseKey: supabaseKey.trim()
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'No se pudo guardar la configuración en el servidor local.');
        if (data.syncResult?.synced) {
          setStatusMsg(`¡Guardado en .env local y conectado! (${data.syncResult.count} documentos sincronizados con la nube)`);
        } else {
          setStatusMsg('Credenciales guardadas en el servidor local; no se completó la sincronización.');
          if (data.syncResult?.error || data.syncResult?.reason) {
            setErrorMsg(data.syncResult.error || data.syncResult.reason);
          }
        }
      } else {
        saveFrontendSupabaseCredentials(supabaseUrl, supabaseKey);
        setStatusMsg('Credenciales de nube guardadas en este dispositivo.');
      }

      onConfigSaved();
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al guardar configuración');
    } finally {
      setIsSaving(false);
    }
  };

  const handleForceSync = async () => {
    setIsSyncing(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await apiFetch('/api/cloud/sync', {
        method: 'POST'
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'No se pudo iniciar la sincronización.');
      if (data.syncResult?.synced) {
        setStatusMsg(`Sincronización completada: ${data.syncResult.count} documentos subidos a Supabase.`);
        onConfigSaved();
      } else {
        setErrorMsg(data.syncResult?.error || data.syncResult?.reason || 'No se pudo sincronizar');
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'El Robot del PC debe estar encendido para subir los archivos locales a la nube.');
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <div className="modal-overlay animate-fade-in" onClick={onClose}>
      <div
        className="modal-content"
        onClick={e => e.stopPropagation()}
        style={{
          maxWidth: '680px',
          width: '94%',
          maxHeight: '90vh',
          overflowY: 'auto',
          background: '#0f172a',
          border: '1px solid rgba(56, 189, 248, 0.28)',
          borderRadius: '16px',
          padding: '24px',
          color: '#f8fafc'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Cloud size={26} style={{ color: '#38bdf8' }} />
            <div>
              <h3 style={{ margin: 0, fontSize: '1.2rem' }}>Sincronización Híbrida PC + Nube (Supabase)</h3>
              <span style={{ fontSize: '0.82rem', color: '#94a3b8' }}>
                Accede a los expedientes desde el móvil, tablet o juzgado aunque el PC esté apagado
              </span>
            </div>
          </div>
          <button onClick={onClose} className="btn-close" style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>
            <X size={22} />
          </button>
        </div>

        <MiNubeConnectionStatus />

        {/* Paso 1: Script SQL */}
        <div
          style={{
            background: 'rgba(30, 41, 59, 0.7)',
            border: '1px solid rgba(148, 163, 184, 0.2)',
            borderRadius: '12px',
            padding: '14px 16px',
            marginBottom: '18px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Database size={18} style={{ color: '#38bdf8' }} />
              <strong style={{ fontSize: '0.92rem' }}>Paso 1: Preparar tablas y almacenamiento en Supabase (1 vez)</strong>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                onClick={handleCopySql}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: copiedSql ? '#16a34a' : '#0284c7',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '6px 12px',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                {copiedSql ? <Check size={14} /> : <Copy size={14} />}
                {copiedSql ? '¡SQL Copiado!' : 'Copiar Script SQL'}
              </button>
              <button
                type="button"
                onClick={() => setShowSql(!showSql)}
                style={{
                  background: 'rgba(148, 163, 184, 0.15)',
                  color: '#cbd5e1',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '6px 10px',
                  fontSize: '0.8rem',
                  cursor: 'pointer'
                }}
              >
                {showSql ? 'Ocultar SQL' : 'Ver SQL'}
              </button>
            </div>
          </div>
          <p style={{ margin: '8px 0 0 0', fontSize: '0.82rem', color: '#cbd5e1', lineHeight: 1.5 }}>
            Crea un proyecto gratis en{' '}
            <a href="https://supabase.com" target="_blank" rel="noreferrer" style={{ color: '#38bdf8', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
              supabase.com <ExternalLink size={12} />
            </a>
            , entra en <strong>SQL Editor</strong>, pega este script y pulsa <strong>Run</strong>.
          </p>
          {showSql && (
            <pre
              style={{
                marginTop: '10px',
                background: '#020617',
                padding: '12px',
                borderRadius: '8px',
                fontSize: '0.75rem',
                color: '#93c5fd',
                maxHeight: '180px',
                overflowY: 'auto',
                whiteSpace: 'pre-wrap'
              }}
            >
              {sqlScript}
            </pre>
          )}
        </div>

        {/* Paso 2: Formulario de Credenciales */}
        <form onSubmit={handleSave}>
          <div style={{ marginBottom: '14px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 600, marginBottom: '6px', color: '#e2e8f0' }}>
              Project URL de Supabase (Settings → API → Project URL)
            </label>
            <input
              type="url"
              value={supabaseUrl}
              onChange={e => setSupabaseUrl(e.target.value)}
              placeholder="https://xyzcompany.supabase.co"
              style={{
                width: '100%',
                padding: '10px 12px',
                borderRadius: '8px',
                border: '1px solid rgba(148, 163, 184, 0.3)',
                background: '#1e293b',
                color: '#f8fafc',
                fontSize: '0.9rem'
              }}
            />
          </div>

          <div style={{ marginBottom: '14px' }}>
            <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 600, marginBottom: '6px', color: '#e2e8f0' }}>
              Clave pública anon de Supabase (no uses service_role)
            </label>
            <input
              type="password"
              value={supabaseKey}
              onChange={e => setSupabaseKey(e.target.value)}
              placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
              style={{
                width: '100%',
                padding: '10px 12px',
                borderRadius: '8px',
                border: '1px solid rgba(148, 163, 184, 0.3)',
                background: '#1e293b',
                color: '#f8fafc',
                fontSize: '0.9rem'
              }}
            />
          </div>

          <p style={{ margin: '-4px 0 18px', color: '#fbbf24', fontSize: '0.8rem' }}>
            El SQL mantiene las tablas y el bucket privados y bloquea el acceso anon. La sincronización actual con clave anon quedará desactivada hasta configurar autenticación privada. No uses service_role en esta aplicación.
          </p>

          {statusMsg && (
            <div style={{ background: 'rgba(22, 163, 74, 0.2)', border: '1px solid #22c55e', color: '#4ade80', padding: '10px 14px', borderRadius: '8px', marginBottom: '14px', fontSize: '0.86rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <CheckCircle2 size={16} />
              <span>{statusMsg}</span>
            </div>
          )}

          {errorMsg && (
            <div style={{ background: 'rgba(220, 38, 38, 0.2)', border: '1px solid #ef4444', color: '#fca5a5', padding: '10px 14px', borderRadius: '8px', marginBottom: '14px', fontSize: '0.86rem' }}>
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={handleForceSync}
              disabled={isSyncing}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                background: 'rgba(56, 189, 248, 0.16)',
                border: '1px solid rgba(56, 189, 248, 0.4)',
                color: '#7dd3fc',
                padding: '10px 16px',
                borderRadius: '8px',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              <RefreshCw size={16} className={isSyncing ? 'animate-spin-slow' : ''} />
              <span>{isSyncing ? 'Sincronizando con Supabase...' : 'Sincronizar Archivos Locales Ahora'}</span>
            </button>

            <button
              type="submit"
              disabled={isSaving}
              style={{
                background: 'linear-gradient(135deg, #38bdf8, #0284c7)',
                color: '#fff',
                border: 'none',
                padding: '10px 22px',
                borderRadius: '8px',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              {isSaving ? 'Guardando...' : 'Guardar y Conectar Nube'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
