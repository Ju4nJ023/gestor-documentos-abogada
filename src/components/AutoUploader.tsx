import React, { useState, useRef } from 'react';
import { UploadCloud, CheckCircle, AlertCircle, Loader2 } from 'lucide-react';
import './AutoUploader.css';
import { uploadFilesUnified } from '../services/cloudClient';

interface AutoUploaderProps {
  onUploadSuccess: () => void;
}

/** Resultado de cada documento tras una subida: qué se hizo con él y por qué. */
interface UploadResult {
  originalName: string;
  outcome: 'archivado' | 'revision' | 'descartado' | 'sin_archivar' | 'error_al_mover' | 'error';
  decidedBy?: string;
  reason?: string;
  evidence?: string;
  destination?: { caseName: string; asunto: string; subfolder: string };
}

const OUTCOME_LABEL: Record<UploadResult['outcome'], { text: string; color: string }> = {
  archivado: { text: '✅ Archivado', color: '#34d399' },
  revision: { text: '⚠️ Para revisar', color: '#fbbf24' },
  descartado: { text: '🚫 No archivado (personal)', color: '#94a3b8' },
  sin_archivar: { text: '⏭️ Sin archivar', color: '#94a3b8' },
  error_al_mover: { text: '❌ No se pudo guardar', color: '#f87171' },
  error: { text: '❌ Error', color: '#f87171' }
};

export const AutoUploader: React.FC<AutoUploaderProps> = ({ onUploadSuccess }) => {
  const [status, setStatus] = useState<'idle' | 'uploading' | 'analyzing' | 'success' | 'error'>('idle');
  const [log, setLog] = useState<string>('');
  const [results, setResults] = useState<UploadResult[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    setResults([]);
    setStatus('uploading');
    setLog(`Subiendo ${files.length} archivo(s)...`);

    try {
      setStatus('analyzing');
      setLog('Leyendo documentos, analizando pruebas y sincronizando con el despacho...');

      const result = await uploadFilesUnified(files);
      const processedCount = Array.isArray(result?.processed) ? result.processed.length : 0;
      const skippedCount = Array.isArray(result?.skipped) ? result.skipped.length : 0;
      const failedCount = Array.isArray(result?.failures) ? result.failures.length : 0;

      // Resultado por documento: qué se hizo, quién lo decidió y con qué frase. Se muestra debajo hasta que se cierre.
      const decisions: UploadResult[] = Array.isArray(result?.decisions) ? result.decisions : [];
      const failures: UploadResult[] = (Array.isArray(result?.failures) ? result.failures : []).map(
        (failure: { originalName: string; error?: string }) => ({
          originalName: failure.originalName,
          outcome: 'error' as const,
          reason: failure.error || 'No se pudo procesar el archivo.'
        })
      );
      setResults([...decisions, ...failures]);

      // Los totales salen del recuento del servidor (guardados / no guardados); el desglose "para revisar" sale de las decisiones.
      const reviewCount = decisions.filter(d => d.outcome === 'revision').length;
      const archivedCount = Math.max(processedCount - reviewCount, 0);
      const summaryLine = `${archivedCount} archivado(s), ${reviewCount} para revisar en "Por Revisar" y ${skippedCount} no archivado(s). Tus archivos originales no se han movido.`;

      if (processedCount > 0) onUploadSuccess();

      if (failedCount > 0) {
        setStatus('error');
        setLog(`${summaryLine} ${failedCount} con error: mira el detalle debajo.`);
        setTimeout(() => setStatus('idle'), 8000);
        return;
      }

      setStatus('success');
      setLog(summaryLine);

      setTimeout(() => {
        setStatus('idle');
        setLog('');
      }, 3500);
    } catch (err: any) {
      setStatus('error');
      setLog(err.message || 'Error al subir los archivos');
      setTimeout(() => setStatus('idle'), 4000);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = () => {
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    handleFiles(e.dataTransfer.files);
  };

  return (
    <>
    <div
      className={`auto-uploader ${isDragOver ? 'drag-over' : ''} ${status !== 'idle' ? 'active' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={() => status === 'idle' && fileInputRef.current?.click()}
    >
      <input 
        type="file" 
        ref={fileInputRef} 
        style={{ display: 'none' }} 
        multiple 
        onChange={e => handleFiles(e.target.files)} 
      />

      {status === 'idle' && (
        <div className="uploader-content">
          <UploadCloud size={40} className="upload-icon" />
          <div className="uploader-text">
            <h4>Arrastra aquí cualquier PDF, prueba en vídeo, audio o documento</h4>
            <p>La IA extraerá el texto, asignará el caso correspondiente y lo renombrará automáticamente.</p>
          </div>
        </div>
      )}

      {(status === 'uploading' || status === 'analyzing') && (
        <div className="uploader-content analyzing">
          <Loader2 size={36} className="spinner" />
          <div className="uploader-text">
            <h4>Analizando y Organizando con IA...</h4>
            <p className="log-text animate-pulse">{log}</p>
          </div>
        </div>
      )}

      {status === 'success' && (
        <div className="uploader-content success">
          <CheckCircle size={36} className="success-icon" />
          <div className="uploader-text">
            <h4>¡Documentos Procesados!</h4>
            <p className="log-text">{log}</p>
          </div>
        </div>
      )}

      {status === 'error' && (
        <div className="uploader-content error">
          <AlertCircle size={36} className="error-icon" />
          <div className="uploader-text">
            <h4>Hubo un inconveniente</h4>
            <p className="log-text">{log}</p>
          </div>
        </div>
      )}
    </div>

    {results.length > 0 && (
      <div
        style={{
          marginTop: 12,
          padding: 14,
          borderRadius: 12,
          border: '1px solid rgba(148, 163, 184, 0.25)',
          background: 'rgba(15, 23, 42, 0.55)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <strong>Cómo se clasificó cada documento ({results.length})</strong>
          <button
            type="button"
            onClick={() => setResults([])}
            style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
          >
            Cerrar
          </button>
        </div>
        <div style={{ maxHeight: 320, overflowY: 'auto', display: 'grid', gap: 8 }}>
          {results.map((item, index) => {
            const label = OUTCOME_LABEL[item.outcome] || OUTCOME_LABEL.sin_archivar;
            return (
              <div key={`${item.originalName}-${index}`} style={{ fontSize: 13, lineHeight: 1.45 }}>
                <div>
                  <span style={{ color: label.color, fontWeight: 600 }}>{label.text}</span>
                  {' · '}
                  <span title={item.originalName}>{item.originalName}</span>
                </div>
                {item.decidedBy && <div style={{ color: '#94a3b8' }}>Decidió: {item.decidedBy}</div>}
                {item.reason && <div style={{ color: '#cbd5e1' }}>{item.reason}</div>}
                {item.evidence && <div style={{ color: '#94a3b8' }}>Frase en la que se apoyó: «{item.evidence}»</div>}
                {item.destination && (
                  <div style={{ color: '#94a3b8' }}>
                    Guardado en: {item.destination.caseName} / {item.destination.asunto} / {item.destination.subfolder}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    )}
    </>
  );
};
