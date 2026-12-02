const fs = require('fs');
const path = require('path');
const { extractDocumentData } = require('../extractor.cjs');
const { runFilterAgent } = require('./filterAgent.cjs');
const { runCaseDateAgent } = require('./caseDateAgent.cjs');
const { runMediaEvidenceAgent } = require('./mediaEvidenceAgent.cjs');
const { getKnownCaseFolders } = require('./contextMemory.cjs');
const { GENERAL_ASUNTO, REVIEW_CASE_NAME, asuntoFromProcedureNumber } = require('./caseLayout.cjs');

/**
 * Limpia cadenas para nombres de archivo válidos en Windows
 */
function sanitizeFilename(str) {
    return String(str || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9_\-]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
}

function getDocumentType(ext) {
    const normalizedExt = String(ext || '').toLowerCase();
    if (normalizedExt === '.pdf') return 'pdf';
    if (['.doc', '.docx'].includes(normalizedExt)) return 'word';
    if (['.txt', '.text', '.md', '.rtf'].includes(normalizedExt)) return 'text';
    return 'file';
}

/**
 * Resumen de "cómo se decidió" un documento: se guarda con él y se muestra en la interfaz.
 */
function buildDecision(filterRes) {
    return {
        verdict: filterRes.verdict,
        decidedBy: filterRes.agent,
        reason: filterRes.reason,
        evidence: filterRes.evidence || '',
        confidence: filterRes.confidence,
        readSource: filterRes.readSource,
        chars: filterRes.chars,
        signals: filterRes.signals
    };
}

/**
 * Nombre de archivo legible para los documentos pendientes de revisión: se conserva el original si es válido en Windows.
 */
function reviewFileName(originalFilename, ext) {
    const invalid = /[<>:"/\\|?*\u0000-\u001f]/.test(originalFilename) || /[. ]$/.test(originalFilename) || originalFilename.length > 150;
    if (!invalid) return originalFilename;
    return `${sanitizeFilename(path.basename(originalFilename, ext)) || 'documento'}${ext}`;
}

/**
 * Análisis de un documento DUDOSO: no se descarta; se archiva en el cliente "Por Revisar", marcado para revisión manual.
 */
function buildReviewAnalysis({ originalFilename, ext, stats, type, subfolder, decision, reviewReason }) {
    return {
        casoName: REVIEW_CASE_NAME,
        asunto: GENERAL_ASUNTO,
        subfolder,
        originalName: originalFilename,
        newName: reviewFileName(originalFilename, ext),
        type,
        status: 'needs_review',
        confidence: 'baja',
        method: decision.decidedBy,
        isLegalDocument: false,
        verdict: 'dudoso',
        reviewReason,
        summary: reviewReason,
        contentText: '',
        date: stats.mtime.toISOString().split('T')[0],
        decision
    };
}

/**
 * ORQUESTADOR MULTI-AGENTE 100% LOCAL (LOCALHOST / RGPD)
 * Coordina los Agentes Locales:
 * - Agente 1: Filtro de Privacidad y Relevancia Jurídica (descarta CVs/oposiciones)
 * - Agente 2: Analista de Expedientes, Nombre del Caso y Fecha (para PDFs y Words)
 * - Agente 3: Analista Visual de Pruebas Multimedia (ve Fotos y Vídeos en local con moondream + ffmpeg)
 */
async function analyzeWithMultiAgentLocal(filePath, originalFilename, destDir) {
    const ext = path.extname(originalFilename).toLowerCase();
    const stats = fs.statSync(filePath);
    // La carpeta "Por Revisar" no es un cliente: no debe ofrecerse a la IA como caso existente
    const knownCases = getKnownCaseFolders(destDir).filter(folder => !/^por (revisar|clasificar)/i.test(folder));

    const isVideo = ['.mp4', '.avi', '.mov', '.mkv', '.wmv'].includes(ext);
    const isAudio = ['.mp3', '.wav', '.m4a', '.ogg', '.aac'].includes(ext);
    const isImage = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);

    // RAMA A: PRUEBAS MULTIMEDIA (FOTOS, VÍDEOS Y AUDIOS) -> AGENTE 3 (VISIÓN LOCAL + CORRELACIÓN)
    if (isVideo || isAudio || isImage) {
        const mediaResult = await runMediaEvidenceAgent(filePath, originalFilename, destDir);

        // Sin expediente asociado no se descarta: es DUDOSO. Si la subida es manual se guarda en "Por Revisar";
        // si viene de la vigilancia automática, el archivo se deja en su sitio. (Antes fallaba al leer `caseFolder`, que es null.)
        if (!mediaResult.isLegalDocument || !mediaResult.caseFolder) {
            const reviewReason = mediaResult.reviewReason || 'No se pudo asociar esta prueba a un expediente existente; el archivo se deja en su ubicación original.';
            return buildReviewAnalysis({
                originalFilename,
                ext,
                stats,
                type: isVideo ? 'video' : (isAudio ? 'audio' : 'image'),
                subfolder: 'Pruebas',
                reviewReason,
                decision: {
                    verdict: 'dudoso',
                    decidedBy: 'Sin expediente asociado',
                    reason: reviewReason,
                    evidence: '',
                    confidence: 40,
                    readSource: 'imagen / vídeo / audio',
                    chars: 0,
                    signals: {}
                }
            });
        }

        const fileDateStr = stats.mtime.toISOString().split('T')[0];

        const cleanDocType = sanitizeFilename(mediaResult.docType);
        const cleanDetail = sanitizeFilename(mediaResult.detail);
        const cleanCase = sanitizeFilename(mediaResult.caseFolder.replace(/\s*[\-–]\s*\d{4}-\d{2}-\d{2}$/, ''));
        const newFilename = `${cleanDocType}_${cleanDetail}_${cleanCase}_${fileDateStr}${ext}`;

        return {
            casoName: mediaResult.caseFolder,
            asunto: GENERAL_ASUNTO, // Las fotos y vídeos no traen número de procedimiento
            subfolder: 'Pruebas',
            originalName: originalFilename,
            newName: newFilename,
            type: isVideo ? 'video' : (isAudio ? 'audio' : 'image'),
            status: mediaResult.needsReview ? 'needs_review' : 'reviewed',
            confidence: mediaResult.confidence,
            method: mediaResult.agent,
            isLegalDocument: mediaResult.isLegalDocument,
            verdict: 'juridico',
            reviewReason: mediaResult.reviewReason,
            summary: mediaResult.summary,
            contentText: `${mediaResult.summary} ${mediaResult.visualDescription || ''} ${originalFilename}`,
            date: fileDateStr,
            decision: {
                verdict: 'juridico',
                decidedBy: mediaResult.agent,
                reason: mediaResult.reviewReason || 'Asociada a un expediente existente.',
                evidence: '',
                confidence: 70,
                readSource: 'imagen / vídeo / audio',
                chars: 0,
                signals: {}
            }
        };
    }

    // RAMA B: DOCUMENTOS ESCRITOS (.PDF, .DOCX, .TXT) -> AGENTE 1 (FILTRO) + AGENTE 2 (CASO Y FECHA)
    let docData = await extractDocumentData(filePath, { fileName: originalFilename });

    // Paso 1: Agente 1 (Filtro de Privacidad y Relevancia Jurídica)
    const filterRes = await runFilterAgent(docData);
    const decision = buildDecision(filterRes);

    // PERSONAL (reglas fuertes + IA de acuerdo): no se archiva, pero queda registrado cómo se decidió
    if (filterRes.verdict === 'personal') {
        return {
            casoName: 'Ignorado',
            asunto: GENERAL_ASUNTO,
            subfolder: 'Otros',
            originalName: originalFilename,
            newName: originalFilename,
            type: getDocumentType(ext),
            status: 'reviewed',
            confidence: 'alta',
            method: filterRes.agent,
            isLegalDocument: false,
            verdict: 'personal',
            reviewReason: filterRes.reason,
            summary: filterRes.reason,
            contentText: '',
            date: stats.mtime.toISOString().split('T')[0],
            decision
        };
    }

    // DUDOSO (escaneado sin leer, IA y reglas en desacuerdo, IA no disponible...): nunca se descarta en silencio
    if (filterRes.verdict === 'dudoso') {
        return buildReviewAnalysis({
            originalFilename,
            ext,
            stats,
            type: getDocumentType(ext),
            subfolder: 'Otros',
            reviewReason: filterRes.reason,
            decision
        });
    }

    // Paso 2: Agente 2 (Extractor de Nombre del Caso + Fecha del Caso)
    const caseRes = await runCaseDateAgent(docData, knownCases, destDir, stats.mtime);
    const extractedText = docData.textSample || '';
    const textCombined = (originalFilename + ' ' + extractedText).toLowerCase();

    let subfolder = caseRes.subfolder || 'Demandas y Sentencias';
    let docType = 'Documento';
    let detail = docData.hints.numeroProcedimiento
        ? `Autos_${docData.hints.numeroProcedimiento.replace('/', '-')}`
        : 'Principal';

    if (textCombined.includes('pericial') || textCombined.includes('dictamen') || textCombined.includes('atestado')) {
        subfolder = 'Pruebas';
        docType = 'Prueba_Pericial';
        detail = 'Dictamen_Tecnico';
    } else if (textCombined.includes('testigo') || textCombined.includes('testifical') || textCombined.includes('interrogatorio')) {
        subfolder = 'Pruebas';
        docType = 'Prueba_Testifical';
        detail = 'Declaracion';
    } else if (subfolder === 'Facturas y Costas' || textCombined.includes('factura') || textCombined.includes('minuta') || textCombined.includes('costas')) {
        subfolder = 'Facturas y Costas';
        docType = 'Factura_Minuta';
        detail = 'Honorarios';
    } else if (subfolder === 'Notificaciones y Escritos' || textCombined.includes('lexnet') || textCombined.includes('notificacion') || textCombined.includes('notificación')) {
        subfolder = 'Notificaciones y Escritos';
        docType = 'Notificacion';
        detail = docData.hints.numeroProcedimiento ? `Autos_${docData.hints.numeroProcedimiento.replace('/', '-')}` : 'LexNET';
    } else if (textCombined.includes('demanda') || textCombined.includes('juicio verbal') || textCombined.includes('procedimiento ordinario')) {
        subfolder = 'Demandas y Sentencias';
        docType = 'Demanda';
    } else if (textCombined.includes('sentencia') || textCombined.includes('fallo')) {
        subfolder = 'Demandas y Sentencias';
        docType = 'Sentencia';
    } else if (subfolder === 'Contratos' || textCombined.includes('contrato') || textCombined.includes('arrendamiento') || textCombined.includes('compraventa')) {
        subfolder = 'Contratos';
        docType = 'Contrato';
        detail = 'Acuerdo';
    }

    const confidenceLevel = caseRes.confidence >= 85 ? 'alta' : (caseRes.confidence >= 65 ? 'media' : 'baja');
    const needsReview = confidenceLevel === 'baja' || caseRes.caseFolder.startsWith('Por Clasificar');

    const cleanDocType = sanitizeFilename(docType);
    const cleanDetail = sanitizeFilename(detail);
    const cleanCaseBase = sanitizeFilename(caseRes.caseFolder.replace(/\s*[\-–]\s*\d{4}-\d{2}-\d{2}$/, ''));
    const newFilename = `${cleanDocType}_${cleanDetail}_${cleanCaseBase}_${caseRes.caseDate}${ext}`;

    const summaryText = caseRes.summary
        ? `🤖 [${caseRes.agent}]: ${caseRes.summary}` + (extractedText ? ` — "${extractedText.replace(/\s+/g, ' ').slice(0, 160)}..."` : '')
        : (extractedText ? extractedText.replace(/\s+/g, ' ').slice(0, 240) + '...' : `Documento clasificado en ${caseRes.caseFolder}`);

    return {
        casoName: caseRes.caseFolder, // Incluye Nombre del Caso + Fecha: ej. "Caso Gómez Pérez - 2026-07-20"
        // Asunto = procedimiento del documento ("Autos 123-2026"); sin número de autos, "General"
        asunto: asuntoFromProcedureNumber(docData.hints.numeroProcedimiento),
        subfolder,
        originalName: originalFilename,
        newName: newFilename,
        type: getDocumentType(ext),
        status: needsReview ? 'needs_review' : 'reviewed',
        confidence: confidenceLevel,
        method: `${filterRes.agent} + ${caseRes.agent}`,
        isLegalDocument: true,
        verdict: 'juridico',
        reviewReason: needsReview
            ? 'Clasificado por Agentes Locales con confianza baja; verificar asignación de expediente.'
            : `Clasificado en localhost por ${caseRes.agent} (Expediente con fecha: ${caseRes.caseFolder}).`,
        summary: summaryText,
        contentText: extractedText.slice(0, 4000),
        date: caseRes.caseDate,
        decision
    };
}

module.exports = {
    sanitizeFilename,
    getDocumentType,
    analyzeWithMultiAgentLocal
};
