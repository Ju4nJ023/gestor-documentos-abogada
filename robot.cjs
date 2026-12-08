const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomBytes } = require('node:crypto');
const { execFile, spawn } = require('child_process');
const express = require('express');
const multer = require('multer');
const { isAutomationEnabled } = require('./automationConfig.cjs');
const buzon = require('./buzonService.cjs');
const {
    createSession,
    csrfIsValid,
    getSession,
    setSessionCookie
} = require('./authService.cjs');
const {
    getSecret,
    isLocalPrivacyOnly,
    getLocalAIConfig,
    hasSupabaseConfig,
    getMaskedKeyStatus
} = require('./secretManager.cjs');
const {
    sanitizeFilename,
    analyzeWithMultiAgentLocal
} = require('./agents/orchestrator.cjs');
const {
    ensureCaseFolderStructure,
    executeMoveToCaseFolder,
    STANDARD_CASE_SUBFOLDERS
} = require('./agents/folderExecutorAgent.cjs');
const {
    GENERAL_ASUNTO,
    isReservedCategoryName,
    parseCaseRelativePath
} = require('./agents/caseLayout.cjs');
const {
    ensureLocalOllamaRunning
} = require('./agents/localOllamaClient.cjs');
const {
    setActiveCaseContext
} = require('./agents/contextMemory.cjs');
const {
    syncCaseToCloud,
    syncFileToCloud,
    deleteFileFromCloud,
    syncAllLocalToCloud,
    getCloudStatus,
    toSafeStorageKey,
    updateEnvCredentials,
    validateSupabaseCredentials
} = require('./cloudSync.cjs');
const { checkMiNubeConnection } = require('./minubeClient.cjs');

// Directorios de trabajo: Vigilar Descargas, Escritorio y Documentos (tanto local como OneDrive si existen)
const homeDir = os.homedir();
const candidateWatchDirs = [
    path.join(homeDir, 'Downloads'),
    path.join(homeDir, 'Desktop'),
    path.join(homeDir, 'Escritorio'),
    path.join(homeDir, 'OneDrive', 'Desktop'),
    path.join(homeDir, 'OneDrive', 'Escritorio'),
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Documentos'),
    path.join(homeDir, 'OneDrive', 'Documents'),
    path.join(homeDir, 'OneDrive', 'Documentos')
];
const WATCH_DIRS = [...new Set(candidateWatchDirs)].filter(dir => fs.existsSync(dir));
const WATCH_DIR = WATCH_DIRS[0] || path.join(homeDir, 'Downloads');
const DEST_DIR = getSecret('DEST_DIR') || path.join(homeDir, 'Gestor_Casos');
const METADATA_FILE = process.env.LEXVAULT_METADATA_FILE || path.join(DEST_DIR, '.lexvault_metadata.json');
// Los registros (auditoría y clasificación) guardan nombres de archivo de clientes: por defecto van a la carpeta de casos,
// que está FUERA de OneDrive, y no a la carpeta del proyecto (que OneDrive sincroniza con la nube).
const DATA_DIR = process.env.LEXVAULT_DATA_DIR || path.join(DEST_DIR, '.lexvault-data');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');
const SKIP_AUTOMATION = process.env.LEXVAULT_SKIP_AUTOMATION === 'true';
// La vigilancia automática mueve archivos de Descargas/Escritorio/Documentos: APAGADA por defecto (ver automationConfig.cjs).
const WATCHER_ENABLED = isAutomationEnabled(process.env);
const CLASSIFICATION_LOG = process.env.LEXVAULT_CLASSIFICATION_LOG || path.join(DATA_DIR, 'clasificacion.jsonl');

// Registro de cada decisión del clasificador (archivado / para revisar / descartado). Sin citas del documento.
function recordClassification(entry) {
    try {
        fs.mkdirSync(path.dirname(CLASSIFICATION_LOG), { recursive: true });
        fs.appendFileSync(CLASSIFICATION_LOG, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
        console.error('No se pudo guardar el registro de clasificación:', error);
    }
}

// Asegurar directorios
if (!fs.existsSync(DEST_DIR)) {
    fs.mkdirSync(DEST_DIR, { recursive: true });
}

// Tipos de archivo que LexVault acepta y puede abrir (documentos, fotos, vídeos y audios).
// Todo lo demás (.exe, .bat, .lnk, .hta, etc.) se rechaza al subir y no se abre desde la app.
const ALLOWED_EXTENSIONS = new Set([
    '.pdf', '.doc', '.docx', '.txt', '.text', '.md', '.rtf',
    '.png', '.jpg', '.jpeg', '.webp',
    '.mp4', '.avi', '.mov', '.mkv', '.wmv',
    '.mp3', '.wav', '.m4a', '.ogg', '.aac'
]);
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024; // 250 MB por archivo
const MAX_UPLOAD_FILES = 25;
// Tope total de una misma subida (todos los archivos juntos). Se puede cambiar con MAX_UPLOAD_BATCH_MB en .env.
const MAX_UPLOAD_BATCH_BYTES = (Number(getSecret('MAX_UPLOAD_BATCH_MB')) || 1024) * 1024 * 1024; // 1 GB por defecto

// Configuración de multer para subida manual temporal
const upload = multer({
    dest: path.join(os.tmpdir(), 'lexvault_uploads'),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES },
    fileFilter: (req, file, cb) => {
        if (ALLOWED_EXTENSIONS.has(path.extname(file.originalname).toLowerCase())) {
            return cb(null, true);
        }
        if (!req.rejectedUploads) req.rejectedUploads = [];
        req.rejectedUploads.push(file.originalname);
        cb(null, false);
    }
});

// Helper de retraso
const delay = ms => new Promise(res => setTimeout(res, ms));

// --- GESTIÓN DE METADATOS PERSISTENTES ---
function loadMetadata() {
    if (!fs.existsSync(METADATA_FILE)) return {};

    let metadata;
    try {
        metadata = JSON.parse(fs.readFileSync(METADATA_FILE, 'utf-8'));
    } catch (error) {
        throw new Error(`No se pudo leer .lexvault_metadata.json: ${error.message}`);
    }

    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw new Error('El archivo .lexvault_metadata.json no tiene el formato esperado.');
    }
    return metadata;
}

function saveMetadata(meta) {
    const temporaryFile = `${METADATA_FILE}.${randomBytes(8).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(temporaryFile, JSON.stringify(meta, null, 2), { encoding: 'utf-8', flag: 'wx' });
        fs.renameSync(temporaryFile, METADATA_FILE);
    } catch (error) {
        if (fs.existsSync(temporaryFile)) {
            try {
                fs.unlinkSync(temporaryFile);
            } catch (cleanupError) {
                console.error('No se pudo limpiar el archivo temporal de metadatos:', cleanupError);
            }
        }
        throw new Error(`No se pudo guardar .lexvault_metadata.json: ${error.message}`);
    }
}

function rollbackFileMove(sourcePath, destPath) {
    if (fs.existsSync(sourcePath)) {
        fs.rmSync(destPath, { force: true });
        return;
    }
    try {
        fs.renameSync(destPath, sourcePath);
    } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        fs.copyFileSync(destPath, sourcePath, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(destPath);
    }
}

function validateFolderSegment(value, label) {
    if (typeof value !== 'string') {
        const error = new Error(`${label} no es válido.`);
        error.statusCode = 400;
        throw error;
    }
    const segment = value.trim();
    const reservedName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
    if (
        segment.length < 1
        || segment.length > 100
        || segment === '.'
        || segment === '..'
        || /[<>:"/\\|?*\u0000-\u001f]/.test(segment)
        || /[. ]$/.test(segment)
        || reservedName.test(segment)
    ) {
        const error = new Error(`${label} contiene caracteres o un nombre no permitido.`);
        error.statusCode = 400;
        throw error;
    }
    return segment;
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

function getFormattedDate(dateObj = new Date()) {
    return dateObj.toISOString().split('T')[0];
}

// --- PIPELINE MULTI-AGENTE 100% LOCAL (AGENTE 1, AGENTE 2, AGENTE 3 Y AGENTE 4) ---
async function processAndMoveFile(sourcePath, originalFilename, options = {}) {
    console.log(`\n📄 [ARCHIVO DETECTADO]: ${originalFilename}`);
    console.log(`🔒 Iniciando Sistema Multi-Agente 100% Local (localhost:11434 - Privacidad RGPD)...`);

    const analysis = await analyzeWithMultiAgentLocal(sourcePath, originalFilename, DEST_DIR);
    const decision = analysis.decision || {};

    // Informa de cómo se decidió cada documento (lo usa la subida manual para mostrarlo en pantalla)
    // y lo deja anotado en el registro de clasificación (sin citas del texto: solo el resultado y el motivo).
    const report = (outcome, extra = {}) => {
        const entry = { originalName: originalFilename, outcome, ...decision, ...extra };
        if (typeof options.onDecision === 'function') options.onDecision(entry);
        // El registro vive en la carpeta del proyecto (OneDrive): solo resultado y quién decidió, nunca el motivo ni citas,
        // porque el motivo lo escribe la IA y podría repetir texto del documento.
        recordClassification({
            at: new Date().toISOString(),
            originalName: originalFilename,
            outcome,
            verdict: decision.verdict,
            decidedBy: decision.decidedBy
        });
    };

    // Los documentos DUDOSOS no se descartan: en una subida manual (orden explícita de la usuaria) se guardan en
    // "Por Revisar". En la vigilancia automática se dejan donde están, para no mover archivos que no se sabe qué son.
    const keepForReview = analysis.verdict === 'dudoso' && options.manualUpload === true;
    if (analysis.isLegalDocument !== true && !keepForReview) {
        console.log(`⏭️  [${analysis.method}] No archivado "${originalFilename}": ${analysis.reviewReason}`);
        report(analysis.verdict === 'personal' ? 'descartado' : 'sin_archivar');
        return false;
    }

    // Comprobar si este archivo ya fue importado previamente con el mismo nombre original
    const existingMeta = loadMetadata();
    const alreadyImported = Object.values(existingMeta).some(
        m => m.originalName === originalFilename && m.caseName === analysis.casoName
    );
    if (options.skipIfAlreadyImported && alreadyImported) {
        return false;
    }

    console.log(`✅ Análisis Multi-Agente completado (${analysis.method}):`);
    if (keepForReview) console.log('   ⚠️  Documento DUDOSO: se guarda en "Por Revisar" para revisión manual.');
    console.log(`   📂 Carpeta Caso + Fecha: "${analysis.casoName}" (Confianza: ${analysis.confidence})`);
    console.log(`   🗂️  Asunto: "${analysis.asunto || GENERAL_ASUNTO}"`);
    console.log(`   📁 Subcarpeta destino: "${analysis.subfolder}"`);
    console.log(`   🏷️  Nuevo nombre estandarizado: "${analysis.newName}"`);

    // Agente 4: Crear carpeta "<Caso> - <Fecha>", subcarpetas ('Demandas y Sentencias', 'Pruebas', etc.) y mover el archivo
    const metadata = loadMetadata();
    const { moved, finalFilename, destPath } = await executeMoveToCaseFolder(
        sourcePath,
        DEST_DIR,
        analysis.casoName,
        analysis.subfolder,
        analysis.newName,
        analysis.asunto || GENERAL_ASUNTO
    );

    if (!moved) {
        // No se pudo mover el archivo: que no quede como un silencio, sino anotado y visible en la respuesta de la subida
        report('error_al_mover', {
            reason: 'No se pudo guardar el archivo en la carpeta de destino (¿está abierto en otro programa?).'
        });
    }
    if (moved) {
        const relPath = path.relative(DEST_DIR, destPath);
        const fileId = Buffer.from(destPath).toString('base64url');
        try {
            const stats = fs.statSync(destPath);
            const metaEntry = {
                id: fileId,
                originalName: originalFilename,
                newName: finalFilename,
                caseName: analysis.casoName,
                asunto: analysis.asunto || GENERAL_ASUNTO,
                subfolder: analysis.subfolder,
                type: analysis.type,
                status: analysis.status,
                confidence: analysis.confidence,
                reviewReason: analysis.reviewReason,
                summary: analysis.summary,
                contentText: analysis.contentText || '',
                date: analysis.date,
                decision: analysis.decision || null // cómo se decidió: quién, por qué y con qué frase del texto
            };
            metadata[relPath] = metaEntry;
            saveMetadata(metadata);
            report(keepForReview ? 'revision' : 'archivado', {
                destination: { caseName: analysis.casoName, asunto: analysis.asunto || GENERAL_ASUNTO, subfolder: analysis.subfolder },
                finalPath: destPath // ruta real en disco: la usa el buzón para exportar; NO se envía al navegador
            });

            // Solo sincroniza con la nube si PRIVACY_LOCAL_ONLY es false
            if (hasSupabaseConfig()) {
                syncFileToCloud({
                    ...metaEntry,
                    name: finalFilename,
                    fullPath: destPath,
                    size: (stats.size / (1024 * 1024)).toFixed(2) + ' MB'
                }).catch(error => {
                    console.error(`No se pudo sincronizar "${finalFilename}" con la nube:`, error);
                });
            }
        } catch (error) {
            try {
                rollbackFileMove(sourcePath, destPath);
            } catch (rollbackError) {
                throw new Error(`${error.message} Además, no se pudo restaurar el archivo original: ${rollbackError.message}`);
            }
            throw error;
        }
    }
    return moved;
}

// --- SERVIDOR EXPRESS Y API REST ---
const app = express();
app.use(express.json());

// Solo aceptamos peticiones que lleguen desde la propia máquina.
// Así se bloquean el DNS rebinding (Host ajeno) y las peticiones lanzadas desde otras webs (Origin ajeno).
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLoopbackHostHeader(hostHeader) {
    if (!hostHeader) return false;
    try {
        return LOOPBACK_HOSTNAMES.has(new URL(`http://${hostHeader}`).hostname);
    } catch {
        return false;
    }
}

function isLoopbackOrigin(origin) {
    if (!origin) return true; // Peticiones sin cabecera Origin (mismo origen, herramientas locales)
    try {
        const { protocol, hostname } = new URL(origin);
        return (protocol === 'http:' || protocol === 'https:') && LOOPBACK_HOSTNAMES.has(hostname);
    } catch {
        return false;
    }
}

app.use((req, res, next) => {
    if (!isLoopbackHostHeader(req.get('host'))) {
        return res.status(403).json({ error: 'Host no permitido.' });
    }
    if (!isLoopbackOrigin(req.get('origin'))) {
        return res.status(403).json({ error: 'Origen no permitido.' });
    }
    next();
});

app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
});

app.get('/api/auth/session', (req, res) => {
    let session = getSession(req);
    if (!session) {
        session = createSession();
        setSessionCookie(res, session.sessionId, req.secure);
    }
    res.json({
        authenticated: true,
        user: session.user,
        csrfToken: session.csrfToken
    });
});

app.use('/api', (req, res, next) => {
    const publicRoutes = new Set([
        'GET /auth/session',
        'GET /health'
    ]);
    if (publicRoutes.has(`${req.method} ${req.path}`)) return next();

    const session = getSession(req);
    if (!session) {
        return res.status(401).json({ error: 'Inicia sesión para continuar.' });
    }

    req.authUser = session.user;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const providedToken = req.get('X-CSRF-Token');
        if (!csrfIsValid(session, providedToken)) {
            return res.status(403).json({ error: 'Token de seguridad caducado. Recarga la página e inténtalo de nuevo.' });
        }

        res.on('finish', () => {
            try {
                fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
                fs.appendFileSync(AUDIT_FILE, `${JSON.stringify({
                    at: new Date().toISOString(),
                    userId: req.authUser.id,
                    username: req.authUser.username,
                    method: req.method,
                    route: `${req.baseUrl}${req.route?.path || req.path}`,
                    status: res.statusCode
                })}\n`, { encoding: 'utf8', mode: 0o600 });
            } catch (error) {
                console.error('No se pudo guardar el registro de auditoría:', error);
            }
        });
    }
    next();
});

// Leer todos los archivos de Gestor_Casos
function getAllFiles(dirPath, arrayOfFiles = []) {
    if (!fs.existsSync(dirPath)) return arrayOfFiles;

    const metadata = loadMetadata();
    const items = fs.readdirSync(dirPath);

    items.forEach(item => {
        if (item.startsWith('.')) return; // Ignorar ocultos, .Papelera y .lexvault_metadata.json

        const fullPath = path.join(dirPath, item);
        const stats = fs.statSync(fullPath);

        if (stats.isDirectory()) {
            arrayOfFiles = getAllFiles(fullPath, arrayOfFiles);
        } else {
            const relativePath = path.relative(DEST_DIR, fullPath);
            // Cliente / Asunto / Categoría / archivo (también entiende la estructura antigua Cliente / Categoría / archivo)
            const layout = parseCaseRelativePath(relativePath);
            const casoName = layout.caseName;
            const subfolder = layout.subfolder;
            const ext = path.extname(item).toLowerCase();

            let type = 'file';
            if (['.pdf'].includes(ext)) type = 'pdf';
            else if (['.doc', '.docx'].includes(ext)) type = 'word';
            else if (['.txt', '.text', '.md', '.rtf'].includes(ext)) type = 'text';
            else if (['.mp4', '.avi', '.mov', '.mkv', '.wmv'].includes(ext)) type = 'video';
            else if (['.mp3', '.wav', '.m4a', '.ogg', '.aac'].includes(ext)) type = 'audio';
            else if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) type = 'image';

            const meta = metadata[relativePath] || {};

            arrayOfFiles.push({
                id: Buffer.from(fullPath).toString('base64url'),
                fullPath: fullPath,
                name: item,
                originalName: meta.originalName || item,
                type: type,
                caseName: meta.caseName || casoName,
                asunto: layout.asunto, // La ruta en disco manda: si alguien mueve el archivo a mano, el asunto sigue siendo el real
                subfolder: meta.subfolder || subfolder,
                size: (stats.size / (1024 * 1024)).toFixed(2) + ' MB',
                date: meta.date || stats.mtime.toISOString().split('T')[0],
                status: meta.status || (type === 'video' || type === 'audio' ? 'needs_review' : 'reviewed'),
                confidence: meta.confidence || 'media',
                reviewReason: meta.reviewReason || (meta.status === 'needs_review' ? 'Pendiente de revisión' : 'Clasificado'),
                summary: meta.summary || '',
                contentText: meta.contentText || meta.summary || '',
                decision: meta.decision || null
            });
        }
    });

    return arrayOfFiles;
}

// 1. Obtener lista de archivos
app.get('/api/files', (req, res) => {
    try {
        const filesList = getAllFiles(DEST_DIR);
        res.json(filesList.map(file => {
            const publicFile = { ...file };
            delete publicFile.fullPath;
            return publicFile;
        }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. Obtener lista de casos existentes (incluyendo carpetas vacías recién creadas)
app.get('/api/cases', (req, res) => {
    try {
        const cases = fs.readdirSync(DEST_DIR).filter(item => {
            const itemPath = path.join(DEST_DIR, item);
            return fs.statSync(itemPath).isDirectory() && !item.startsWith('.');
        });
        res.json(cases);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2b. Crear una nueva carpeta de Caso manualmente desde la web (con Nombre del Caso + Fecha y subcarpeta Pruebas)
app.post('/api/cases', (req, res) => {
    try {
        const rawName = (req.body.caseName || '').replace(/[<>:"/\\|?*]/g, '').trim();
        if (!rawName) {
            return res.status(400).json({ error: 'Nombre de caso vacío' });
        }
        const baseCase = /^caso\s+/i.test(rawName) ? rawName : `Caso ${rawName}`;
        const hasDate = /\d{4}-\d{2}-\d{2}/.test(baseCase);
        const finalCaseName = hasDate ? baseCase : `${baseCase} - ${getFormattedDate()}`;

        ensureCaseFolderStructure(DEST_DIR, finalCaseName, 'Pruebas');
        setActiveCaseContext({ caseFolder: finalCaseName, clientBaseName: baseCase });

        if (hasSupabaseConfig()) {
            syncCaseToCloud(finalCaseName).catch(() => {});
        }
        res.json({ success: true, caseName: finalCaseName });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Helper para decodificar ID de archivo
function resolveFilePath(fileId) {
    try {
        const decoded = Buffer.from(fileId, 'base64url').toString('utf-8');
        const resolvedPath = path.resolve(decoded);
        const resolvedRoot = path.resolve(DEST_DIR);
        const relativePath = path.relative(resolvedRoot, resolvedPath);
        if (
            !relativePath
            || relativePath === '..'
            || relativePath.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativePath)
        ) {
            return null;
        }

        const realRoot = fs.realpathSync(resolvedRoot);
        const realPath = fs.realpathSync(resolvedPath);
        const realRelativePath = path.relative(realRoot, realPath);
        if (
            !realRelativePath
            || realRelativePath === '..'
            || realRelativePath.startsWith(`..${path.sep}`)
            || path.isAbsolute(realRelativePath)
            || !fs.statSync(realPath).isFile()
        ) {
            return null;
        }
        return realPath;
    } catch (_) {}
    return null;
}

// 3. Servir archivo inline para el Visor Real (PDF, vídeo, audio, imagen)
app.get('/api/files/:id/view', (req, res) => {
    const filePath = resolveFilePath(req.params.id);
    if (!filePath) {
        return res.status(404).send('Archivo no encontrado');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.pdf': 'application/pdf',
        '.mp4': 'video/mp4',
        '.mov': 'video/quicktime',
        '.avi': 'video/x-msvideo',
        '.mkv': 'video/x-matroska',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.m4a': 'audio/mp4',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.doc': 'application/msword'
    };

    const contentType = mimeTypes[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(path.basename(filePath))}"`);
    fs.createReadStream(filePath).pipe(res);
});

// 4. Descargar archivo (mantenido por compatibilidad)
app.get('/api/files/:id/download', (req, res) => {
    const filePath = resolveFilePath(req.params.id);
    if (!filePath) {
        return res.status(404).send('Archivo no encontrado');
    }
    res.download(filePath);
});

// 4b. Abrir el archivo directamente en el programa de Windows (Word, Acrobat, etc.) SIN descargarlo a Descargas
app.post('/api/files/:id/open', (req, res) => {
    const filePath = resolveFilePath(req.params.id);
    if (!filePath) {
        return res.status(404).json({ error: 'Archivo no encontrado' });
    }
    if (!ALLOWED_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        return res.status(403).json({ error: 'Este tipo de archivo no se puede abrir desde LexVault.' });
    }
    // explorer.exe recibe la ruta como un único argumento, sin pasar por cmd.exe,
    // así que & % ^ o espacios en el nombre del archivo no se interpretan como comandos.
    // explorer.exe puede devolver código de salida distinto de 0 aun abriendo bien el archivo, por eso no lo tratamos como error.
    try {
        const child = spawn('explorer.exe', [filePath], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', (err) => {
            console.error('No se pudo abrir el archivo:', err);
        });
        child.unref();
        res.json({ success: true, message: 'Archivo abierto en Windows' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4c. Mostrar el archivo directamente en su carpeta del Explorador de Windows
app.post('/api/files/:id/reveal', (req, res) => {
    const filePath = resolveFilePath(req.params.id);
    if (!filePath) {
        return res.status(404).json({ error: 'Archivo no encontrado' });
    }
    execFile('explorer.exe', [`/select,${filePath}`], () => {
        res.json({ success: true, message: 'Carpeta abierta en Windows' });
    });
});

// 5. Revisar / Validar / Editar archivo (cambiar nombre, mover de caso o carpeta, aprobar)
app.put('/api/files/:id/review', (req, res) => {
    const filePath = resolveFilePath(req.params.id);
    if (!filePath) {
        return res.status(404).json({ error: 'Archivo no encontrado' });
    }

    try {
        const { newName, caseName, asunto, subfolder, status } = req.body || {};
        const currentLayout = parseCaseRelativePath(path.relative(DEST_DIR, filePath));
        const targetCase = validateFolderSegment(caseName, 'El nombre del caso');
        // Si no se indica asunto, el documento conserva el que ya tiene.
        const targetAsunto = (asunto === undefined || asunto === null || asunto === '')
            ? currentLayout.asunto
            : validateFolderSegment(asunto, 'El asunto');
        if (isReservedCategoryName(targetAsunto)) {
            return res.status(400).json({ error: 'El asunto no puede llamarse igual que una categoría.' });
        }
        const targetSubfolder = validateFolderSegment(subfolder, 'La carpeta');
        if (!STANDARD_CASE_SUBFOLDERS.includes(targetSubfolder) && targetSubfolder !== 'Otros') {
            return res.status(400).json({ error: 'La carpeta seleccionada no es una categoría admitida.' });
        }
        if (status !== undefined && !['reviewed', 'needs_review'].includes(status)) {
            return res.status(400).json({ error: 'El estado del documento no es válido.' });
        }

        const currentFilename = path.basename(filePath);
        let targetFilename = currentFilename;
        if (newName !== undefined && newName !== null && newName !== '') {
            if (
                typeof newName !== 'string'
                || newName.length > 180
                || /[<>:"/\\|?*\u0000-\u001f]/.test(newName)
                || /[. ]$/.test(newName)
            ) {
                return res.status(400).json({ error: 'El nombre del archivo contiene caracteres no permitidos.' });
            }
            const extension = path.extname(currentFilename);
            const cleanBaseName = sanitizeFilename(path.basename(newName, path.extname(newName)));
            if (!cleanBaseName || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleanBaseName)) {
                return res.status(400).json({ error: 'El nombre del archivo no es válido.' });
            }
            targetFilename = `${cleanBaseName}${extension}`;
        }

        const newCaseDir = path.join(DEST_DIR, targetCase);
        const newAsuntoDir = path.join(newCaseDir, targetAsunto);
        const newSubfolderDir = path.join(newAsuntoDir, targetSubfolder);
        fs.mkdirSync(newSubfolderDir, { recursive: true });
        const newFullPath = path.join(newSubfolderDir, targetFilename);
        const rootRealPath = fs.realpathSync(DEST_DIR);
        const targetDirectoryRealPath = fs.realpathSync(newSubfolderDir);
        assertPathWithinRoot(path.resolve(DEST_DIR), path.resolve(newFullPath));
        assertPathWithinRoot(rootRealPath, targetDirectoryRealPath);

        if (filePath !== newFullPath && fs.existsSync(newFullPath)) {
            return res.status(409).json({ error: 'Ya existe un documento con ese nombre en la carpeta seleccionada.' });
        }

        const metadata = loadMetadata();
        const oldRel = path.relative(DEST_DIR, filePath);
        const newRel = path.relative(DEST_DIR, newFullPath);
        const prevMeta = metadata[oldRel] || {};
        const newId = Buffer.from(newFullPath).toString('base64url');
        const updatedEntry = {
            ...prevMeta,
            id: newId,
            newName: targetFilename,
            caseName: targetCase,
            asunto: targetAsunto,
            subfolder: targetSubfolder,
            status: status || 'reviewed',
            reviewReason: status === 'reviewed' ? 'Revisado y validado por la letrada' : (prevMeta.reviewReason || 'Pendiente de revisión'),
            date: prevMeta.date || getFormattedDate()
        };

        if (filePath !== newFullPath) fs.renameSync(filePath, newFullPath);
        delete metadata[oldRel];
        metadata[newRel] = updatedEntry;
        try {
            saveMetadata(metadata);
        } catch (error) {
            if (filePath !== newFullPath) {
                try {
                    rollbackFileMove(filePath, newFullPath);
                } catch (rollbackError) {
                    throw new Error(`${error.message} Además, no se pudo restaurar el archivo original: ${rollbackError.message}`);
                }
            }
            throw error;
        }

        // Sincronizar cambio con Supabase si está configurado.
        // Primero se retira lo anterior y DESPUÉS se sube lo nuevo, en orden: antes se hacían a la vez
        // y, si la clave de Storage coincidía (p. ej. al cambiar solo tildes), el borrado podía eliminar el archivo recién subido.
        if (hasSupabaseConfig()) {
            const oldCaseName = prevMeta.caseName || currentLayout.caseName;
            const oldAsunto = currentLayout.asunto;
            const oldSubfolder = prevMeta.subfolder || currentLayout.subfolder;
            // Un archivo aún sin migrar se subió a la nube con la clave antigua (sin asunto): hay que borrar ESA, no la nueva.
            const oldStorageKey = toSafeStorageKey(
                oldCaseName, oldSubfolder, currentFilename, currentLayout.legacy ? null : oldAsunto
            );
            const sameStorageKey = oldStorageKey
                === toSafeStorageKey(targetCase, targetSubfolder, targetFilename, targetAsunto);
            const stats = fs.statSync(newFullPath);
            const cloudRecord = {
                ...updatedEntry,
                name: targetFilename,
                fullPath: newFullPath,
                size: (stats.size / (1024 * 1024)).toFixed(2) + ' MB'
            };
            (async () => {
                if (filePath !== newFullPath) {
                    const removed = await deleteFileFromCloud({
                        id: req.params.id,
                        name: currentFilename,
                        caseName: oldCaseName,
                        asunto: oldAsunto,
                        subfolder: oldSubfolder
                    }, { keepStorageObject: sameStorageKey, storagePath: oldStorageKey });
                    if (!removed) {
                        console.warn(`☁️ El documento anterior "${currentFilename}" sigue en la nube; revisa el estado de sincronización.`);
                    }
                }
                const synced = await syncFileToCloud(cloudRecord);
                if (!synced) {
                    console.warn(`☁️ "${targetFilename}" no se pudo sincronizar con la nube; revisa el estado de sincronización.`);
                }
            })().catch(error => {
                console.error(`Error inesperado al sincronizar "${targetFilename}" con la nube:`, error);
            });
        }

        res.json({
            success: true,
            message: 'Archivo actualizado con éxito',
            file: {
                id: newId,
                name: targetFilename,
                caseName: targetCase,
                asunto: targetAsunto,
                subfolder: targetSubfolder,
                status: status || 'reviewed'
            }
        });
    } catch (err) {
        res.status(Number.isInteger(err.statusCode) ? err.statusCode : 500).json({ error: err.message });
    }
});

// 6. Mover archivo a la Papelera de Seguridad (.Papelera) en vez de destruirlo permanentemente
app.delete('/api/files/:id', (req, res) => {
    const filePath = resolveFilePath(req.params.id);
    if (!filePath) {
        return res.status(404).json({ error: 'Archivo no encontrado' });
    }

    try {
        const trashDir = path.join(DEST_DIR, '.Papelera');
        if (!fs.existsSync(trashDir)) {
            fs.mkdirSync(trashDir, { recursive: true });
        }
        const safeTrashName = `${Date.now()}_${path.basename(filePath)}`;
        const trashPath = path.join(trashDir, safeTrashName);

        const metadata = loadMetadata();
        const rel = path.relative(DEST_DIR, filePath);
        const prevMeta = metadata[rel] || {};
        const oldLayout = parseCaseRelativePath(rel);

        fs.renameSync(filePath, trashPath);
        delete metadata[rel];
        try {
            saveMetadata(metadata);
        } catch (error) {
            try {
                rollbackFileMove(filePath, trashPath);
            } catch (rollbackError) {
                throw new Error(`${error.message} Además, no se pudo restaurar el archivo original: ${rollbackError.message}`);
            }
            throw error;
        }

        // Eliminar también de la nube si estaba sincronizado
        if (hasSupabaseConfig()) {
            deleteFileFromCloud({
                id: req.params.id,
                name: path.basename(filePath),
                caseName: prevMeta.caseName || oldLayout.caseName,
                asunto: oldLayout.asunto,
                subfolder: prevMeta.subfolder || oldLayout.subfolder
            }, {
                // Un archivo aún sin migrar se subió con la clave antigua (sin asunto)
                storagePath: toSafeStorageKey(
                    prevMeta.caseName || oldLayout.caseName,
                    prevMeta.subfolder || oldLayout.subfolder,
                    path.basename(filePath),
                    oldLayout.legacy ? null : oldLayout.asunto
                )
            }).then(removed => {
                if (!removed) {
                    console.warn(`☁️ "${path.basename(filePath)}" sigue en la nube; revisa el estado de sincronización.`);
                }
            }).catch(error => {
                console.error(`No se pudo retirar "${path.basename(filePath)}" de la nube:`, error);
            });
        }

        console.log(`🗑️  [Papelera de Seguridad] Archivo movido a: ${trashPath}`);
        res.json({ success: true, message: 'Archivo enviado a la Papelera de Seguridad (.Papelera)' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 7. Subida manual directa de archivos (drag and drop en la web)
// Si multer rechaza la subida (archivo demasiado grande o demasiados archivos), se responde con un mensaje claro en JSON.
function receiveUploads(req, res, next) {
    // Si el navegador declara el tamaño total y supera el tope, se rechaza antes de guardar nada en disco.
    // Si no declara el tamaño (subida "por partes"), no se puede aplicar el tope total, así que se rechaza.
    // El navegador siempre envía el tamaño al subir archivos desde la web de LexVault.
    if (req.headers['content-length'] === undefined) {
        return res.status(411).json({ error: 'La subida debe indicar su tamaño total (Content-Length).' });
    }
    const declaredBytes = Number(req.headers['content-length']);
    if (!Number.isFinite(declaredBytes) || declaredBytes > MAX_UPLOAD_BATCH_BYTES) {
        return res.status(413).json({
            error: `La subida completa supera el límite de ${Math.round(MAX_UPLOAD_BATCH_BYTES / (1024 * 1024))} MB. Súbela en varias partes.`
        });
    }
    upload.array('files')(req, res, (error) => {
        if (!error) return next();
        if (error instanceof multer.MulterError) {
            if (error.code === 'LIMIT_FILE_SIZE') {
                return res.status(413).json({ error: `Un archivo supera el límite de ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.` });
            }
            if (error.code === 'LIMIT_FILE_COUNT') {
                return res.status(400).json({ error: `Solo se pueden subir ${MAX_UPLOAD_FILES} archivos a la vez.` });
            }
            return res.status(400).json({ error: 'No se pudo recibir la subida.' });
        }
        return res.status(500).json({ error: error.message });
    });
}

app.post('/api/upload', receiveUploads, async (req, res) => {
    try {
        const rejectedUploads = req.rejectedUploads || [];
        if ((!req.files || req.files.length === 0) && rejectedUploads.length === 0) {
            return res.status(400).json({ error: 'No se enviaron archivos' });
        }

        const processed = [];
        const skipped = [];
        const decisions = []; // cómo se decidió cada documento: archivado / para revisar / descartado
        // Los archivos de un tipo no permitido se rechazan y se avisan; no se guardan.
        const failures = rejectedUploads.map(originalName => ({
            originalName,
            error: 'Este tipo de archivo no está permitido en LexVault.'
        }));
        for (const file of (req.files || [])) {
            try {
                const moved = await processAndMoveFile(file.path, file.originalname, {
                    manualUpload: true,
                    onDecision: entry => {
                        const publicEntry = { ...entry };
                        delete publicEntry.finalPath; // la ruta absoluta no sale hacia el navegador
                        decisions.push(publicEntry);
                    }
                });
                if (moved) processed.push({ originalName: file.originalname });
                else skipped.push({ originalName: file.originalname });
            } catch (error) {
                failures.push({
                    originalName: file.originalname,
                    error: error instanceof Error ? error.message : 'No se pudo procesar el archivo.'
                });
            } finally {
                if (fs.existsSync(file.path)) {
                    try {
                        fs.unlinkSync(file.path);
                    } catch (error) {
                        console.error(`No se pudo limpiar el archivo temporal de subida ${file.path}:`, error);
                    }
                }
            }
        }

        res.status(failures.length > 0 ? 207 : 200).json({
            success: failures.length === 0,
            processed,
            skipped,
            decisions,
            failures
        });
    } catch (err) {
        console.error('❌ [Subida] Error interno al procesar la subida manual:', err);
        res.status(500).json({ error: err.message });
    }
});

// 8. Estado del Sistema Multi-Agente 100% Local (localhost:11434) y Privacidad RGPD
app.get('/api/status', async (req, res) => {
    const ollamaStatus = SKIP_AUTOMATION
        ? { online: false, models: [] }
        : await ensureLocalOllamaRunning();
    const localCfg = getLocalAIConfig();
    res.json({
        online: true,
        aiEnabled: ollamaStatus.online,
        privacyLocalOnly: isLocalPrivacyOnly(),
        engineMode: 'Multi-Agente 100% Localhost (Ollama RGPD)',
        localAI: {
            ...localCfg,
            online: ollamaStatus.online,
            installedModels: ollamaStatus.models,
            agents: [
                'Agente 1: Filtro Privacidad y Relevancia Jurídica',
                'Agente 2: Analista de Expedientes (Caso + Fecha)',
                'Agente 3: Visión Local de Fotos y Vídeos (moondream + ffmpeg)',
                'Agente 4: Ejecutor de Carpetas y Pruebas en Disco'
            ]
        },
        watcherEnabled: WATCHER_ENABLED,
        watchDir: WATCHER_ENABLED ? WATCH_DIR : null,
        watchDirs: WATCHER_ENABLED ? WATCH_DIRS : [],
        destDir: DEST_DIR,
        cloud: getCloudStatus()
    });
});

// 9. Obtener estado detallado de Nube + Script SQL para configurar Supabase
app.get('/api/cloud/status', (req, res) => {
    let sqlScript = '';
    const sqlPath = path.join(__dirname, 'supabase_setup.sql');
    if (fs.existsSync(sqlPath)) {
        sqlScript = fs.readFileSync(sqlPath, 'utf-8');
    }
    res.json({
        ...getCloudStatus(),
        privacyLocalOnly: isLocalPrivacyOnly(),
        sqlScript
    });
});

// Comprobar la conexión con MiNube sin exponer el token ni los nombres de archivos
app.get('/api/minube/status', async (_req, res) => {
    try {
        const status = await checkMiNubeConnection(
            getSecret('MINUBE_URL'),
            getSecret('MINUBE_SYNC_TOKEN')
        );
        res.json(status);
    } catch (err) {
        const message = err instanceof Error ? err.message : 'No se pudo comprobar la conexión con MiNube.';
        console.warn(`☁️ [MiNube] ${message}`);
        res.status(502).json({
            configured: true,
            connected: false,
            error: message
        });
    }
});

// 10. Guardar configuración de Supabase y Contraseña desde la Web en .env y sincronizar
app.post('/api/cloud/config', async (req, res) => {
    if (req.authUser.role !== 'admin') {
        return res.status(403).json({ error: 'Solo el administrador puede cambiar la configuración de nube.' });
    }
    try {
        const { supabaseUrl, supabaseKey } = req.body || {};
        const validationError = validateSupabaseCredentials({ supabaseUrl, supabaseKey });
        if (validationError) {
            return res.status(400).json({ error: validationError });
        }
        updateEnvCredentials({ supabaseUrl, supabaseKey });

        let syncResult = { synced: false, reason: 'La nube no está configurada o el modo de privacidad local está activo.' };
        if (hasSupabaseConfig()) {
            const filesList = getAllFiles(DEST_DIR);
            const casesList = fs.readdirSync(DEST_DIR).filter(item => {
                const itemPath = path.join(DEST_DIR, item);
                return fs.statSync(itemPath).isDirectory() && !item.startsWith('.');
            });
            syncResult = await syncAllLocalToCloud(filesList, casesList);
        }

        res.json({
            success: true,
            cloud: getCloudStatus(),
            syncResult
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 11. Forzar sincronización completa de todos los archivos locales hacia Supabase
app.post('/api/cloud/sync', async (req, res) => {
    if (req.authUser.role !== 'admin') {
        return res.status(403).json({ error: 'Solo el administrador puede iniciar una sincronización completa.' });
    }
    try {
        const filesList = getAllFiles(DEST_DIR);
        const casesList = fs.readdirSync(DEST_DIR).filter(item => {
            const itemPath = path.join(DEST_DIR, item);
            return fs.statSync(itemPath).isDirectory() && !item.startsWith('.');
        });
        const syncResult = await syncAllLocalToCloud(filesList, casesList);
        res.json({
            success: syncResult.synced,
            cloud: getCloudStatus(),
            syncResult
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- BUZÓN DE ENTREGA Y DEVOLUCIÓN ---
// ENTREGAR (la abogada deja copias) -> LexVault clasifica COPIANDO -> RESULTADO (lote ordenado + índice + LISTO.txt).
// Es manual (botón "Procesar buzón"): no hay vigilancia continua ni puertos nuevos. Ver buzonService.cjs.
const BUZON_DIR = getSecret('BUZON_DIR') || path.join(homeDir, 'Buzon_LexVault');
const BUZON_REGISTRY = path.join(DEST_DIR, '.buzon_registro.json');
let buzonBusy = false;
try {
    buzon.ensureBuzonFolders(BUZON_DIR);
} catch (error) {
    console.warn(`⚠️ No se pudo preparar la carpeta del buzón (${BUZON_DIR}): ${error.message}`);
}

app.get('/api/buzon/estado', async (req, res) => {
    try {
        res.json(await buzon.getBuzonStatus({
            buzonDir: BUZON_DIR,
            registryFile: BUZON_REGISTRY,
            allowedExtensions: ALLOWED_EXTENSIONS,
            busy: buzonBusy
        }));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/buzon/procesar', async (req, res) => {
    if (buzonBusy) {
        return res.status(409).json({ error: 'Ya hay un lote en proceso. Espera a que termine.' });
    }
    buzonBusy = true;
    try {
        const summary = await buzon.runBatch({
            buzonDir: BUZON_DIR,
            destDir: DEST_DIR,
            registryFile: BUZON_REGISTRY,
            allowedExtensions: ALLOWED_EXTENSIONS,
            settleMs: Number(process.env.LEXVAULT_BUZON_SETTLE_MS ?? 2500),
            minAgeMs: Number(process.env.LEXVAULT_BUZON_MIN_AGE_MS ?? 2000),
            // Si la guarda pausó el lote (posible cifrado masivo), el usuario puede confirmar con { forzar: true }
            ignoreGuard: req.body && req.body.forzar === true,
            // Siempre sobre una COPIA temporal: el archivo de ENTREGAR nunca se mueve ni se borra.
            processFile: (copyPath, originalName, extra) => processAndMoveFile(copyPath, originalName, {
                manualUpload: true,
                onDecision: extra.onDecision
            })
        });
        res.json(summary);
    } catch (err) {
        console.error('❌ [Buzón] Error al procesar el lote:', err);
        res.status(500).json({ error: err.message });
    } finally {
        buzonBusy = false;
    }
});

app.post('/api/buzon/purgar', (req, res) => {
    const { batchId, confirmar } = req.body || {};
    if (confirmar !== true) {
        return res.status(400).json({ error: 'Falta la confirmación: la purga borra datos y no se puede deshacer.' });
    }
    if (buzonBusy) {
        return res.status(409).json({ error: 'Hay un lote en proceso. Espera a que termine.' });
    }
    try {
        const result = buzon.purgeBatch({
            buzonDir: BUZON_DIR,
            destDir: DEST_DIR,
            registryFile: BUZON_REGISTRY,
            metadataFile: METADATA_FILE,
            classificationLog: CLASSIFICATION_LOG,
            batchId
        });
        res.json(result);
    } catch (err) {
        const status = err.message.includes('no válido') ? 400 : (err.message.includes('no encontrado') ? 404 : 500);
        res.status(status).json({ error: err.message });
    }
});

const PORT = Number(getSecret('PORT', '3001')) || 3001;
app.listen(PORT, '127.0.0.1', async () => {
    const ollamaStatus = SKIP_AUTOMATION
        ? { online: false, models: [] }
        : await ensureLocalOllamaRunning();
    console.log(`📡 Backend escuchando en http://localhost:${PORT}`);
    console.log('==============================================================');
    if (SKIP_AUTOMATION) {
        console.log('🧪 MODO DE PRUEBA: IA local, escaneo inicial y vigilancia de carpetas desactivados.');
    } else {
        console.log('🔒 SISTEMA MULTI-AGENTE 100% LOCAL (PRIVACIDAD RGPD) INICIADO');
        console.log(`🧠 Motor IA Local: ${getMaskedKeyStatus()} [Online: ${ollamaStatus.online ? 'SÍ' : 'NO'}]`);
        console.log('   ├─ Agente 1: Filtro de Privacidad y Lectura PDF/Word');
        console.log('   ├─ Agente 2: Extractor de Caso + Fecha del Expediente');
        console.log('   ├─ Agente 3: Visión Local de Fotos y Vídeos (moondream + ffmpeg)');
        console.log('   └─ Agente 4: Creador de Carpetas (Caso - Fecha / Pruebas)');
        console.log(`🛡️  Privacidad Estricta Local: ${isLocalPrivacyOnly() ? 'ACTIVA (Ningún dato sale de este PC)' : 'Híbrida'}`);
    }
    if (WATCHER_ENABLED) {
        console.log(`👁️  Vigilando (${WATCH_DIRS.length} carpetas) — esto MUEVE archivos de esas carpetas:`);
        WATCH_DIRS.forEach(dir => console.log(`    - ${dir}`));
    } else {
        console.log('🔕 Vigilancia automática APAGADA (por defecto). No se mueve ningún archivo por su cuenta; actívala con LEXVAULT_AUTOMATION=true.');
    }
    console.log(`📮 Buzón de entrega y devolución: ${BUZON_DIR}`);
    console.log(`📁 Guardando casos en: ${DEST_DIR}`);
    console.log('==============================================================\n');
});

// --- ROBOT VIGILANTE MULTI-CARPETA (DESCARGAS, ESCRITORIO Y DOCUMENTOS) ---
const DOC_EXTS = ['.pdf', '.doc', '.docx'];
const MEDIA_EXTS = ['.mp4', '.avi', '.mov', '.mkv', '.wmv', '.mp3', '.wav', '.m4a', '.png', '.jpg', '.jpeg'];
const VALID_EXTS = [...DOC_EXTS, ...MEDIA_EXTS];
const processedRecently = new Set();

function isTemporaryOrUntitledFile(filename) {
    const lower = filename.toLowerCase();
    // Ignorar archivos temporales de Word/Office (~$...) o descargas a medias
    if (filename.startsWith('~$') || filename.startsWith('.~') || lower.endsWith('.tmp') || lower.endsWith('.crdownload')) {
        return true;
    }
    // Ignorar archivos de recuperación automática de Word o el nombre por defecto al hacer "Clic derecho -> Nuevo documento"
    if (
        lower.includes('recuperado automáticamente') ||
        lower.startsWith('nuevo documento') ||
        lower.startsWith('new microsoft') ||
        lower.startsWith('documento nuevo')
    ) {
        return true;
    }
    return false;
}

// Escaneo inicial al arrancar: busca documentos PDF/Word recientes (últimas 24h) en las carpetas vigiladas
async function scanRecentFilesInWatchedFolders() {
    const now = Date.now();
    const maxAgeMs = 24 * 60 * 60 * 1000; // 24 horas

    for (const watchDir of WATCH_DIRS) {
        try {
            const items = fs.readdirSync(watchDir);
            for (const item of items) {
                if (isTemporaryOrUntitledFile(item)) continue;
                const ext = path.extname(item).toLowerCase();
                if (!DOC_EXTS.includes(ext)) continue;

                const fullPath = path.join(watchDir, item);
                let stat;
                try {
                    stat = fs.statSync(fullPath);
                } catch (_) {
                    continue;
                }
                if (stat.isDirectory() || stat.size === 0) continue;

                // Solo analizar archivos creados/modificados recientemente
                if (now - stat.mtimeMs <= maxAgeMs) {
                    await processAndMoveFile(fullPath, item, {
                        skipIfAlreadyImported: true
                    });
                }
            }
        } catch (err) {
            console.warn(`⚠️ Error en escaneo inicial de ${watchDir}: ${err.message}`);
        }
    }
}

if (!WATCHER_ENABLED) {
    console.log('🔕 Escaneo inicial y vigilancia de carpetas omitidos (apagados por defecto).');
} else {
    // Ejecutar escaneo inicial al encender el robot
    scanRecentFilesInWatchedFolders();

    WATCH_DIRS.forEach(watchDir => {
        try {
            fs.watch(watchDir, async (eventType, filename) => {
                if (!filename) return;
                if (isTemporaryOrUntitledFile(filename)) return;

                const ext = path.extname(filename).toLowerCase();
                if (!VALID_EXTS.includes(ext)) return;

                const sourcePath = path.join(watchDir, filename);
                if (!fs.existsSync(sourcePath)) return;

                try {
                    const stat = fs.statSync(sourcePath);
                    if (stat.isDirectory() || stat.size === 0) return;
                } catch (_) {
                    return;
                }

                // Evitar procesar el mismo archivo múltiples veces por eventos duplicados de fs.watch
                if (processedRecently.has(sourcePath)) return;
                processedRecently.add(sourcePath);
                setTimeout(() => processedRecently.delete(sourcePath), 5000);

                await delay(1200); // Espera para que termine de guardarse en disco
                if (fs.existsSync(sourcePath)) {
                    try {
                        await processAndMoveFile(sourcePath, filename);
                    } catch (error) {
                        console.error(`No se pudo procesar "${filename}" de forma automática:`, error);
                    }
                }
            });
        } catch (err) {
            console.warn(`⚠️ No se pudo vigilar la carpeta ${watchDir}: ${err.message}`);
        }
    });
}
