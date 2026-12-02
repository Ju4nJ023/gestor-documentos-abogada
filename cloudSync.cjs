const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { getSecret, hasSupabaseConfig, PROJECT_ENV_PATH } = require('./secretManager.cjs');

const BUCKET_NAME = 'lexvault-files';

let supabaseClient = null;
let lastSyncTime = null;
let lastSyncError = null;
let isSyncing = false;

/**
 * Normaliza una ruta para que sea segura como clave en Supabase Storage (sin tildes ni caracteres especiales)
 */
function toSafeStorageKey(caseName, subfolder, fileName, asunto = 'General') {
    const cleanPart = (str) =>
        String(str || 'General')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-zA-Z0-9._\-]/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '');

    // Cliente / Asunto / Categor\u00eda / archivo, igual que en el disco.
    // Con `asunto === null` se devuelve la clave antigua (Cliente / Categor\u00eda / archivo), que usa la migraci\u00f3n para limpiar la nube.
    if (asunto === null) {
        return `${cleanPart(caseName)}/${cleanPart(subfolder)}/${cleanPart(fileName)}`;
    }
    return `${cleanPart(caseName)}/${cleanPart(asunto)}/${cleanPart(subfolder)}/${cleanPart(fileName)}`;
}

/**
 * Limpia la URL de Supabase por si el usuario pega "/rest/v1/" al final
 */
function normalizeSupabaseUrl(rawUrl) {
    return String(rawUrl || '')
        .trim()
        .replace(/\/rest\/v1\/?$/i, '')
        .replace(/\/+$/, '');
}

/**
 * Obtiene o inicializa el cliente de Supabase si las credenciales están configuradas
 */
function getSupabase() {
    if (!hasSupabaseConfig()) {
        supabaseClient = null;
        return null;
    }
    if (!supabaseClient) {
        const url = normalizeSupabaseUrl(getSecret('SUPABASE_URL') || getSecret('VITE_SUPABASE_URL'));
        const key = getSecret('SUPABASE_KEY') || getSecret('VITE_SUPABASE_ANON_KEY');
        supabaseClient = createClient(url, key, {
            auth: { persistSession: false }
        });
    }
    return supabaseClient;
}

/**
 * Reinicia el cliente de Supabase tras actualizar variables en .env
 */
function reloadSupabaseClient() {
    supabaseClient = null;
    lastSyncError = null;
    return getSupabase();
}

/**
 * Valida las credenciales de Supabase antes de escribirlas en .env.
 * - La URL debe ser https://<proyecto>.supabase.co: así todos los archivos solo pueden subir a Supabase.
 * - La clave no puede contener espacios ni saltos de línea (evita inyectar variables en .env).
 * Devuelve un mensaje de error o null si todo es correcto.
 */
function validateSupabaseCredentials({ supabaseUrl, supabaseKey }) {
    if (supabaseUrl !== undefined) {
        if (typeof supabaseUrl !== 'string') return 'La URL de Supabase no es válida.';
        let parsed;
        try {
            parsed = new URL(supabaseUrl.trim());
        } catch {
            return 'La URL de Supabase no es válida.';
        }
        const isSupabaseHost = parsed.hostname.endsWith('.supabase.co');
        if (parsed.protocol !== 'https:' || !isSupabaseHost || parsed.search || parsed.hash) {
            return 'La URL debe tener el formato https://<proyecto>.supabase.co';
        }
    }
    if (supabaseKey !== undefined) {
        if (typeof supabaseKey !== 'string' || !/^[A-Za-z0-9._-]{20,500}$/.test(supabaseKey.trim())) {
            return 'La clave de Supabase no tiene un formato válido.';
        }
    }
    return null;
}

/**
 * Guarda las credenciales de Supabase en el archivo .env local.
 * La clave se guarda solo como variable de servidor: nunca como VITE_*, porque Vite la incrusta en el navegador.
 */
function updateEnvCredentials({ supabaseUrl, supabaseKey }) {
    const validationError = validateSupabaseCredentials({ supabaseUrl, supabaseKey });
    if (validationError) throw new Error(validationError);

    let envContent = '';
    if (fs.existsSync(PROJECT_ENV_PATH)) {
        envContent = fs.readFileSync(PROJECT_ENV_PATH, 'utf-8');
    }

    const setOrUpdateVar = (content, key, value) => {
        if (value === undefined || value === null) return content;
        const cleanVal = String(value).trim();
        const regex = new RegExp(`^${key}=.*$`, 'm');
        if (regex.test(content)) {
            return content.replace(regex, `${key}=${cleanVal}`);
        }
        return content.trimEnd() + `\n${key}=${cleanVal}\n`;
    };

    if (supabaseUrl !== undefined) {
        envContent = setOrUpdateVar(envContent, 'SUPABASE_URL', supabaseUrl);
        envContent = setOrUpdateVar(envContent, 'VITE_SUPABASE_URL', supabaseUrl);
        process.env.SUPABASE_URL = supabaseUrl.trim();
        process.env.VITE_SUPABASE_URL = supabaseUrl.trim();
    }
    if (supabaseKey !== undefined) {
        envContent = setOrUpdateVar(envContent, 'SUPABASE_KEY', supabaseKey.trim());
        process.env.SUPABASE_KEY = supabaseKey.trim();
    }
    fs.writeFileSync(PROJECT_ENV_PATH, envContent, 'utf-8');
    reloadSupabaseClient();
}

/**
 * Obtiene el MIME type según extensión
 */
function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.pdf': 'application/pdf',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.doc': 'application/msword',
        '.mp4': 'video/mp4',
        '.mov': 'video/quicktime',
        '.avi': 'video/x-msvideo',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.m4a': 'audio/mp4',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp'
    };
    return mimeTypes[ext] || 'application/octet-stream';
}

// --- LÍMITE DE ESPACIO EN LA NUBE ---
// Por defecto 5 GB (se puede cambiar con CLOUD_MAX_GB en .env). Al llegar al límite no se suben más archivos.
const CLOUD_LIMIT_BYTES = (Number(getSecret('CLOUD_MAX_GB')) || 5) * 1024 * 1024 * 1024;
const CLOUD_WARNING_RATIO = 0.9;
const USAGE_CACHE_MS = 30 * 1000;
let cachedUsage = { bytes: 0, at: 0 };

function parseSizeToBytes(size) {
    const match = /^([\d.,]+)\s*(KB|MB|GB)$/i.exec(String(size || '').trim());
    if (!match) return 0;
    const value = parseFloat(match[1].replace(',', '.'));
    if (!Number.isFinite(value)) return 0;
    const unit = match[2].toUpperCase();
    const multiplier = unit === 'GB' ? 1024 ** 3 : (unit === 'MB' ? 1024 ** 2 : 1024);
    return Math.round(value * multiplier);
}

/**
 * Espacio ocupado en la nube, sumando el tamaño de los documentos registrados en Supabase (con caché de 30 s).
 */
async function getCloudUsageBytes(supabase, { forceRefresh = false } = {}) {
    if (!forceRefresh && Date.now() - cachedUsage.at < USAGE_CACHE_MS) return cachedUsage.bytes;

    const pageSize = 1000;
    let total = 0;
    for (let from = 0; ; from += pageSize) {
        const { data, error } = await supabase.from('documents').select('size').range(from, from + pageSize - 1);
        if (error) throw error;
        for (const row of data) total += parseSizeToBytes(row.size);
        if (data.length < pageSize) break;
    }
    cachedUsage = { bytes: total, at: Date.now() };
    return total;
}

function resetCloudUsageCache() {
    cachedUsage = { bytes: 0, at: 0 };
}

/**
 * Lanza un error si subir `incomingBytes` más superaría el límite de la nube.
 * `replacedBytes` es lo que ya ocupaba ese mismo documento en la nube (al volver a sincronizarlo no cuenta dos veces).
 */
async function assertCloudHasRoom(supabase, incomingBytes, replacedBytes = 0) {
    const used = await getCloudUsageBytes(supabase);
    const projected = used - replacedBytes + incomingBytes;
    const toMb = bytes => (bytes / (1024 * 1024)).toFixed(0);
    if (projected > CLOUD_LIMIT_BYTES) {
        throw new Error(
            `Límite de la nube alcanzado: ocupa ${toMb(used)} MB de ${toMb(CLOUD_LIMIT_BYTES)} MB y este archivo no cabe. ` +
            'Libera espacio o amplía el plan antes de seguir sincronizando.'
        );
    }
    if (projected > CLOUD_LIMIT_BYTES * CLOUD_WARNING_RATIO) {
        console.warn(`☁️ [Aviso Nube] La nube está al ${Math.round((projected / CLOUD_LIMIT_BYTES) * 100)}% de su límite (${toMb(projected)} MB de ${toMb(CLOUD_LIMIT_BYTES)} MB).`);
    }
}

/**
 * Sincroniza una carpeta de Caso con la tabla `cases` en Supabase
 */
async function syncCaseToCloud(caseName) {
    const supabase = getSupabase();
    if (!supabase || !caseName) return false;

    try {
        const { error } = await supabase
            .from('cases')
            .upsert({ name: caseName }, { onConflict: 'name' });
        if (error) throw error;
        return true;
    } catch (err) {
        lastSyncError = err.message;
        console.warn(`☁️ [Aviso Nube] No se pudo sincronizar el caso "${caseName}": ${err.message}`);
        return false;
    }
}

/**
 * Sube un archivo físico a Supabase Storage y registra sus metadatos en la tabla `documents`
 */
async function syncFileToCloud(fileRecord) {
    const supabase = getSupabase();
    if (!supabase || !fileRecord) return false;

    try {
        await syncCaseToCloud(fileRecord.caseName);

        let publicUrl = fileRecord.publicUrl || '';
        const storagePath = toSafeStorageKey(fileRecord.caseName, fileRecord.subfolder, fileRecord.name, fileRecord.asunto);

        // Subir binario a Supabase Storage si existe en disco y pesa menos de 48 MB (límite plan gratuito Supabase = 50MB)
        // Si el binario no se puede subir, NO se registra el documento como sincronizado:
        // se lanza un error para que la sincronización lo cuente como fallido.
        if (fileRecord.fullPath && fs.existsSync(fileRecord.fullPath)) {
            const stats = fs.statSync(fileRecord.fullPath);
            if (stats.size > 48 * 1024 * 1024) {
                throw new Error(`El archivo supera 48 MB y no se ha subido a la nube.`);
            }
            // Comprobar que cabe en la nube antes de subir; si el documento ya estaba, su tamaño anterior no se cuenta dos veces.
            const { data: existingRow } = await supabase.from('documents').select('size').eq('id', fileRecord.id).maybeSingle();
            await assertCloudHasRoom(supabase, stats.size, parseSizeToBytes(existingRow && existingRow.size));

            const fileBuffer = fs.readFileSync(fileRecord.fullPath);
            const contentType = getMimeType(fileRecord.fullPath);

            const { error: uploadError } = await supabase.storage
                .from(BUCKET_NAME)
                .upload(storagePath, fileBuffer, {
                    contentType,
                    upsert: true
                });

            if (uploadError && !uploadError.message.includes('already exists')) {
                throw new Error(`No se pudo subir el archivo a Storage: ${uploadError.message}`);
            }
            const { data: urlData } = supabase.storage
                .from(BUCKET_NAME)
                .getPublicUrl(storagePath);
            if (urlData && urlData.publicUrl) {
                publicUrl = urlData.publicUrl;
            }
            // Actualizar el espacio usado en memoria para no consultar la nube en cada archivo de una sincronización larga.
            cachedUsage.bytes += stats.size - parseSizeToBytes(existingRow && existingRow.size);
        }

        // Guardar fila en la tabla `documents`
        const row = {
            id: fileRecord.id,
            name: fileRecord.name,
            original_name: fileRecord.originalName || fileRecord.name,
            type: fileRecord.type || 'pdf',
            case_name: fileRecord.caseName || 'Por Clasificar',
            asunto: fileRecord.asunto || 'General',
            subfolder: fileRecord.subfolder || 'Otros',
            size: fileRecord.size || '0.00 MB',
            date: fileRecord.date || new Date().toISOString().split('T')[0],
            status: fileRecord.status || 'reviewed',
            confidence: fileRecord.confidence || 'media',
            review_reason: fileRecord.reviewReason || '',
            summary: fileRecord.summary || '',
            content_text: fileRecord.contentText || '',
            storage_path: storagePath,
            public_url: publicUrl,
            updated_at: new Date().toISOString()
        };

        const { error: dbError } = await supabase
            .from('documents')
            .upsert(row, { onConflict: 'id' });

        if (dbError) throw dbError;

        lastSyncTime = new Date().toISOString();
        lastSyncError = null;
        return true;
    } catch (err) {
        // Si la tabla de Supabase es anterior a la estructura por asuntos, falta la columna `asunto`.
        const missingAsuntoColumn = /asunto/i.test(err.message) && /column/i.test(err.message);
        const message = missingAsuntoColumn
            ? 'La tabla de Supabase aún no tiene la columna "asunto". Ejecuta de nuevo supabase_setup.sql en el editor SQL de Supabase y vuelve a sincronizar.'
            : err.message;
        lastSyncError = message;
        console.warn(`☁️ [Aviso Nube] Error al sincronizar "${fileRecord.name}": ${message}`);
        return false;
    }
}

/**
 * Elimina un documento de la nube cuando se envía a la Papelera local
 */
async function deleteFileFromCloud(fileRecord, options = {}) {
    const supabase = getSupabase();
    if (!supabase || !fileRecord) return false;

    try {
        // Supabase no lanza excepciones: devuelve el fallo en `error`. Hay que mirarlo para no dar por bueno un borrado fallido.
        // `keepStorageObject` evita borrar el archivo cuando el documento nuevo usa la misma clave de Storage (p. ej. al renombrar solo tildes).
        if (!options.keepStorageObject) {
            // `storagePath` permite indicar una clave concreta (la migración borra la clave antigua, sin asunto).
            const storagePath = options.storagePath
                || toSafeStorageKey(fileRecord.caseName, fileRecord.subfolder, fileRecord.name, fileRecord.asunto);
            const { error: storageError } = await supabase.storage.from(BUCKET_NAME).remove([storagePath]);
            if (storageError) throw storageError;
        }
        const { error: dbError } = await supabase.from('documents').delete().eq('id', fileRecord.id);
        if (dbError) throw dbError;
        resetCloudUsageCache(); // El espacio ocupado ha cambiado: se vuelve a calcular en la próxima subida.
        lastSyncTime = new Date().toISOString();
        return true;
    } catch (err) {
        lastSyncError = err.message;
        console.warn(`☁️ [Aviso Nube] No se pudo retirar "${fileRecord.name}" de la nube: ${err.message}`);
        return false;
    }
}

/**
 * Sincroniza todos los expedientes y documentos locales hacia Supabase
 */
async function syncAllLocalToCloud(filesList = [], casesList = [], syncOperations = {}) {
    const supabase = getSupabase();
    if (!supabase || isSyncing) return { synced: false, reason: 'No configurado o ya sincronizando' };

    isSyncing = true;
    let syncedCount = 0;
    const failures = [];
    const syncCase = syncOperations.syncCase || syncCaseToCloud;
    const syncFile = syncOperations.syncFile || syncFileToCloud;
    try {
        for (const caseName of casesList) {
            if (!await syncCase(caseName)) {
                failures.push({ type: 'case', name: caseName });
            }
        }
        for (const file of filesList) {
            const ok = await syncFile(file);
            if (ok) syncedCount++;
            else failures.push({ type: 'file', name: file.name || 'Documento sin nombre' });
        }

        if (failures.length > 0) {
            const error = `Sincronización incompleta: ${failures.length} de ${casesList.length + filesList.length} elementos no se pudieron sincronizar.`;
            lastSyncError = error;
            return {
                synced: false,
                count: syncedCount,
                failedCount: failures.length,
                failures,
                error
            };
        }

        lastSyncTime = new Date().toISOString();
        lastSyncError = null;
        return { synced: true, count: syncedCount, failedCount: 0, lastSyncTime };
    } catch (err) {
        lastSyncError = err.message;
        return {
            synced: false,
            count: syncedCount,
            failedCount: failures.length + 1,
            failures,
            error: err.message
        };
    } finally {
        isSyncing = false;
    }
}

/**
 * Estado actual de la conexión con Supabase
 */
function getCloudStatus() {
    const url = getSecret('SUPABASE_URL') || getSecret('VITE_SUPABASE_URL');
    return {
        configured: hasSupabaseConfig(),
        supabaseUrl: url || '',
        // Último espacio conocido de la nube (0 hasta la primera sincronización) y su límite.
        usedBytes: cachedUsage.bytes,
        limitBytes: CLOUD_LIMIT_BYTES,
        isSyncing,
        lastSyncTime,
        lastSyncError
    };
}

module.exports = {
    toSafeStorageKey,
    parseSizeToBytes,
    assertCloudHasRoom,
    resetCloudUsageCache,
    CLOUD_LIMIT_BYTES,
    getSupabase,
    reloadSupabaseClient,
    updateEnvCredentials,
    validateSupabaseCredentials,
    syncCaseToCloud,
    syncFileToCloud,
    deleteFileFromCloud,
    syncAllLocalToCloud,
    getCloudStatus
};
