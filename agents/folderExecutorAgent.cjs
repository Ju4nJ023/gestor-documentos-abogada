const fs = require('fs');
const path = require('path');

const delay = ms => new Promise(res => setTimeout(res, ms));

const STANDARD_CASE_SUBFOLDERS = [
    'Demandas y Sentencias',
    'Pruebas',
    'Notificaciones y Escritos',
    'Contratos',
    'Facturas y Costas'
];

function validatePathSegment(value, label) {
    if (
        typeof value !== 'string'
        || value.trim().length === 0
        || value.trim().length > 160
        || value.trim() === '.'
        || value.trim() === '..'
        || /[<>:"/\\|?*\u0000-\u001f]/.test(value)
        || /[. ]$/.test(value)
        || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(value.trim())
    ) {
        throw new Error(`${label} contiene caracteres o un nombre no permitido.`);
    }
    return value.trim();
}

function assertPathWithinRoot(rootPath, candidatePath) {
    const relativePath = path.relative(rootPath, candidatePath);
    if (
        !relativePath
        || relativePath === '..'
        || relativePath.startsWith(`..${path.sep}`)
        || path.isAbsolute(relativePath)
    ) {
        throw new Error('La ubicación de destino debe estar dentro de la carpeta de documentos.');
    }
}

/**
 * AGENTE 4: EJECUTOR DE CARPETAS Y ARCHIVOS EN DISCO LOCAL
 * Crea la estructura del expediente "<Nombre del Caso> - <Fecha>" con todas sus subcarpetas
 * (incluyendo 'Demandas y Sentencias' y 'Pruebas') y mueve el PDF, foto o vídeo a su ubicación exacta.
 */
function ensureCaseFolderStructure(destDir, caseFolderName, targetSubfolder = 'Otros') {
    const safeCaseFolderName = validatePathSegment(caseFolderName, 'El nombre del caso');
    const safeSubfolder = validatePathSegment(targetSubfolder, 'La carpeta');
    const rootPath = path.resolve(destDir);
    const caseFolderPath = path.join(rootPath, safeCaseFolderName);
    assertPathWithinRoot(rootPath, caseFolderPath);
    if (!fs.existsSync(caseFolderPath)) {
        fs.mkdirSync(caseFolderPath, { recursive: true });
        console.log(`📁 [Agente 4 - Ejecutor Disco] Creada carpeta de expediente: "${caseFolderName}"`);
    }
    const rootRealPath = fs.realpathSync(rootPath);
    assertPathWithinRoot(rootRealPath, fs.realpathSync(caseFolderPath));

    // Crear siempre las subcarpetas principales (especialmente Demandas y Sentencias y Pruebas)
    for (const sub of STANDARD_CASE_SUBFOLDERS) {
        const subPath = path.join(caseFolderPath, sub);
        if (!fs.existsSync(subPath)) {
            fs.mkdirSync(subPath, { recursive: true });
        }
    }

    const targetSubfolderPath = path.join(caseFolderPath, safeSubfolder);
    if (!fs.existsSync(targetSubfolderPath)) {
        fs.mkdirSync(targetSubfolderPath, { recursive: true });
    }
    assertPathWithinRoot(rootRealPath, fs.realpathSync(targetSubfolderPath));

    return {
        caseFolderPath,
        targetSubfolderPath
    };
}

/**
 * Mueve el archivo al expediente correspondiente evitando colisiones de nombre y soportando archivos abiertos en Word
 */
async function executeMoveToCaseFolder(sourcePath, destDir, caseFolderName, subfolder, proposedFilename) {
    const { targetSubfolderPath } = ensureCaseFolderStructure(destDir, caseFolderName, subfolder);

    let finalFilename = validatePathSegment(proposedFilename, 'El nombre del archivo');
    let destPath = path.join(targetSubfolderPath, finalFilename);
    let counter = 1;
    const ext = path.extname(finalFilename);
    const baseWithoutExt = path.basename(finalFilename, ext);

    while (fs.existsSync(destPath)) {
        finalFilename = `${baseWithoutExt}_(${counter})${ext}`;
        destPath = path.join(targetSubfolderPath, finalFilename);
        counter++;
    }

    const tryMoveOrCopy = async (src, dest, retries = 2) => {
        try {
            fs.renameSync(src, dest);
            console.log(`🚀 [Agente 4 - ÉXITO] Archivo movido y clasificado en:\n   ${dest}\n`);
            return true;
        } catch (err) {
            if ((err.code === 'EBUSY' || err.code === 'EPERM') && retries > 0) {
                console.log(`⚠️ [Agente 4] Archivo en uso (abierto en Word o descargándose). Reintentando en 1s...`);
                await delay(1000);
                return await tryMoveOrCopy(src, dest, retries - 1);
            } else if (err.code === 'EXDEV' || err.code === 'EBUSY' || err.code === 'EPERM') {
                let createdCopy = false;
                try {
                    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
                    createdCopy = true;
                    if (err.code === 'EXDEV') {
                        try {
                            fs.unlinkSync(src);
                        } catch (unlinkError) {
                            fs.unlinkSync(dest);
                            throw unlinkError;
                        }
                    }
                    console.log(`📋 [Agente 4 - COPIA DE RESPALDO] Archivo preparado en:\n   ${dest}\n`);
                    return true;
                } catch (copyErr) {
                    if (createdCopy && fs.existsSync(dest)) {
                        try {
                            fs.unlinkSync(dest);
                        } catch (cleanupError) {
                            console.error(`❌ [Agente 4] No se pudo limpiar la copia incompleta ${dest}: ${cleanupError.message}`);
                        }
                    }
                    console.error(`❌ [Agente 4] Error al copiar archivo bloqueado: ${copyErr.message}`);
                    return false;
                }
            } else {
                console.error(`❌ [Agente 4] Error al mover archivo: ${err.message}`);
                return false;
            }
        }
    };

    const moved = await tryMoveOrCopy(sourcePath, destPath);
    return {
        moved,
        finalFilename,
        destPath
    };
}

module.exports = {
    STANDARD_CASE_SUBFOLDERS,
    ensureCaseFolderStructure,
    executeMoveToCaseFolder,
    validatePathSegment
};
