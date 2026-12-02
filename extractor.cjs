const fs = require('fs');
const path = require('path');
const { PDFParse } = require('pdf-parse');
const mammoth = require('mammoth');

/**
 * Extrae el texto de las primeras páginas de un archivo PDF o Word (.docx)
 * junto con pistas rápidas detectadas por expresiones regulares (Híbrido Script + IA).
 *
 * @param {string} filePath - Ruta absoluta al archivo
 * @param {object} options - Opciones de extracción
 * @param {number} [options.maxPages=3] - Máximo de páginas a leer en un PDF
 * @param {number} [options.maxChars=6000] - Máximo de caracteres a devolver para no saturar a la IA
 */
async function extractDocumentData(filePath, options = {}) {
    const maxPages = options.maxPages || 3;
    const maxChars = options.maxChars || 6000;
    const fileName = options.fileName || path.basename(filePath);

    if (!fs.existsSync(filePath)) {
        throw new Error(`El archivo no existe: ${filePath}`);
    }

    const ext = path.extname(fileName).toLowerCase();
    let rawText = '';
    let totalPages = 1;

    try {
        if (ext === '.pdf') {
            const dataBuffer = fs.readFileSync(filePath);
            const parser = new PDFParse({ data: dataBuffer });
            try {
                const result = await parser.getText({ first: maxPages });
                rawText = result.text || '';
                totalPages = result.total || (result.pages ? result.pages.length : 1);
            } finally {
                await parser.destroy();
            }
        } else if (ext === '.docx') {
            const result = await mammoth.extractRawText({ path: filePath });
            rawText = result.value || '';
        } else if (ext === '.txt') {
            rawText = fs.readFileSync(filePath, 'utf-8');
        } else {
            rawText = '';
        }
    } catch (err) {
        console.warn(`⚠️ [Extractor] No se pudo leer el interior de "${path.basename(filePath)}": ${err.message}`);
        rawText = '';
    }

    // Limpiar espacios múltiples, marcadores de página "-- 1 of 2 --" y saltos de línea excesivos
    const cleanText = rawText
        .replace(/--\s*\d+\s+of\s+\d+\s*--/gi, '')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    const truncatedText = cleanText.slice(0, maxChars);

    // --- FASE HÍBRIDA (Script puro): Extraer pistas rápidas con Regex ---
    const hints = extractLegalHints(cleanText, fileName);

    return {
        filePath,
        fileName,
        extension: ext,
        totalPages,
        charCount: cleanText.length,
        hasReadableText: cleanText.length > 20,
        textSample: truncatedText,
        hints
    };
}

/**
 * Analiza mediante reglas estrictas (sin gastar IA) si el texto pertenece realmente
 * a un caso jurídico de abogacía o si es un documento personal/administrativo (CV, oposición, título, etc.).
 */
function extractLegalHints(text, fileName) {
    const fileNameNoExt = fileName.replace(/\.[^/.]+$/, '');
    const combined = `${fileNameNoExt}\n${text}`;
    const lower = combined.toLowerCase();
    const fileLower = fileNameNoExt.toLowerCase();

    // 0. SEÑALES DE DOCUMENTO PERSONAL / NO JURÍDICO.
    //    Son PISTAS, no veredictos: por sí solas nunca descartan un documento (lo decide el filtro junto con la IA).
    //    - nonLegalReasons: señales FUERTES (casi inequívocas): el nombre o el título dicen que es un currículum, bases de
    //      oposición, un título académico o un DNI suelto.
    //    - weakPersonalSignals: palabras que aparecen en documentos personales pero TAMBIÉN en escritos jurídicos reales
    //      (p. ej. una carta de despido que cita "experiencia laboral", un burofax con "SEPE"). Solo se informan a la IA.
    const nonLegalReasons = [];
    const weakPersonalSignals = [];
    if (/(^|[^a-z0-9])(cv|curriculum|curr[ií]culum)([^a-z0-9]|$)/i.test(fileLower) || /curr[ií]culum\s+vitae/i.test(text)) {
        nonLegalReasons.push('Currículum (por el nombre o el título del documento)');
    }
    if (/\b(carta de presentaci[oó]n|experiencia laboral|perfil profesional)\b/i.test(lower)) {
        weakPersonalSignals.push('Menciona experiencia laboral / perfil profesional / carta de presentación');
    }
    if (/\b(rhsel|promoci[oó]n interna|turno libre|bases espec[ií]ficas|proceso selectivo)\b/i.test(lower)) {
        nonLegalReasons.push('Bases de oposición / proceso selectivo');
    }
    if (/\b(oposici[oó]n|aspirantes)\b/i.test(lower)) {
        weakPersonalSignals.push('Menciona oposición / aspirantes');
    }
    if (/\b(t[ií]tulos?\s+no\s+universitarios?|certificado\s+dam|certificado\s+daw|titulo\s+smr|ies\s+tetu[aá]n)\b/i.test(lower)) {
        nonLegalReasons.push('Título o certificado académico');
    }
    // "Ciclo formativo" y "formación profesional" también salen en contratos de formación y demandas laborales: solo pista.
    if (/\b(ciclo\s+formativo|formaci[oó]n\s+profesional)\b/i.test(lower)) {
        weakPersonalSignals.push('Menciona ciclo formativo / formación profesional');
    }
    if (/^(dni|nie)\b/i.test(fileLower) && !/\b(caso|demanda|juzgado|cliente)\b/i.test(lower)) {
        nonLegalReasons.push('Documento de identidad personal suelto (por el nombre)');
    }
    if (/\b(alta demanda de empleo|demanda de empleo|sepe)\b/i.test(lower)) {
        weakPersonalSignals.push('Menciona SEPE / demanda de empleo');
    }

    // 1. Detectar números de procedimiento / autos (ej. "Autos 123/2026", "Procedimiento Ordinario 45/2025")
    const procMatch = combined.match(/(?:autos|procedimiento(?:\s+ordinario)?|juicio(?:\s+verbal|\s+ordinario)?|diligencias\s+previas|rollo)[^\d\n]{0,25}(\d{1,5}\/\d{2,4})/i);
    const numeroProcedimiento = procMatch ? procMatch[1] : null;

    // 2. Detectar Juzgado (ej. "Juzgado de Primera Instancia nº 4 de Madrid")
    const juzgadoMatch = combined.match(/juzgado\s+de\s+[^\n.,;]{5,60}/i);
    const juzgado = juzgadoMatch ? juzgadoMatch[0].trim() : null;

    // Lo que decide aprobar o corroborar un documento se calcula SOLO sobre el texto del documento, nunca sobre su nombre:
    // un archivo llamado "Juzgado de Madrid - Autos 123/2026" o "demanda contrato" no demuestra nada sobre su contenido.
    const textLowerOnly = String(text || '').toLowerCase();
    const juzgadoEnTexto = Boolean(String(text || '').match(/juzgado\s+de\s+[^\n.,;]{5,60}/i));
    const autosEnTexto = Boolean(String(text || '').match(/(?:autos|procedimiento(?:\s+ordinario)?|juicio(?:\s+verbal|\s+ordinario)?|diligencias\s+previas|rollo)[^\d\n]{0,25}(\d{1,5}\/\d{2,4})/i));

    // 3. Detectar DNIs / NIEs mencionados
    const dnis = [...new Set(combined.match(/\b(?:\d{8}[A-Z]|[XYZ]\d{7}[A-Z])\b/gi) || [])];

    // 4. Palabras clave ESTRICTAMENTE jurídicas de despacho de abogada
    // (Quitamos palabras ambiguas como "prueba", "auto", "certificado" o "diligencia" sueltas)
    const strongLegalKeywords = [
        'juzgado', 'sentencia', 'providencia', 'lexnet',
        'procurador', 'procuradora', 'letrado', 'letrada', 'abogado', 'abogada',
        'demandante', 'demandado', 'demandada', 'suplico', 'al juzgado',
        'fundamentos de derecho', 'recurso de apelación', 'recurso de reposición',
        'ejecución de títulos', 'condena en costas', 'minuta de honorarios',
        'convenio regulador', 'divorcio', 'herencia', 'querella', 'denuncia',
        'juicio ordinario', 'juicio verbal', 'arrendamiento', 'compraventa'
    ];
    const matchedKeywords = strongLegalKeywords.filter(kw => lower.includes(kw));

    // Si tiene la palabra "demanda", comprobar que NO sea "demanda de empleo"
    if (/\bdemanda\b/i.test(lower) && !/\bdemanda\s+de\s+empleo\b/i.test(lower)) {
        matchedKeywords.push('demanda');
    }
    // Si tiene la palabra "contrato", comprobar que sea un contrato real o que esté en el nombre del archivo
    if (/\bcontrato\s+de\s+(arrendamiento|compraventa|trabajo|prestaci[oó]n|arras|alquiler|obras?|servicios?)\b/i.test(lower) || /\bcontrato\b/i.test(fileLower)) {
        matchedKeywords.push('contrato');
    }

    // Términos jurídicos DISTINTOS que aparecen en el texto (sin el nombre del archivo). Una palabra que es subcadena de otra
    // también presente ("juzgado" dentro de "al juzgado", "procurador" dentro de "procuradora") cuenta una sola vez.
    const textKeywords = strongLegalKeywords.filter(kw => textLowerOnly.includes(kw));
    if (/\bdemanda\b/i.test(textLowerOnly) && !/\bdemanda\s+de\s+empleo\b/i.test(textLowerOnly)) {
        textKeywords.push('demanda');
    }
    if (/\bcontrato\s+de\s+(arrendamiento|compraventa|trabajo|prestaci[oó]n|arras|alquiler|obras?|servicios?)\b/i.test(textLowerOnly)) {
        textKeywords.push('contrato');
    }
    const distinctTextKeywords = [...new Set(textKeywords)].filter(
        kw => ![...new Set(textKeywords)].some(other => other !== kw && other.includes(kw))
    );

    // 5. Detectar si el nombre del archivo indica explícitamente un caso de prueba o expediente
    // Ej: "caso paquito.docx", "Demanda_Garcia.pdf", "Contrato_Martinez.docx"
    const explicitFileCaseMatch = fileNameNoExt.match(/\bcaso[\s_\-]+([a-záéíóúñü0-9\s_\-]+)/i);
    const hasExplicitFileTrigger = Boolean(explicitFileCaseMatch) ||
        /\b(demanda|sentencia|querella|recurso|juzgado|lexnet|contrato)\b/i.test(fileLower);

    // 6. Categoría sugerida
    let suggestedCategory = null;
    if (/\b(demanda|contestaci[oó]n|sentencia|fallo|recurso|apelaci[oó]n|querella|denuncia)\b/i.test(lower) && !/\bdemanda de empleo\b/i.test(lower)) {
        suggestedCategory = 'Demandas y Sentencias';
    } else if (/\b(contrato|convenio regulador|arrendamiento|compraventa|cl[aá]usula|escritura)\b/i.test(lower)) {
        suggestedCategory = 'Contratos';
    } else if (/\b(notificaci[oó]n|lexnet|c[eé]dula|citaci[oó]n|requerimiento|providencia|escrito)\b/i.test(lower)) {
        suggestedCategory = 'Notificaciones y Escritos';
    } else if (/\b(minuta|honorarios|provisi[oó]n de fondos|costas)\b/i.test(lower)) {
        suggestedCategory = 'Facturas y Costas';
    } else if (/\b(informe pericial|dictamen pericial|prueba testifical|prueba documental)\b/i.test(lower)) {
        suggestedCategory = 'Pruebas';
    }

    const isExcluded = nonLegalReasons.length > 0 && !hasExplicitFileTrigger && !juzgado && !numeroProcedimiento;
    const looksLegalByScript = !isExcluded && (
        hasExplicitFileTrigger ||
        Boolean(numeroProcedimiento) ||
        Boolean(juzgado) ||
        matchedKeywords.length >= 1
    );

    return {
        numeroProcedimiento,
        juzgado,
        dnis,
        matchedKeywords: [...new Set(matchedKeywords)],
        hasExplicitFileTrigger,
        nonLegalReasons,
        weakPersonalSignals,
        // Evidencia procesal fuerte: juzgado Y número de autos a la vez, EN EL TEXTO. Es lo único que aprueba sin consultar a la IA.
        strongProcedural: juzgadoEnTexto && autosEnTexto,
        // Corroboración jurídica: lo mínimo que deben aportar las reglas para que la IA pueda aprobar un documento.
        // Juzgado, nº de autos o al menos dos términos jurídicos distintos, siempre dentro del texto.
        // Una sola palabra suelta ("contrato") NO basta: un informe de vida laboral la contiene.
        legalCorroboration: juzgadoEnTexto || autosEnTexto || distinctTextKeywords.length >= 2,
        // Pista (NO veredicto): el nombre o las palabras clave sugieren algo jurídico.
        looksLegalByScript,
        suggestedCategory
    };
}

module.exports = {
    extractDocumentData,
    extractLegalHints
};
