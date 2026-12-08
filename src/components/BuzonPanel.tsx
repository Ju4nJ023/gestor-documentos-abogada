import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../services/apiClient';

interface BuzonLote {
  id: string;
  at: string;
  total: number;
  archivados: number;
  revision: number;
  noArchivados: number;
  errores: number;
  existe: boolean;
  /** true si el lote se archivó en LexVault pero no se pudo preparar la carpeta de RESULTADO. */
  incompleto?: boolean;
}

interface BuzonEstado {
  carpeta: string;
  entregar: string;
  resultado: string;
  totalEnEntregar: number;
  nuevos: number;
  ignorados: number;
  lotes: BuzonLote[];
  ocupado: boolean;
}

interface ResumenLote {
  loteId: string | null;
  total: number;
  archivados: number;
  revision: number;
  noArchivados: number;
  errores: number;
  restantes: number;
  yaProcesados: number;
  duplicadosEnElLote?: number;
  incompleto?: boolean;
  errorExportacion?: string | null;
  /** true si la guarda pausó el lote por un posible cambio masivo / cifrado malicioso en ENTREGAR. */
  pausado?: boolean;
  motivoPausa?: string | null;
  enCurso: { rel: string; why: string }[];
  ignorados: { rel: string; why: string }[];
}

interface ResultadoPurga {
  limpio: boolean;
  borrados: { archivos: number; metadatos: number; carpetasDeLote: number; lineasDeRegistro: number };
  noEncontrados: number;
  conservados: number;
  aviso: string;
}

interface BuzonPanelProps {
  /** Se llama cuando el buzón cambia los documentos de LexVault, para refrescar la lista. */
  onChanged: () => void;
}

const box: React.CSSProperties = {
  padding: 14,
  borderRadius: 12,
  border: '1px solid rgba(148, 163, 184, 0.25)',
  background: 'rgba(15, 23, 42, 0.55)',
  fontSize: 13,
  lineHeight: 1.5
};

const button = (disabled: boolean): React.CSSProperties => ({
  padding: '8px 14px',
  borderRadius: 8,
  border: '1px solid rgba(56, 189, 248, 0.45)',
  background: disabled ? 'rgba(148, 163, 184, 0.15)' : 'rgba(56, 189, 248, 0.18)',
  color: disabled ? '#94a3b8' : '#7dd3fc',
  fontWeight: 600,
  cursor: disabled ? 'not-allowed' : 'pointer'
});

export const BuzonPanel: React.FC<BuzonPanelProps> = ({ onChanged }) => {
  const [estado, setEstado] = useState<BuzonEstado | null>(null);
  const [trabajando, setTrabajando] = useState<'procesar' | 'purgar' | null>(null);
  const [resumen, setResumen] = useState<ResumenLote | null>(null);
  const [purga, setPurga] = useState<ResultadoPurga | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    try {
      const response = await apiFetch('/api/buzon/estado');
      if (response.ok) setEstado(await response.json());
    } catch {
      /* sin conexión con el servidor: se reintenta en el siguiente ciclo */
    }
  }, []);

  useEffect(() => {
    cargar();
    const timer = setInterval(cargar, 10000);
    return () => clearInterval(timer);
  }, [cargar]);

  const procesar = async (forzar = false) => {
    setTrabajando('procesar');
    setError(null);
    setPurga(null);
    try {
      const response = await apiFetch('/api/buzon/procesar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forzar })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo procesar el buzón.');
      setResumen(data);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo procesar el buzón.');
    } finally {
      setTrabajando(null);
      cargar();
    }
  };

  const purgar = async (loteId: string) => {
    const confirmado = window.confirm(
      `¿Purgar el lote ${loteId}?\n\n`
      + 'Se borrarán de ESTE equipo las copias ordenadas, sus metadatos y la carpeta del lote en RESULTADO. '
      + 'Tus originales de ENTREGAR no se tocan.\n\n'
      + 'Si la carpeta se sincroniza con otro equipo, el borrado de RESULTADO también llegará allí: '
      + 'asegúrate de que el resultado ya se ha recogido.\n\nNo se puede deshacer.'
    );
    if (!confirmado) return;
    setTrabajando('purgar');
    setError(null);
    try {
      const response = await apiFetch('/api/buzon/purgar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: loteId, confirmar: true })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'No se pudo purgar el lote.');
      setPurga(data);
      setResumen(null);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo purgar el lote.');
    } finally {
      setTrabajando(null);
      cargar();
    }
  };

  const ocupado = trabajando !== null || Boolean(estado?.ocupado);

  return (
    <div style={box}>
      <p style={{ marginTop: 0 }}>
        Tu madre deja <strong>copias</strong> de sus documentos en <strong>ENTREGAR</strong>. Aquí se clasifican y el resultado
        ordenado queda en <strong>RESULTADO</strong>, junto con un <code>indice.csv</code> y un <code>LISTO.txt</code>. Tus originales
        en ENTREGAR nunca se mueven ni se borran.
      </p>

      {estado && (
        <div style={{ color: '#cbd5e1', marginBottom: 10 }}>
          <div>ENTREGAR: <code>{estado.entregar}</code></div>
          <div>RESULTADO: <code>{estado.resultado}</code></div>
          <div>
            Hay <strong>{estado.totalEnEntregar}</strong> archivo(s) en ENTREGAR, de los que <strong>{estado.nuevos}</strong> son nuevos
            {estado.ignorados > 0 && ` (${estado.ignorados} se ignoran: temporales, tipos no permitidos o vacíos)`}.
          </div>
        </div>
      )}

      <button type="button" style={button(ocupado)} disabled={ocupado} onClick={() => procesar(false)}>
        {trabajando === 'procesar' ? 'Procesando… (puede tardar varios minutos)' : `Procesar buzón${estado ? ` (${estado.nuevos} nuevos)` : ''}`}
      </button>

      {error && <div style={{ marginTop: 10, color: '#f87171' }}>❌ {error}</div>}

      {resumen && resumen.pausado && (
        <div style={{ marginTop: 12, color: '#fbbf24' }}>
          ⏸️ <strong>Lote pausado por seguridad.</strong> {resumen.motivoPausa}
          <div style={{ marginTop: 8 }}>
            <button
              type="button"
              style={button(ocupado)}
              disabled={ocupado}
              onClick={() => {
                if (window.confirm('¿Procesar de todos modos?\n\nSolo si has comprobado que los cambios en ENTREGAR son normales y no hay señales de cifrado malicioso en el equipo de quien entrega.')) {
                  procesar(true);
                }
              }}
            >
              Procesar de todos modos
            </button>
          </div>
        </div>
      )}

      {resumen && !resumen.pausado && (
        <div style={{ marginTop: 12, color: '#cbd5e1' }}>
          {resumen.loteId ? (
            <>
              <strong>Lote {resumen.loteId} terminado.</strong> Archivados: {resumen.archivados} · Para revisar: {resumen.revision} ·
              No archivados: {resumen.noArchivados} · Con error: {resumen.errores}
              {resumen.restantes > 0 && ` · Quedan ${resumen.restantes} para el siguiente lote`}.
              <div style={{ color: '#94a3b8' }}>Ya puedes copiar la carpeta del lote desde RESULTADO. Lo marcado «Para revisar» debe mirarlo la abogada.</div>
            </>
          ) : (
            <>No hay nada nuevo que procesar ({resumen.yaProcesados} ya procesados).</>
          )}
          {resumen.incompleto && (
            <div style={{ color: '#f87171' }}>
              ⚠️ Los documentos se archivaron en LexVault, pero NO se pudo preparar la carpeta de RESULTADO ({resumen.errorExportacion}).
              No se perdió nada. Para reintentarlo: pulsa «Purgar lote» en ese lote y luego «Procesar buzón»; los archivos se volverán a clasificar desde ENTREGAR.
            </div>
          )}
          {(resumen.duplicadosEnElLote ?? 0) > 0 && (
            <div style={{ color: '#94a3b8' }}>{resumen.duplicadosEnElLote} archivo(s) repetidos en el lote: aparecen en el índice como duplicados.</div>
          )}
          {resumen.enCurso.length > 0 && (
            <div style={{ color: '#fbbf24' }}>
              ⏳ {resumen.enCurso.length} archivo(s) no se han tomado todavía (se están copiando, cambiaron o están bloqueados): vuelve a procesar en un momento.
            </div>
          )}
        </div>
      )}

      {purga && (
        <div style={{ marginTop: 12, color: purga.limpio ? '#34d399' : '#fbbf24' }}>
          {purga.limpio ? '✅ Purga completada y comprobada.' : '⚠️ La purga dejó restos.'} Borrados: {purga.borrados.archivos} archivo(s),
          {' '}{purga.borrados.metadatos} entrada(s) de metadatos y {purga.borrados.carpetasDeLote} carpeta(s) de lote.
          {purga.conservados > 0 && ` Se conservaron ${purga.conservados} documento(s) que no eran de este lote.`}
          <div style={{ color: '#94a3b8' }}>{purga.aviso}</div>
        </div>
      )}

      {estado && estado.lotes.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <strong>Lotes</strong>
          {estado.lotes.map(lote => (
            <div
              key={lote.id}
              style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '6px 0', borderTop: '1px solid rgba(148, 163, 184, 0.15)' }}
            >
              <span style={{ color: '#cbd5e1' }}>
                {lote.id} · {new Date(lote.at).toLocaleString('es-ES')} · {lote.total} doc. ({lote.archivados} archivados, {lote.revision} para revisar,
                {' '}{lote.noArchivados} no archivados, {lote.errores} con error){lote.incompleto && ' · INCOMPLETO (sin carpeta de resultado)'}{!lote.existe && !lote.incompleto && ' · carpeta de resultado ya borrada'}
              </span>
              <button type="button" style={button(ocupado)} disabled={ocupado} onClick={() => purgar(lote.id)}>
                Purgar lote
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
