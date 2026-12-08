/**
 * BUZÓN DE ENTREGA Y DEVOLUCIÓN
 *
 *   <Buzon_LexVault>/
 *       ENTREGAR/    <- la abogada deja aquí COPIAS de sus documentos (por USB, carpeta compartida, Syncthing...)
 *       RESULTADO/   <- LexVault deja aquí un lote ordenado: Cliente / Asunto / Categoría + indice.csv, y LISTO.txt al final
 *
 * Reglas de seguridad acordadas por el consejo de agentes:
 *  - LexVault NUNCA escribe, mueve ni borra nada dentro de ENTREGAR: solo lo lee. Se trabaja siempre sobre COPIAS.
 *  - El proceso es manual (un botón "Procesar buzón"), sin vigilancia continua ni servicios abiertos a la red.
 *  - Es idempotente: cada archivo se identifica por el SHA-256 de su contenido, así que procesar dos veces la misma
 *    carpeta no duplica nada.
 *  - Solo se procesan archivos "estables" (que no cambian de tamaño ni de fecha): un archivo a medio copiar o a medio
 *    sincronizar se deja para el siguiente lote.
 *  - La salida es atómica: el lote se escribe en una carpeta temporal y se renombra al terminar; LISTO.txt va el último.
 *  - Nada se descarta en silencio: lo que no se archiva se devuelve igualmente (carpeta "No archivados") y aparece en el índice.
 *  - La purga borra solo lo que este buzón creó y comprueba el resultado.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ENTRADA = 'ENTREGAR';
const SALIDA = 'RESULTADO';
const NO_ARCHIVADOS = 'No archivados';
const MAX_DEPTH = 8;
const DEFAULT_MAX_FILES = 300;
const DEFAULT_MAX_BYTES = 250 * 1024 * 1024;
const DEFAULT_MAX_BATCH_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB por lote; el resto pasa al siguiente
// lote-AAAAMMDD-HHMMSS, con un sufijo -2, -3... si dos lotes caen en el mismo segundo
const BATCH_ID_PATTERN = /^lote-\d{8}-\d{6}(-\d+)?$/;

const LEEME_TEXT = `BUZÓN DE ENTREGA Y DEVOLUCIÓN
==============================

Para entregar documentos:
  1. Abre la carpeta ENTREGAR.
  2. COPIA (no muevas) dentro los documentos que quieras ordenar. Tus originales deben seguir en tu ordenador.
  3. No borres ni cambies nada de lo que hayas dejado en ENTREGAR.
  4. Avisa a quien lo procesa. En esta prueba, no metas asuntos penales, de familia ni de menores.

Para recoger el resultado:
  1. Cuando te avisen, abre la carpeta RESULTADO.
  2. Dentro verás LISTO.txt y una carpeta con la fecha del lote.
  3. En esa carpeta están tus documentos ordenados (Cliente / Asunto / Categoría) y un archivo indice.csv que se abre con Excel.
  4. Lo que ponga "Para revisar" lo tienes que mirar tú: la clasificación es una propuesta automática, no una decisión.

Si algo no se entiende, no toques nada y pregunta.
`;

// ---------------------------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------------------------
function folders(buzonDir) {
    return { buzonDir, inbox: path.join(buzonDir, ENTRADA), outbox: path.join(buzonDir, SALIDA) };
}

function ensureBuzonFolders(buzonDir) {
    const f = folders(buzonDir);
    fs.mkdirSync(f.inbox, { recursive: true });
    fs.mkdirSync(f.outbox, { recursive: true });
    const leeme = path.join(buzonDir, 'LEEME.txt');
    if (!fs.existsSync(leeme)) fs.writeFileSync(leeme, LEEME_TEXT, 'utf-8');
    return f;
}

function sha256File(file) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let bytes;
        while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

/**
 * Huella SHA-256 en streaming y SIN bloquear el servidor (importante con archivos de cientos de MB).
 */
function sha256FileAsync(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(file);
        stream.on('error', reject);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function stamp(date) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function writeFileAtomic(file, content) {
    const temporary = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, content, { encoding: 'utf-8', flag: 'wx' });
    fs.renameSync(temporary, file);
}

/**
 * Lee el registro de huellas. Si NO existe, es un buzón nuevo (vacío). Si existe pero está dañado se lanza un error: tratarlo
 * como vacío haría que se reprocesara todo, duplicando documentos, y que la purga dijera "limpio" sin borrar nada.
 */
function readRegistry(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf-8');
    } catch (error) {
        if (error.code === 'ENOENT') return { version: 1, hashes: {}, lotes: {} };
        throw new Error(`No se pudo leer el registro del buzón (${error.code || error.message}).`);
    }
    try {
        const data = JSON.parse(text);
        return { version: 1, hashes: data.hashes || {}, lotes: data.lotes || {} };
    } catch {
        throw new Error(
            'El registro del buzón está dañado y no se puede leer. No se ha procesado ni borrado nada. '
            + 'Conserva una copia del archivo .buzon_registro.json y revísalo antes de continuar.'
        );
    }
}

function writeRegistry(file, registry) {
    writeFileAtomic(file, JSON.stringify(registry, null, 2));
}

function isTemporaryName(name) {
    const lower = name.toLowerCase();
    return name.startsWith('~$')
        || lower.endsWith('.tmp') || lower.endsWith('.crdownload') || lower.endsWith('.part') || lower.endsWith('.partial')
        || lower.startsWith('~syncthing~') || lower === 'desktop.ini' || lower === 'thumbs.db';
}

function isInside(root, candidate) {
    const relative = path.relative(root, candidate);
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function uniqueName(directory, name, used = new Set()) {
    const extension = path.extname(name);
    const base = path.basename(name, extension);
    let candidate = name;
    for (let counter = 1; used.has(candidate.toLowerCase()) || fs.existsSync(path.join(directory, candidate)); counter += 1) {
        candidate = `${base}_(${counter})${extension}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
}

// ---------------------------------------------------------------------------------------------
// Lectura de ENTREGAR (solo lectura)
// ---------------------------------------------------------------------------------------------
function listInboxFiles(inbox, { allowedExtensions, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    const files = [];
    const ignored = [];

    const walk = (directory, depth) => {
        if (depth > MAX_DEPTH) return;
        let entries;
        try {
            entries = fs.readdirSync(directory, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(directory, entry.name);
            const rel = path.relative(inbox, full);
            if (entry.name.startsWith('.')) continue; // marcadores de herramientas de sincronización (.stfolder...)
            if (entry.isSymbolicLink()) { ignored.push({ rel, why: 'enlace simbólico (no se sigue)' }); continue; }
            if (entry.isDirectory()) { walk(full, depth + 1); continue; }
            if (!entry.isFile()) { ignored.push({ rel, why: 'no es un archivo normal' }); continue; }
            if (isTemporaryName(entry.name)) { ignored.push({ rel, why: 'archivo temporal o a medias' }); continue; }
            if (entry.name.toLowerCase().includes('.sync-conflict-')) { ignored.push({ rel, why: 'copia de conflicto de sincronización' }); continue; }
            const extension = path.extname(entry.name).toLowerCase();
            if (allowedExtensions && !allowedExtensions.has(extension)) { ignored.push({ rel, why: 'tipo de archivo no permitido' }); continue; }
            let stat;
            try { stat = fs.statSync(full); } catch { continue; }
            if (stat.size === 0) { ignored.push({ rel, why: 'archivo vacío' }); continue; }
            if (stat.size > maxBytes) { ignored.push({ rel, why: 'supera el límite de tamaño' }); continue; }
            files.push({ full, rel, name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
        }
    };
    walk(inbox, 0);
    return { files, ignored };
}

async function filterStable(files, { settleMs = 2500, minAgeMs = 2000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now } = {}) {
    if (files.length === 0) return { stable: [], unstable: [] };
    if (settleMs > 0) await sleep(settleMs);
    const stable = [];
    const unstable = [];
    for (const file of files) {
        let stat;
        try { stat = fs.statSync(file.full); } catch { unstable.push({ ...file, why: 'desapareció mientras se leía' }); continue; }
        const unchanged = stat.size === file.size && stat.mtimeMs === file.mtimeMs;
        const oldEnough = now() - stat.mtimeMs >= minAgeMs;
        if (unchanged && oldEnough) stable.push(file);
        else unstable.push({ ...file, why: 'se está copiando o sincronizando todavía' });
    }
    return { stable, unstable };
}

// ---------------------------------------------------------------------------------------------
// Índice CSV (se abre con Excel en español: separador ";", UTF-8 con BOM)
// ---------------------------------------------------------------------------------------------
function csvCell(value) {
    let text = String(value ?? '').replace(/\r?\n/g, ' ');
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // evita que Excel ejecute una fórmula escrita en un nombre de archivo
    return /[";]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const OUTCOME_LABEL = {
    archivado: 'Archivado',
    revision: 'Para revisar',
    descartado: 'No archivado (documento personal)',
    sin_archivar: 'No archivado',
    duplicado: 'Duplicado (mismo contenido que otro de este lote, no se procesa)',
    error: 'Error al procesar'
};

function buildIndexCsv(rows) {
    const header = ['archivo', 'carpeta_en_entregar', 'resultado', 'cliente', 'asunto', 'categoria',
        'ruta_en_resultado', 'decidido_por', 'motivo', 'lectura', 'confianza'];
    const lines = rows.map(row => [
        row.name, row.entregarFolder, OUTCOME_LABEL[row.outcome] || row.outcome,
        row.cliente, row.asunto, row.categoria, row.resultRel,
        row.decidedBy, row.reason, row.readSource, row.confidence
    ].map(csvCell).join(';'));
    return `﻿${[header.join(';'), ...lines].join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------------------------
// Exportación del lote a RESULTADO (atómica)
// ---------------------------------------------------------------------------------------------
function exportBatch({ outbox, batchId, rows, destDir, inbox, totals, now }) {
    const temporary = path.join(outbox, `.tmp-${batchId}`);
    fs.rmSync(temporary, { recursive: true, force: true });
    fs.mkdirSync(temporary, { recursive: true });
    const usedNoArchived = new Set();

    const csvRows = rows.map(row => {
        let resultRel = '';
        let copyError = null;
        const finalPath = row.decision && row.decision.finalPath;
        try {
            if (row.outcome === 'duplicado') {
                resultRel = ''; // el contenido ya va en otra fila de este mismo lote: no se copia dos veces
            } else if ((row.outcome === 'archivado' || row.outcome === 'revision') && finalPath && fs.existsSync(finalPath) && isInside(destDir, finalPath)) {
                resultRel = path.relative(destDir, finalPath); // Cliente / Asunto / Categoría / archivo
                const target = path.join(temporary, resultRel);
                fs.mkdirSync(path.dirname(target), { recursive: true });
                fs.copyFileSync(finalPath, target, fs.constants.COPYFILE_EXCL);
            } else {
                // Nada se pierde: lo que no se archivó se devuelve tal cual en "No archivados".
                const directory = path.join(temporary, NO_ARCHIVADOS);
                fs.mkdirSync(directory, { recursive: true });
                const name = uniqueName(directory, row.file.name, usedNoArchived);
                fs.copyFileSync(row.file.full, path.join(directory, name), fs.constants.COPYFILE_EXCL);
                resultRel = path.join(NO_ARCHIVADOS, name);
            }
        } catch (error) {
            // Un archivo que no se puede copiar a RESULTADO (ruta demasiado larga, nombre raro...) no debe tumbar todo el lote:
            // queda anotado en el índice.
            copyError = `No se pudo copiar a RESULTADO (${error.code || error.message}).`;
            resultRel = '';
        }
        const destination = (row.decision && row.decision.destination) || {};
        return {
            name: row.file.name,
            entregarFolder: path.dirname(row.file.rel) === '.' ? '' : path.dirname(row.file.rel),
            outcome: row.outcome,
            cliente: destination.caseName || '',
            asunto: destination.asunto || '',
            categoria: destination.subfolder || '',
            resultRel,
            decidedBy: row.outcome === 'duplicado' ? 'Duplicado' : (row.error ? 'Error' : (row.decision && row.decision.decidedBy) || ''),
            reason: [row.error || row.note || (row.decision && row.decision.reason) || '', copyError].filter(Boolean).join(' '),
            readSource: row.decision && row.decision.readSource === 'texto' ? 'texto leído'
                : (row.decision && row.decision.readSource === 'sin texto' ? 'NO se pudo leer (escaneado)' : (row.decision && row.decision.readSource) || ''),
            confidence: row.decision && row.decision.confidence != null ? row.decision.confidence : ''
        };
    });

    fs.writeFileSync(path.join(temporary, 'indice.csv'), buildIndexCsv(csvRows), 'utf-8');
    const finalDir = path.join(outbox, batchId);
    fs.renameSync(temporary, finalDir);

    // LISTO.txt se escribe el ÚLTIMO: si existe, el lote está completo.
    const ready = `LISTO - ${batchId}
Fecha: ${now.toLocaleString('es-ES')}

Documentos nuevos en este lote: ${totals.total}
  Archivados:                ${totals.archivados}
  Para revisar (mira esto):  ${totals.revision}
  No archivados:             ${totals.noArchivados}
  Con error:                 ${totals.errores}
  Repetidos en este lote:    ${totals.duplicados || 0}
  Ya recibidos en lotes anteriores (no se repiten): ${totals.yaProcesados || 0}

Abre la carpeta "${batchId}": dentro están tus documentos ordenados por Cliente / Asunto / Categoría
y el archivo indice.csv (se abre con Excel) que explica qué se hizo con cada uno.

IMPORTANTE: la clasificación es una PROPUESTA automática. Revisa lo marcado "Para revisar" y la carpeta
"${NO_ARCHIVADOS}". Tus documentos originales siguen en ENTREGAR: no se han movido ni borrado.
`;
    writeFileAtomic(path.join(outbox, 'LISTO.txt'), ready);
    return { finalDir };
}

// ---------------------------------------------------------------------------------------------
// Guarda contra cambios masivos (posible cifrado malicioso / ransomware)
// ---------------------------------------------------------------------------------------------
const SUSPICIOUS_EXTENSIONS = /\.(locked|encrypted|crypt|crypted|enc|lockbit|wncry|wnry|ryk|cerber|locky|zepto|petya)$/i;
const MASS_CHANGE_MIN_FILES = 5;
const MASS_CHANGE_MIN_SHARE = 0.3;

/**
 * Si el contenido de MUCHOS archivos ya entregados ha cambiado de golpe (misma ruta, huella distinta), o aparecen archivos con
 * extensiones típicas de cifrado, el lote se PAUSA y se avisa. Puede ser normal (versiones nuevas) o un cifrado malicioso en
 * el equipo de quien entrega; con una carpeta sincronizada llegaría aquí como archivos "modificados".
 * Devuelve el motivo, o null si todo parece normal.
 */
function detectMassChange({ fresh, totalCandidates, registry, ignored }) {
    const suspicious = ignored.filter(item => SUSPICIOUS_EXTENSIONS.test(item.rel));
    if (suspicious.length > 0) {
        return `Hay ${suspicious.length} archivo(s) con extensión típica de cifrado malicioso (por ejemplo "${suspicious[0].rel}"). `
            + 'Revisa el equipo de quien entrega antes de seguir.';
    }
    const knownByPath = new Set();
    const knownByName = new Set(); // entradas antiguas del registro sin ruta
    for (const entry of Object.values(registry.hashes)) {
        if (entry.rel) knownByPath.add(entry.rel); else knownByName.add(entry.name);
    }
    const changed = fresh.filter(file => knownByPath.has(file.rel) || knownByName.has(file.name));
    if (changed.length >= MASS_CHANGE_MIN_FILES && changed.length >= MASS_CHANGE_MIN_SHARE * totalCandidates) {
        return `${changed.length} de ${totalCandidates} archivos de ENTREGAR ya se habían entregado y ahora tienen OTRO contenido. `
            + 'Puede ser normal (versiones nuevas) o un cifrado malicioso (ransomware). Revisa ENTREGAR; si es correcto, procesa de todos modos.';
    }
    return null;
}

// ---------------------------------------------------------------------------------------------
// Procesar un lote
// ---------------------------------------------------------------------------------------------
/**
 * @param {object} options
 * @param {string} options.buzonDir        Carpeta del buzón (con ENTREGAR y RESULTADO)
 * @param {string} options.destDir         Carpeta de casos de LexVault
 * @param {string} options.registryFile    Registro de huellas ya procesadas
 * @param {Function} options.processFile   async (copyPath, originalName, { onDecision }) => void; clasifica y archiva LA COPIA
 * @param {Set<string>} options.allowedExtensions
 */
async function runBatch(options) {
    const {
        buzonDir, destDir, registryFile, processFile, allowedExtensions,
        settleMs = 2500, minAgeMs = 2000, maxFiles = DEFAULT_MAX_FILES, maxBytes = DEFAULT_MAX_BYTES,
        maxBatchBytes = DEFAULT_MAX_BATCH_BYTES, ignoreGuard = false,
        workRoot = path.join(os.tmpdir(), 'lexvault_buzon'), sleep, now = () => new Date(),
        // Ganchos para pruebas: sustituyen el cálculo de huella, la exportación o el momento previo a la copia
        beforeCopy, hashFile = sha256FileAsync, exporter = exportBatch
    } = options;
    const { inbox, outbox } = ensureBuzonFolders(buzonDir);
    const registry = readRegistry(registryFile);

    const listing = listInboxFiles(inbox, { allowedExtensions, maxBytes });
    const { stable, unstable } = await filterStable(listing.files, { settleMs, minAgeMs, sleep });

    const fresh = [];
    const seenInThisBatch = new Map(); // huella -> primer archivo con ese contenido
    const duplicates = [];
    let alreadyProcessed = 0;
    for (const file of stable) {
        let hash;
        try {
            hash = await hashFile(file.full);
        } catch {
            // Un archivo bloqueado (abierto en otro programa) no debe tumbar el lote entero: se deja para el siguiente.
            unstable.push({ ...file, why: 'archivo bloqueado o ilegible (¿está abierto en otro programa?)' });
            continue;
        }
        if (registry.hashes[hash]) { alreadyProcessed += 1; continue; }
        if (seenInThisBatch.has(hash)) { duplicates.push({ file, duplicateOf: seenInThisBatch.get(hash).rel }); continue; }
        seenInThisBatch.set(hash, file);
        fresh.push({ ...file, hash });
    }

    const inProgress = unstable.map(file => ({ rel: file.rel, why: file.why }));
    const emptyTotals = { total: 0, archivados: 0, revision: 0, noArchivados: 0, errores: 0, restantes: 0 };
    const base = {
        nuevos: fresh.length,
        yaProcesados: alreadyProcessed,
        duplicadosEnElLote: duplicates.length,
        ignorados: listing.ignored,
        enCurso: inProgress
    };
    if (fresh.length === 0) return { ...base, loteId: null, ...emptyTotals, incompleto: false, errorExportacion: null };

    // Guarda contra cambios masivos: se pausa antes de procesar nada (salvo que el usuario lo confirme con ignoreGuard)
    if (!ignoreGuard) {
        const reason = detectMassChange({ fresh, totalCandidates: stable.length, registry, ignored: listing.ignored });
        if (reason) return { ...base, loteId: null, ...emptyTotals, incompleto: false, errorExportacion: null, pausado: true, motivoPausa: reason };
    }

    // Tamaño del lote: tope de archivos y de bytes totales; lo que no cabe queda para el siguiente lote.
    const batch = [];
    let accumulatedBytes = 0;
    for (const file of fresh) {
        if (batch.length >= maxFiles || (batch.length > 0 && accumulatedBytes + file.size > maxBatchBytes)) break;
        batch.push(file);
        accumulatedBytes += file.size;
    }
    const remaining = fresh.length - batch.length;
    const date = now();
    // Identificador único: si ya existe un lote con ese segundo (en RESULTADO o en el registro), se añade un sufijo.
    let batchId = `lote-${stamp(date)}`;
    for (let suffix = 2; fs.existsSync(path.join(outbox, batchId)) || registry.lotes[batchId]; suffix += 1) {
        batchId = `lote-${stamp(date)}-${suffix}`;
    }
    fs.mkdirSync(workRoot, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(workRoot, 'b-'));
    const rows = [];

    try {
        for (let index = 0; index < batch.length; index += 1) {
            const file = batch[index];
            const copyDir = path.join(workDir, String(index));
            fs.mkdirSync(copyDir, { recursive: true });
            const copyPath = path.join(copyDir, file.name);
            let decision = null;
            let error = null;
            let changedWhileCopying = false;
            try {
                if (beforeCopy) await beforeCopy(file); // gancho solo para pruebas
                // Siempre sobre una COPIA: el archivo de ENTREGAR no se toca.
                fs.copyFileSync(file.full, copyPath, fs.constants.COPYFILE_EXCL);
                // Se conserva la fecha de modificación original: el clasificador la usa como fecha del documento si el texto no trae ninguna.
                fs.utimesSync(copyPath, new Date(file.mtimeMs), new Date(file.mtimeMs));
                // La huella se comprueba sobre la COPIA: si el archivo cambió entre el cálculo y la copia, no se registra una huella equivocada.
                if (await sha256FileAsync(copyPath) !== file.hash) {
                    changedWhileCopying = true;
                } else {
                    await processFile(copyPath, file.name, { onDecision: entry => { decision = entry; } });
                }
            } catch (caught) {
                error = String(caught && caught.message ? caught.message : caught);
            } finally {
                fs.rmSync(copyDir, { recursive: true, force: true });
            }
            if (changedWhileCopying) {
                inProgress.push({ rel: file.rel, why: 'cambió mientras se copiaba: se procesará en el siguiente lote' });
                continue;
            }

            // "error_al_mover" (no se pudo guardar el archivo) cuenta como error y NO se registra: se reintentará en otro lote.
            if (!error && decision && decision.outcome === 'error_al_mover') error = decision.reason || 'No se pudo guardar el archivo.';
            const outcome = error ? 'error' : (decision ? decision.outcome : 'sin_archivar');
            rows.push({ file, hash: file.hash, outcome, decision, error });
            if (!error) {
                // Se registra la huella enseguida: si algo falla más tarde, este archivo no se vuelve a procesar.
                registry.hashes[file.hash] = {
                    batchId,
                    name: file.name,
                    rel: file.rel, // ruta relativa en ENTREGAR: permite detectar cambios masivos de contenido
                    size: file.size,
                    outcome,
                    finalRel: decision && decision.finalPath ? path.relative(destDir, decision.finalPath) : null,
                    at: date.toISOString()
                };
                writeRegistry(registryFile, registry);
            }
        }
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }

    // Si todos los archivos cambiaron mientras se copiaban, no hay lote que exportar.
    if (rows.length === 0) return { ...base, enCurso: inProgress, loteId: null, ...emptyTotals, incompleto: false, errorExportacion: null };

    const count = outcome => rows.filter(row => row.outcome === outcome).length;
    const totals = {
        total: rows.length,
        archivados: count('archivado'),
        revision: count('revision'),
        noArchivados: count('descartado') + count('sin_archivar'),
        errores: count('error'),
        duplicados: duplicates.length,
        yaProcesados: alreadyProcessed
    };
    // Los repetidos dentro del lote no se procesan dos veces, pero SÍ aparecen en el índice: nada se descarta en silencio.
    for (const duplicate of duplicates) {
        rows.push({ file: duplicate.file, outcome: 'duplicado', note: `Mismo contenido que "${duplicate.duplicateOf}"`, decision: null, error: null });
    }

    // Si la exportación falla, los archivos YA están archivados en LexVault: el lote se marca como incompleto y se avisa,
    // en lugar de perder el rastro de lo que se hizo.
    let exportError = null;
    try {
        exporter({ outbox, batchId, rows, destDir, inbox, totals, now: date });
    } catch (caught) {
        exportError = String(caught && caught.message ? caught.message : caught);
        fs.rmSync(path.join(outbox, `.tmp-${batchId}`), { recursive: true, force: true });
    }
    registry.lotes[batchId] = {
        at: date.toISOString(), ...totals, restantes: remaining,
        ...(exportError ? { incompleto: true, errorExportacion: exportError } : {})
    };
    writeRegistry(registryFile, registry);

    return { ...base, enCurso: inProgress, loteId: batchId, ...totals, restantes: remaining, incompleto: Boolean(exportError), errorExportacion: exportError };
}

// ---------------------------------------------------------------------------------------------
// Estado (para la interfaz)
// ---------------------------------------------------------------------------------------------
const hashCache = new Map();
const HASH_CACHE_LIMIT = 5000;

async function cachedHash(file) {
    const key = `${file.full}|${file.size}|${file.mtimeMs}`;
    if (!hashCache.has(key)) {
        if (hashCache.size >= HASH_CACHE_LIMIT) hashCache.clear(); // la caché no crece sin límite
        hashCache.set(key, await sha256FileAsync(file.full));
    }
    return hashCache.get(key);
}

async function getBuzonStatus({ buzonDir, registryFile, allowedExtensions, busy = false }) {
    const { inbox, outbox } = ensureBuzonFolders(buzonDir);
    const registry = readRegistry(registryFile);
    const listing = listInboxFiles(inbox, { allowedExtensions });
    let pending = 0;
    for (const file of listing.files) {
        try {
            if (!registry.hashes[await cachedHash(file)]) pending += 1;
        } catch {
            /* archivo bloqueado en este momento: no se cuenta como nuevo hasta que se pueda leer */
        }
    }
    const lotes = Object.entries(registry.lotes)
        .map(([id, info]) => ({ id, ...info, existe: fs.existsSync(path.join(outbox, id)) }))
        .sort((a, b) => b.id.localeCompare(a.id));
    return {
        carpeta: buzonDir,
        entregar: inbox,
        resultado: outbox,
        totalEnEntregar: listing.files.length,
        nuevos: pending,
        ignorados: listing.ignored.length,
        lotes,
        ocupado: busy
    };
}

// ---------------------------------------------------------------------------------------------
// Purga de un lote
// ---------------------------------------------------------------------------------------------
function walkFiles(directory, out = []) {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return out; }
    for (const entry of entries) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walkFiles(full, out);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

function containsAnyFile(directory) {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return true; }
    return entries.some(entry => !entry.isDirectory() || containsAnyFile(path.join(directory, entry.name)));
}

/**
 * Tras borrar un archivo, sube por sus carpetas y elimina las que se hayan quedado SIN ningún archivo debajo
 * (solo carpetas vacías, incluido el esqueleto Asunto/Categorías). Solo toca las carpetas que contenían archivos purgados:
 * un cliente vacío creado a propósito con "Nuevo caso" no se toca.
 */
function pruneAncestorsOfRemovedFiles(destDir, removedRelPaths) {
    const root = path.resolve(destDir);
    for (const rel of removedRelPaths) {
        let directory = path.dirname(path.join(root, rel));
        while (directory.startsWith(root + path.sep) && fs.existsSync(directory) && !containsAnyFile(directory)) {
            fs.rmSync(directory, { recursive: true, force: true });
            directory = path.dirname(directory);
        }
    }
}

/**
 * Borra TODO lo que el buzón creó para un lote (o para "todos"): copias archivadas en la carpeta de casos (comprobadas
 * por su huella), metadatos, huellas del registro, la carpeta del lote en RESULTADO, LISTO.txt y las líneas del registro
 * de clasificación. NO toca ENTREGAR (son los originales de la abogada). Devuelve una comprobación de lo que queda.
 */
function purgeBatch({ buzonDir, destDir, registryFile, metadataFile, classificationLog, batchId }) {
    if (batchId !== 'todos' && !BATCH_ID_PATTERN.test(String(batchId))) throw new Error('Identificador de lote no válido.');
    const { outbox } = folders(buzonDir);
    const registry = readRegistry(registryFile);
    const entries = Object.entries(registry.hashes).filter(([, entry]) => batchId === 'todos' || entry.batchId === batchId);
    const batchIds = new Set(entries.map(([, entry]) => entry.batchId));
    if (batchId !== 'todos') batchIds.add(batchId);

    // Un lote que no está en el registro ni en RESULTADO no se "purga": se avisa (antes devolvía "limpio" sin haber borrado nada).
    if (batchId !== 'todos' && entries.length === 0
        && !fs.existsSync(path.join(outbox, batchId)) && !fs.existsSync(path.join(outbox, `.tmp-${batchId}`))) {
        throw new Error('Lote no encontrado: no está en el registro ni en RESULTADO. No se ha borrado nada.');
    }

    const wanted = new Map(entries.map(([hash, entry]) => [hash, entry]));
    const removedRel = new Set();
    const keptRel = new Set(); // mismo contenido pero NO es del lote: se conserva
    const notFound = [];
    let removedFiles = 0;

    // Si los metadatos de LexVault están dañados se ABORTA antes de borrar nada: tratarlos como vacíos y reescribirlos
    // destruiría el metadato de toda la carpeta de casos.
    let metadata = {};
    if (metadataFile && fs.existsSync(metadataFile)) {
        try {
            metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf-8'));
        } catch {
            throw new Error('Los metadatos de LexVault (.lexvault_metadata.json) están dañados y no se pueden leer. No se ha borrado nada.');
        }
    }

    // Archivos en la carpeta de casos (incluida .Papelera). Solo se borra un archivo si su contenido coincide con la huella
    // registrada Y además es realmente de este lote: está en la ruta exacta donde se archivó, o está en la papelera, o sus
    // metadatos dicen que vino con ese nombre. Un documento distinto con el mismo contenido se conserva.
    const bySize = new Map();
    for (const [, entry] of wanted) bySize.set(entry.size, (bySize.get(entry.size) || 0) + 1);
    const found = new Set();
    for (const file of walkFiles(destDir)) {
        const base = path.basename(file);
        if (base === path.basename(registryFile) || base === path.basename(metadataFile || '')) continue;
        let size;
        try { size = fs.statSync(file).size; } catch { continue; }
        if (!bySize.has(size)) continue;
        let hash;
        try { hash = sha256File(file); } catch { continue; } // archivo bloqueado: no se toca
        const entry = wanted.get(hash);
        if (!entry) continue;
        const rel = path.relative(destDir, file);
        const inTrash = rel.split(path.sep)[0] === '.Papelera';
        const sameAsArchived = entry.finalRel && rel === entry.finalRel;
        const cameFromBuzon = metadata[rel] && metadata[rel].originalName === entry.name;
        if (sameAsArchived || inTrash || cameFromBuzon) {
            fs.rmSync(file, { force: true });
            removedRel.add(rel);
            found.add(hash);
            removedFiles += 1;
        } else {
            keptRel.add(rel);
        }
    }
    for (const [hash, entry] of wanted) {
        if (entry.finalRel && !found.has(hash)) notFound.push(entry.finalRel);
    }

    // Metadatos
    let removedMetadata = 0;
    if (metadataFile && fs.existsSync(metadataFile)) {
        for (const key of Object.keys(metadata)) {
            if (removedRel.has(key)) { delete metadata[key]; removedMetadata += 1; }
        }
        writeFileAtomic(metadataFile, JSON.stringify(metadata, null, 2));
    }

    // Carpetas que hayan quedado sin ningún archivo tras borrar (solo las de los archivos purgados)
    pruneAncestorsOfRemovedFiles(destDir, removedRel);

    // Registro de clasificación (nombres de archivo de los documentos purgados)
    const names = new Set(entries.map(([, entry]) => entry.name));
    let removedLogLines = 0;
    if (classificationLog && fs.existsSync(classificationLog)) {
        const lines = fs.readFileSync(classificationLog, 'utf-8').split('\n').filter(Boolean);
        const keep = lines.filter(line => { try { return !names.has(JSON.parse(line).originalName); } catch { return true; } });
        removedLogLines = lines.length - keep.length;
        if (keep.length === 0) fs.rmSync(classificationLog, { force: true });
        else writeFileAtomic(classificationLog, `${keep.join('\n')}\n`);
    }

    // RESULTADO: carpeta del lote y LISTO.txt si corresponde a un lote purgado
    let removedBatchFolders = 0;
    for (const id of batchIds) {
        const folder = path.join(outbox, id);
        if (BATCH_ID_PATTERN.test(id) && fs.existsSync(folder)) { fs.rmSync(folder, { recursive: true, force: true }); removedBatchFolders += 1; }
        if (BATCH_ID_PATTERN.test(id)) fs.rmSync(path.join(outbox, `.tmp-${id}`), { recursive: true, force: true }); // lote a medias de una exportación fallida
        delete registry.lotes[id];
    }
    const ready = path.join(outbox, 'LISTO.txt');
    if (fs.existsSync(ready)) {
        const firstLine = fs.readFileSync(ready, 'utf-8').split('\n')[0] || '';
        if ([...batchIds].some(id => firstLine.includes(id))) fs.rmSync(ready, { force: true });
    }
    for (const [hash] of wanted) delete registry.hashes[hash];
    writeRegistry(registryFile, registry);

    // Comprobación final: ¿queda algo de lo purgado?
    const leftovers = {
        archivosEnLaCarpetaDeCasos: 0,
        carpetasDeLoteEnResultado: [...batchIds].filter(id => fs.existsSync(path.join(outbox, id))).length,
        huellasEnElRegistro: Object.values(readRegistry(registryFile).hashes).filter(entry => batchIds.has(entry.batchId)).length
    };
    const remainingHashes = new Set(wanted.keys());
    for (const file of walkFiles(destDir)) {
        let size;
        try { size = fs.statSync(file).size; } catch { continue; }
        if (!bySize.has(size)) continue;
        let hash;
        try { hash = sha256File(file); } catch { continue; }
        if (!remainingHashes.has(hash)) continue;
        if (!keptRel.has(path.relative(destDir, file))) leftovers.archivosEnLaCarpetaDeCasos += 1;
    }
    const clean = leftovers.archivosEnLaCarpetaDeCasos === 0 && leftovers.carpetasDeLoteEnResultado === 0 && leftovers.huellasEnElRegistro === 0;

    return {
        limpio: clean,
        borrados: { archivos: removedFiles, metadatos: removedMetadata, carpetasDeLote: removedBatchFolders, lineasDeRegistro: removedLogLines },
        noEncontrados: notFound.length,
        conservados: keptRel.size, // documentos con el mismo contenido que NO vinieron de este lote: no se tocan
        restos: leftovers,
        aviso: 'ENTREGAR no se ha tocado: contiene los originales. Vacíalo tú cuando ya no los necesites. '
            + 'La purga también retira de la papelera de LexVault (.Papelera) los archivos con el mismo contenido, y quita del '
            + 'registro de clasificación las líneas con el mismo nombre de archivo, aunque vengan de otra subida. '
            + 'Revisa también la Papelera de reciclaje de Windows y, si hay sincronización, la copia en el otro equipo.'
    };
}

module.exports = {
    ENTRADA,
    SALIDA,
    NO_ARCHIVADOS,
    BATCH_ID_PATTERN,
    LEEME_TEXT,
    ensureBuzonFolders,
    listInboxFiles,
    filterStable,
    buildIndexCsv,
    csvCell,
    runBatch,
    getBuzonStatus,
    purgeBatch,
    sha256File,
    readRegistry
};
