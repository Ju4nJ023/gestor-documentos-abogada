const path = require('path');

/**
 * Estructura de carpetas de LexVault:
 *
 *   <Cliente> / <Asunto> / <Categoría> / archivo
 *   Caso García - 2026-01-10 / Autos 123-2026 / Demandas y Sentencias / Demanda_....pdf
 *
 * - Un cliente tiene UNA sola carpeta; cada procedimiento suyo es una subcarpeta de "asunto".
 * - Los documentos sin número de procedimiento van al asunto "General".
 */

const GENERAL_ASUNTO = 'General';

// Cliente "virtual" donde se guardan los documentos que el clasificador no sabe asignar con seguridad
// (escaneados sin leer, IA y reglas en desacuerdo...). Nada se descarta en silencio: queda aquí, pendiente de revisión.
const REVIEW_CASE_NAME = 'Por Revisar';

const STANDARD_CASE_SUBFOLDERS = [
    'Demandas y Sentencias',
    'Pruebas',
    'Notificaciones y Escritos',
    'Contratos',
    'Facturas y Costas'
];

// Nombres que NO pueden usarse como asunto, para no confundirlos con una categoría.
const RESERVED_CATEGORY_NAMES = new Set([...STANDARD_CASE_SUBFOLDERS, 'Otros']);
const RESERVED_CATEGORY_NAMES_LOWER = new Set([...RESERVED_CATEGORY_NAMES].map(name => name.toLowerCase()));

/**
 * ¿Es el nombre de una categoría? Sin distinguir mayúsculas, porque en Windows "pruebas" y "Pruebas" son la misma carpeta.
 */
function isReservedCategoryName(name) {
    return RESERVED_CATEGORY_NAMES_LOWER.has(String(name || '').trim().toLowerCase());
}

/**
 * "123/2026" -> "Autos 123-2026". Sin número de procedimiento válido -> "General".
 */
function asuntoFromProcedureNumber(procedureNumber) {
    const match = /^(\d{1,5})[/\-](\d{2,4})$/.exec(String(procedureNumber || '').trim());
    return match ? `Autos ${match[1]}-${match[2]}` : GENERAL_ASUNTO;
}

/**
 * Deduce el asunto de un documento ya archivado a partir de su nombre o de su resumen
 * (por ejemplo "Demanda_Autos_123-2026_..."). Se usa al migrar carpetas antiguas.
 */
function inferAsuntoFromText(...texts) {
    for (const text of texts) {
        const match = /autos[\s_]*(?:n[º°o.]*\s*)?(\d{1,5})[/\-](\d{2,4})/i.exec(String(text || ''));
        if (match) return `Autos ${match[1]}-${match[2]}`;
    }
    return GENERAL_ASUNTO;
}

/**
 * Interpreta la ruta relativa de un archivo (respecto a la carpeta de casos) y devuelve
 * { caseName, asunto, subfolder, legacy }.
 *  - Estructura actual:  Cliente / Asunto / Categoría / archivo
 *  - Estructura antigua: Cliente / Categoría / archivo  (legacy: true, asunto "General")
 */
function parseCaseRelativePath(relativePath) {
    const parts = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
    const caseName = parts[0] || 'Desconocido';

    // Archivo suelto directamente en la carpeta del cliente
    if (parts.length <= 2) {
        return { caseName, asunto: GENERAL_ASUNTO, subfolder: 'Otros', legacy: true };
    }
    // Estructura antigua: la segunda parte es una categoría conocida
    if (isReservedCategoryName(parts[1])) {
        return { caseName, asunto: GENERAL_ASUNTO, subfolder: parts[1], legacy: true };
    }
    // Cliente / Asunto / archivo (sin categoría)
    if (parts.length === 3) {
        return { caseName, asunto: parts[1], subfolder: 'Otros', legacy: false };
    }
    return { caseName, asunto: parts[1], subfolder: parts[2], legacy: false };
}

/**
 * Ruta de un archivo con la estructura actual, a partir de sus partes (para construir destinos).
 */
function buildCaseRelativePath(caseName, asunto, subfolder, fileName) {
    return path.join(caseName, asunto || GENERAL_ASUNTO, subfolder || 'Otros', fileName);
}

module.exports = {
    GENERAL_ASUNTO,
    REVIEW_CASE_NAME,
    STANDARD_CASE_SUBFOLDERS,
    RESERVED_CATEGORY_NAMES,
    isReservedCategoryName,
    asuntoFromProcedureNumber,
    inferAsuntoFromText,
    parseCaseRelativePath,
    buildCaseRelativePath
};
