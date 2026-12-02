#!/usr/bin/env node
/**
 * Migra la carpeta de casos de la estructura antigua a la nueva:
 *
 *   ANTES:  Cliente / Categoría / archivo
 *   AHORA:  Cliente / Asunto / Categoría / archivo      (asunto = "Autos 123-2026" o "General")
 *
 * Uso (cierra LexVault antes de aplicar):
 *   node scripts/migrarAsuntos.cjs                 -> SIMULACIÓN: solo muestra lo que haría, no cambia nada
 *   node scripts/migrarAsuntos.cjs --aplicar       -> copia de seguridad + movimiento real + metadatos
 *   node scripts/migrarAsuntos.cjs --aplicar --sin-nube   -> igual, sin tocar Supabase
 *
 * Seguridad:
 *  - Antes de mover nada se copia TODA la carpeta de casos y el archivo de metadatos a una carpeta de copia.
 *  - Nunca se sobrescribe un archivo: si el destino existe, se añade _(1), _(2)...
 *  - Se guarda un registro con cada movimiento (origen, destino, ids antiguo y nuevo).
 *  - Es repetible: lo que ya está en la estructura nueva no se vuelve a mover.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomBytes } = require('node:crypto');
const {
    isReservedCategoryName,
    STANDARD_CASE_SUBFOLDERS,
    inferAsuntoFromText
} = require('../agents/caseLayout.cjs');

function listFilesRecursively(directory) {
    const found = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...listFilesRecursively(full));
        else if (entry.isFile()) found.push(full);
    }
    return found;
}

/**
 * ¿Queda algo que no sea una carpeta (archivo, enlace...) dentro de este directorio? Solo se borra una carpeta antigua si NO queda nada.
 */
function containsNonDirectory(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) return true;
        if (containsNonDirectory(path.join(directory, entry.name))) return true;
    }
    return false;
}

/**
 * Elimina las carpetas de categoría de la estructura antigua (Cliente / Categoría) que ya no contienen ningún archivo.
 * Solo borra carpetas sin archivos ni enlaces dentro; devuelve las rutas eliminadas.
 */
function cleanEmptyLegacyCategories(destDir) {
    const root = path.resolve(destDir);
    const removed = [];
    for (const client of fs.readdirSync(root, { withFileTypes: true })) {
        if (!client.isDirectory() || client.name.startsWith('.')) continue;
        const clientPath = path.join(root, client.name);
        for (const child of fs.readdirSync(clientPath, { withFileTypes: true })) {
            if (!child.isDirectory() || !isReservedCategoryName(child.name)) continue;
            const childPath = path.join(clientPath, child.name);
            if (!containsNonDirectory(childPath)) {
                fs.rmSync(childPath, { recursive: true, force: true });
                removed.push(path.relative(root, childPath));
            }
        }
    }
    return removed;
}

function uniqueDestination(destination, reserved) {
    if (!fs.existsSync(destination) && !reserved.has(destination)) return destination;
    const extension = path.extname(destination);
    const base = path.basename(destination, extension);
    const directory = path.dirname(destination);
    for (let counter = 1; counter < 10000; counter += 1) {
        const candidate = path.join(directory, `${base}_(${counter})${extension}`);
        if (!fs.existsSync(candidate) && !reserved.has(candidate)) return candidate;
    }
    throw new Error(`No se encontró un nombre libre para ${destination}`);
}

/**
 * Calcula qué archivos hay que mover. No cambia nada en disco.
 */
function planMigration(destDir, metadata = {}) {
    const moves = [];
    const reserved = new Set();
    const root = path.resolve(destDir);

    const addMove = (from, clientName, category, restPath) => {
        const relFrom = path.relative(root, from);
        const meta = metadata[relFrom] || {};
        const asunto = inferAsuntoFromText(path.basename(from), meta.newName, meta.summary);
        const target = uniqueDestination(path.join(root, clientName, asunto, category, restPath), reserved);
        reserved.add(target);
        moves.push({ from, to: target, relFrom, relTo: path.relative(root, target), asunto, category });
    };

    for (const client of fs.readdirSync(root, { withFileTypes: true })) {
        if (!client.isDirectory() || client.name.startsWith('.')) continue;
        const clientPath = path.join(root, client.name);

        for (const child of fs.readdirSync(clientPath, { withFileTypes: true })) {
            // Archivos ocultos o del sistema de Windows: no son documentos
            if (child.name.startsWith('.') || /^(desktop\.ini|thumbs\.db)$/i.test(child.name)) continue;
            const childPath = path.join(clientPath, child.name);
            if (child.isFile()) {
                // Archivo suelto en la carpeta del cliente
                addMove(childPath, client.name, 'Otros', child.name);
            } else if (child.isDirectory() && isReservedCategoryName(child.name)) {
                // Categoría de la estructura antigua: sus archivos pasan a Cliente / Asunto / Categoría
                for (const file of listFilesRecursively(childPath)) {
                    addMove(file, client.name, child.name, path.relative(childPath, file));
                }
            }
            // Cualquier otra carpeta ya es un asunto de la estructura nueva: no se toca.
        }
    }
    return moves;
}

function timestamp() {
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function saveJsonAtomically(file, data) {
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { encoding: 'utf-8', flag: 'wx' });
    fs.renameSync(temporary, file);
}

/**
 * Aplica la migración: copia de seguridad, movimientos, metadatos y registro.
 * Devuelve { moves, backupDir, logFile }.
 */
function applyMigration({ destDir, metadataFile, moves }) {
    const root = path.resolve(destDir);
    const stamp = timestamp();
    const backupDir = `${root}_copia_${stamp}`;
    if (fs.existsSync(backupDir)) throw new Error(`Ya existe la carpeta de copia ${backupDir}`);

    // 1. Copia de seguridad completa ANTES de mover nada
    fs.cpSync(root, backupDir, { recursive: true, errorOnExist: true });
    const backupMetadataFile = path.join(backupDir, '.lexvault_metadata.copia.json');
    if (metadataFile && fs.existsSync(metadataFile) && !path.resolve(metadataFile).startsWith(root)) {
        fs.copyFileSync(metadataFile, backupMetadataFile);
    }

    const metadata = metadataFile && fs.existsSync(metadataFile)
        ? JSON.parse(fs.readFileSync(metadataFile, 'utf-8'))
        : {};
    const done = [];
    const touchedAsuntos = new Set();
    const legacyCategoryDirs = new Set();

    // 2. Mover cada archivo y actualizar su entrada de metadatos
    try {
        for (const move of moves) {
            fs.mkdirSync(path.dirname(move.to), { recursive: true });
            fs.renameSync(move.from, move.to);
            move.oldId = Buffer.from(move.from).toString('base64url');
            move.newId = Buffer.from(move.to).toString('base64url');
            done.push(move);

            const entry = metadata[move.relFrom];
            if (entry) {
                delete metadata[move.relFrom];
                // newName sigue el nombre real del archivo (puede llevar _(1) si el destino ya estaba ocupado)
                metadata[move.relTo] = {
                    ...entry,
                    id: move.newId,
                    newName: path.basename(move.to),
                    asunto: move.asunto,
                    subfolder: move.category
                };
            }
            touchedAsuntos.add(path.dirname(path.dirname(move.to)));
            legacyCategoryDirs.add(path.join(root, move.relFrom.split(path.sep)[0], move.relFrom.split(path.sep)[1] || ''));
        }
    } finally {
        // Aunque algo falle a medias, se guarda lo ya movido para que los metadatos no queden desfasados.
        if (metadataFile && done.length > 0) saveJsonAtomically(metadataFile, metadata);
    }

    // 3. Que cada asunto tenga todas las categorías estándar, y quitar las carpetas antiguas ya vacías
    for (const asuntoDir of touchedAsuntos) {
        for (const category of STANDARD_CASE_SUBFOLDERS) {
            fs.mkdirSync(path.join(asuntoDir, category), { recursive: true });
        }
    }
    for (const directory of legacyCategoryDirs) {
        try {
            if (fs.existsSync(directory) && fs.statSync(directory).isDirectory() && !containsNonDirectory(directory)) {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        } catch (error) {
            console.warn(`No se pudo limpiar la carpeta antigua ${directory}: ${error.message}`);
        }
    }

    // Las categorías antiguas que ya estaban vacías (sin archivos que mover) también sobran a nivel de cliente
    cleanEmptyLegacyCategories(root);

    // 4. Registro de lo hecho
    const logFile = path.join(backupDir, 'registro_migracion.json');
    saveJsonAtomically(logFile, {
        fecha: new Date().toISOString(),
        carpetaDeCasos: root,
        movimientos: done.map(({ from, to, oldId, newId, asunto, category }) => ({ from, to, oldId, newId, asunto, category }))
    });
    return { moves: done, backupDir, logFile };
}

async function main() {
    const apply = process.argv.includes('--aplicar');
    const skipCloud = process.argv.includes('--sin-nube');

    const { getSecret, hasSupabaseConfig } = require('../secretManager.cjs');
    const destDir = getSecret('DEST_DIR') || path.join(os.homedir(), 'Gestor_Casos');
    const metadataFile = process.env.LEXVAULT_METADATA_FILE || path.join(destDir, '.lexvault_metadata.json');

    if (!fs.existsSync(destDir)) {
        console.error(`No existe la carpeta de casos: ${destDir}`);
        process.exit(1);
    }
    const metadata = fs.existsSync(metadataFile) ? JSON.parse(fs.readFileSync(metadataFile, 'utf-8')) : {};
    const moves = planMigration(destDir, metadata);

    console.log(`Carpeta de casos: ${destDir}`);
    console.log(`Archivos que se moverían a la nueva estructura: ${moves.length}`);
    for (const move of moves) {
        console.log(`  ${move.relFrom}\n    -> ${move.relTo}   [asunto: ${move.asunto}]`);
    }
    if (moves.length === 0) {
        console.log('No hay nada que migrar: todo está ya en la estructura Cliente / Asunto / Categoría.');
        return;
    }
    if (!apply) {
        console.log('\nSIMULACIÓN: no se ha cambiado nada. Para aplicarlo (con copia de seguridad), cierra LexVault y ejecuta:');
        console.log('  node scripts/migrarAsuntos.cjs --aplicar');
        return;
    }

    const result = applyMigration({ destDir, metadataFile, moves });
    console.log(`\nHecho. ${result.moves.length} archivos movidos.`);
    console.log(`Copia de seguridad: ${result.backupDir}`);
    console.log(`Registro de movimientos: ${result.logFile}`);

    // 5. Nube: subir primero lo nuevo y solo después retirar lo antiguo (si falla la subida, lo antiguo se conserva)
    if (skipCloud || !hasSupabaseConfig()) {
        console.log('Nube: no se ha tocado (no está configurada, está en modo solo local o se pidió --sin-nube).');
        return;
    }
    const { syncFileToCloud, deleteFileFromCloud, toSafeStorageKey } = require('../cloudSync.cjs');
    const updatedMetadata = fs.existsSync(metadataFile) ? JSON.parse(fs.readFileSync(metadataFile, 'utf-8')) : {};
    let synced = 0;
    const failedFiles = [];
    for (const move of result.moves) {
        const parts = move.relFrom.split(path.sep);
        const entry = updatedMetadata[move.relTo] || {};
        const stats = fs.statSync(move.to);
        const newRecord = {
            ...entry,
            id: move.newId,
            name: path.basename(move.to),
            caseName: entry.caseName || parts[0],
            asunto: move.asunto,
            subfolder: move.category,
            fullPath: move.to,
            size: (stats.size / (1024 * 1024)).toFixed(2) + ' MB'
        };
        const uploaded = await syncFileToCloud(newRecord);
        if (!uploaded) {
            failedFiles.push(move.relTo);
            continue;
        }
        // La clave antigua de Storage no incluía el asunto (Cliente/Categoría/archivo): se borra esa, no la nueva.
        const oldName = path.basename(move.from);
        const oldCaseName = entry.caseName || parts[0];
        await deleteFileFromCloud({
            id: move.oldId,
            name: oldName,
            caseName: oldCaseName,
            subfolder: move.category
        }, { storagePath: toSafeStorageKey(oldCaseName, move.category, oldName, null) });
        synced += 1;
    }
    console.log(`Nube: ${synced} documentos sincronizados con la estructura nueva, ${failedFiles.length} con error (los antiguos se conservan).`);

    // Los fallos de la nube quedan en el registro: esta migración no se puede repetir (los archivos ya están movidos),
    // pero desde Ajustes de nube se puede lanzar una sincronización completa para subir lo que falte.
    const log = JSON.parse(fs.readFileSync(result.logFile, 'utf-8'));
    log.nube = { sincronizados: synced, fallidos: failedFiles };
    saveJsonAtomically(result.logFile, log);
    if (failedFiles.length > 0) {
        console.log('Los fallos de la nube están en el registro. Usa "Sincronizar" en los ajustes de nube para reintentarlos.');
    }
}

module.exports = { planMigration, applyMigration, cleanEmptyLegacyCategories };

if (require.main === module) {
    main().catch(error => {
        console.error('La migración falló:', error.message);
        process.exit(1);
    });
}
