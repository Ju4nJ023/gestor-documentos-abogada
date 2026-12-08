const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const buzon = require('../buzonService.cjs');

const ALLOWED = new Set(['.pdf', '.txt', '.docx', '.jpg']);

function sha(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Fotografía del contenido de una carpeta: ruta relativa -> huella. Sirve para demostrar que no se modificó nada.
function snapshot(directory) {
    const result = {};
    const walk = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else result[path.relative(directory, full)] = sha(full);
        }
    };
    walk(directory);
    return result;
}

function makeWorkspace() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-buzon-test-'));
    const buzonDir = path.join(base, 'Buzon');
    const destDir = path.join(base, 'Gestor_Casos');
    fs.mkdirSync(destDir, { recursive: true });
    const { inbox, outbox } = buzon.ensureBuzonFolders(buzonDir);
    return {
        base, buzonDir, destDir, inbox, outbox,
        registryFile: path.join(destDir, '.buzon_registro.json'),
        metadataFile: path.join(destDir, '.lexvault_metadata.json'),
        classificationLog: path.join(base, 'clasificacion.jsonl'),
        workRoot: path.join(base, 'trabajo')
    };
}

// Clasificador simulado: archiva (MUEVE la copia de trabajo, igual que el real) o decide según el nombre.
function fakeProcess(destDir, metadataFile) {
    return async (copyPath, name, { onDecision }) => {
        const lower = name.toLowerCase();
        if (lower.startsWith('error')) throw new Error('fallo simulado');
        if (lower.startsWith('personal')) {
            onDecision({ originalName: name, outcome: 'descartado', verdict: 'personal', decidedBy: 'Reglas + IA coinciden', reason: 'Currículum', readSource: 'texto', confidence: 90 });
            return false;
        }
        const review = lower.startsWith('dudoso');
        const caseName = review ? 'Por Revisar' : 'Caso Prueba - 2026-01-01';
        const asunto = review ? 'General' : 'Autos 1-2026';
        const subfolder = review ? 'Otros' : 'Demandas y Sentencias';
        // Igual que el ejecutor real: si ya hay un archivo con ese nombre, se añade _(n) y nunca se sobrescribe
        const directory = path.join(destDir, caseName, asunto, subfolder);
        fs.mkdirSync(directory, { recursive: true });
        let target = path.join(directory, name);
        for (let counter = 1; fs.existsSync(target); counter += 1) {
            target = path.join(directory, `${path.basename(name, path.extname(name))}_(${counter})${path.extname(name)}`);
        }
        fs.renameSync(copyPath, target);
        // Metadatos como los del servidor real (la purga los usa para reconocer lo que vino del buzón)
        const metadata = fs.existsSync(metadataFile) ? JSON.parse(fs.readFileSync(metadataFile, 'utf-8')) : {};
        metadata[path.relative(destDir, target)] = { originalName: name, caseName, asunto, subfolder };
        fs.writeFileSync(metadataFile, JSON.stringify(metadata));
        onDecision({
            originalName: name, outcome: review ? 'revision' : 'archivado', verdict: review ? 'dudoso' : 'juridico',
            decidedBy: review ? 'Sin texto legible' : 'Reglas: juzgado + nº de autos', reason: 'prueba', readSource: 'texto', confidence: 80,
            destination: { caseName, asunto, subfolder }, finalPath: target
        });
        return true;
    };
}

function options(ws, extra = {}) {
    return {
        buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile, allowedExtensions: ALLOWED,
        settleMs: 0, minAgeMs: 0, workRoot: ws.workRoot,
        processFile: fakeProcess(ws.destDir, ws.metadataFile), ...extra
    };
}

test('processes the inbox by COPYING: the originals in ENTREGAR are untouched and the batch is exported atomically', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'demanda.pdf'), 'contenido de la demanda');
        fs.mkdirSync(path.join(ws.inbox, 'Cliente A'));
        fs.writeFileSync(path.join(ws.inbox, 'Cliente A', 'dudoso nota.txt'), 'texto dudoso');
        fs.writeFileSync(path.join(ws.inbox, 'personal cv.pdf'), 'curriculum');
        const before = snapshot(ws.inbox);

        const result = await buzon.runBatch(options(ws));

        assert.match(result.loteId, /^lote-\d{8}-\d{6}$/);
        assert.equal(result.total, 3);
        assert.equal(result.archivados, 1);
        assert.equal(result.revision, 1);
        assert.equal(result.noArchivados, 1);
        assert.equal(result.errores, 0);

        // Los originales siguen idénticos (mismo contenido y mismo número de archivos)
        assert.deepEqual(snapshot(ws.inbox), before);

        // Salida: estructura Cliente/Asunto/Categoría de COPIAS + No archivados + índice, y LISTO.txt al final
        const lote = path.join(ws.outbox, result.loteId);
        assert.equal(fs.readFileSync(path.join(lote, 'Caso Prueba - 2026-01-01', 'Autos 1-2026', 'Demandas y Sentencias', 'demanda.pdf'), 'utf8'), 'contenido de la demanda');
        assert.equal(fs.existsSync(path.join(lote, 'Por Revisar', 'General', 'Otros', 'dudoso nota.txt')), true);
        assert.equal(fs.readFileSync(path.join(lote, 'No archivados', 'personal cv.pdf'), 'utf8'), 'curriculum');
        assert.equal(fs.existsSync(path.join(ws.outbox, 'LISTO.txt')), true);
        assert.match(fs.readFileSync(path.join(ws.outbox, 'LISTO.txt'), 'utf8'), new RegExp(result.loteId));
        assert.deepEqual(fs.readdirSync(ws.outbox).filter(name => name.startsWith('.tmp-')), [], 'no debe quedar ningún lote a medias');

        // Índice en formato Excel español: BOM, separador ";" y una fila por documento
        const csv = fs.readFileSync(path.join(lote, 'indice.csv'), 'utf8');
        assert.equal(csv.charCodeAt(0), 0xFEFF);
        assert.equal(csv.trim().split('\r\n').length, 4, 'cabecera + 3 documentos');
        assert.match(csv, /Para revisar/);
        assert.match(csv, /No archivado \(documento personal\)/);
        assert.match(csv, /Archivado;Caso Prueba - 2026-01-01;Autos 1-2026;Demandas y Sentencias/);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('is idempotent: processing the same inbox again creates nothing new', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'a.pdf'), 'uno');
        fs.writeFileSync(path.join(ws.inbox, 'b.pdf'), 'dos');
        const first = await buzon.runBatch(options(ws));
        const lotesAfterFirst = fs.readdirSync(ws.outbox).sort();

        const second = await buzon.runBatch(options(ws));

        assert.equal(first.total, 2);
        assert.equal(second.loteId, null);
        assert.equal(second.nuevos, 0);
        assert.equal(second.yaProcesados, 2);
        assert.deepEqual(fs.readdirSync(ws.outbox).sort(), lotesAfterFirst);

        // Un archivo nuevo sí se procesa, y el repetido (mismo contenido con otro nombre) se detecta
        fs.writeFileSync(path.join(ws.inbox, 'c.pdf'), 'tres');
        fs.writeFileSync(path.join(ws.inbox, 'copia de a.pdf'), 'uno');
        const third = await buzon.runBatch(options(ws));
        assert.equal(third.total, 1);
        assert.equal(third.yaProcesados, 3 - 1 + 1, 'a, b y la copia de a ya estaban');
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('ignores temporary files, unsupported types, empty files and sync markers, and waits for unstable files', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'bueno.pdf'), 'documento bueno');
        fs.writeFileSync(path.join(ws.inbox, '~$temporal.docx'), 'x');
        fs.writeFileSync(path.join(ws.inbox, 'programa.exe'), 'MZ');
        fs.writeFileSync(path.join(ws.inbox, 'vacio.pdf'), '');
        fs.writeFileSync(path.join(ws.inbox, 'a medias.pdf.part'), 'x');
        fs.writeFileSync(path.join(ws.inbox, 'doc.sync-conflict-20260101-abc.pdf'), 'conflicto');
        fs.mkdirSync(path.join(ws.inbox, '.stfolder'));
        fs.writeFileSync(path.join(ws.inbox, '.stfolder', 'marcador.pdf'), 'no se mira');

        const result = await buzon.runBatch(options(ws));
        const reasons = result.ignorados.map(item => item.why).sort();

        assert.equal(result.total, 1);
        assert.ok(reasons.includes('tipo de archivo no permitido'));
        assert.ok(reasons.includes('archivo vacío'));
        assert.ok(reasons.includes('archivo temporal o a medias'));
        assert.ok(reasons.includes('copia de conflicto de sincronización'));
        assert.equal(result.ignorados.some(item => item.rel.includes('.stfolder')), false, 'las carpetas ocultas de sincronización ni se miran');

        // Un archivo recién escrito (menos de minAgeMs) no se toma todavía
        fs.writeFileSync(path.join(ws.inbox, 'recien.pdf'), 'recién copiado');
        const recent = await buzon.runBatch(options(ws, { minAgeMs: 60_000 }));
        assert.equal(recent.total, 0);
        assert.ok(recent.enCurso.some(item => item.rel === 'recien.pdf'));
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('a failing document is returned in "No archivados", reported as error, and retried in the next batch', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'error raro.pdf'), 'esto falla');
        fs.writeFileSync(path.join(ws.inbox, 'normal.pdf'), 'esto va bien');

        const first = await buzon.runBatch(options(ws));
        assert.equal(first.errores, 1);
        assert.equal(first.archivados, 1);
        assert.equal(fs.existsSync(path.join(ws.outbox, first.loteId, 'No archivados', 'error raro.pdf')), true);
        assert.match(fs.readFileSync(path.join(ws.outbox, first.loteId, 'indice.csv'), 'utf8'), /Error al procesar;.*fallo simulado/);

        const second = await buzon.runBatch(options(ws));
        assert.equal(second.nuevos, 1, 'el que falló no se registra y se reintenta');
        assert.equal(second.errores, 1);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('two batches in the same second get different ids and can both be purged', async () => {
    const ws = makeWorkspace();
    try {
        const fixedNow = () => new Date(2026, 0, 1, 10, 0, 0);
        fs.writeFileSync(path.join(ws.inbox, 'a.pdf'), 'uno');
        const first = await buzon.runBatch(options(ws, { now: fixedNow }));
        fs.writeFileSync(path.join(ws.inbox, 'b.pdf'), 'dos');
        const second = await buzon.runBatch(options(ws, { now: fixedNow }));

        assert.equal(first.loteId, 'lote-20260101-100000');
        assert.equal(second.loteId, 'lote-20260101-100000-2');
        assert.equal(fs.existsSync(path.join(ws.outbox, first.loteId)), true);
        assert.equal(fs.existsSync(path.join(ws.outbox, second.loteId)), true);

        const purge = buzon.purgeBatch({
            buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile,
            metadataFile: ws.metadataFile, batchId: second.loteId
        });
        assert.equal(purge.limpio, true);
        assert.equal(fs.existsSync(path.join(ws.outbox, first.loteId)), true, 'el otro lote no se toca');
        assert.equal(fs.existsSync(path.join(ws.outbox, second.loteId)), false);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('the index neutralises spreadsheet formulas and quotes separators', () => {
    assert.equal(buzon.csvCell('=HYPERLINK("http://malo")'), `"'=HYPERLINK(""http://malo"")"`);
    assert.equal(buzon.csvCell('+34 600'), "'+34 600");
    assert.equal(buzon.csvCell('a;b'), '"a;b"');
    assert.equal(buzon.csvCell('línea1\nlínea2'), 'línea1 línea2');
    assert.equal(buzon.csvCell(null), '');
});

test('purge removes only what the batch created, verifies the result and never touches ENTREGAR', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'demanda.pdf'), 'contenido de la demanda');
        fs.writeFileSync(path.join(ws.inbox, 'dudoso nota.txt'), 'texto dudoso');
        fs.writeFileSync(path.join(ws.inbox, 'personal cv.pdf'), 'curriculum');

        // Un documento NO relacionado con el buzón, con el mismo contenido que uno del lote, debe sobrevivir
        const unrelated = path.join(ws.destDir, 'Otro Cliente', 'General', 'Contratos', 'mi contrato.pdf');
        fs.mkdirSync(path.dirname(unrelated), { recursive: true });
        fs.writeFileSync(unrelated, 'contenido de la demanda');
        // Un cliente vacío creado a propósito ("Nuevo caso") no tiene nada que ver con el lote: la purga no debe tocarlo
        const emptyCase = path.join(ws.destDir, 'Caso Vacio Creado A Mano', 'General', 'Pruebas');
        fs.mkdirSync(emptyCase, { recursive: true });
        fs.writeFileSync(ws.metadataFile, JSON.stringify({ [path.relative(ws.destDir, unrelated)]: { originalName: 'mi contrato.pdf' } }));
        fs.writeFileSync(ws.classificationLog, `${JSON.stringify({ originalName: 'demanda.pdf', outcome: 'archivado' })}\n${JSON.stringify({ originalName: 'ajeno.pdf', outcome: 'archivado' })}\n`);

        const result = await buzon.runBatch(options(ws));
        const inboxBefore = snapshot(ws.inbox);

        const purge = buzon.purgeBatch({
            buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile,
            metadataFile: ws.metadataFile, classificationLog: ws.classificationLog, batchId: result.loteId
        });

        assert.equal(purge.limpio, true);
        assert.equal(purge.borrados.archivos, 2, 'demanda.pdf y dudoso nota.txt');
        assert.equal(purge.borrados.carpetasDeLote, 1);
        assert.equal(purge.borrados.lineasDeRegistro, 1, 'solo la línea de un documento del lote');
        assert.equal(purge.conservados, 1, 'el documento ajeno con el mismo contenido se conserva');
        assert.deepEqual(purge.restos, { archivosEnLaCarpetaDeCasos: 0, carpetasDeLoteEnResultado: 0, huellasEnElRegistro: 0 });

        assert.equal(fs.existsSync(path.join(ws.outbox, result.loteId)), false);
        assert.equal(fs.existsSync(path.join(ws.outbox, 'LISTO.txt')), false);
        assert.equal(fs.existsSync(path.join(ws.destDir, 'Por Revisar')), false, 'las carpetas vacías del lote desaparecen');
        assert.equal(fs.existsSync(path.join(ws.destDir, 'Caso Prueba - 2026-01-01')), false);
        assert.equal(fs.existsSync(path.join(ws.destDir, 'Caso Vacio Creado A Mano', 'General', 'Pruebas')), true, 'un cliente vacío creado a mano no se toca');
        assert.equal(fs.existsSync(unrelated), true);
        assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ws.metadataFile, 'utf8'))), [path.relative(ws.destDir, unrelated)]);
        assert.deepEqual(snapshot(ws.inbox), inboxBefore, 'ENTREGAR no se toca');
        assert.deepEqual(buzon.readRegistry(ws.registryFile).hashes, {});

        // Tras la purga, el mismo contenido vuelve a considerarse nuevo
        const again = await buzon.runBatch(options(ws));
        assert.equal(again.total, 3);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('a damaged registry stops everything instead of being read as empty (no reprocessing, no false "clean" purge)', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'a.pdf'), 'uno');
        fs.writeFileSync(ws.registryFile, '{ esto no es json');

        await assert.rejects(buzon.runBatch(options(ws)), /registro del buzón está dañado/);
        await assert.rejects(buzon.getBuzonStatus({ buzonDir: ws.buzonDir, registryFile: ws.registryFile, allowedExtensions: ALLOWED }), /dañado/);
        assert.throws(() => buzon.purgeBatch({
            buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile, metadataFile: ws.metadataFile, batchId: 'todos'
        }), /dañado/);
        assert.equal(fs.readFileSync(ws.registryFile, 'utf8'), '{ esto no es json', 'el registro dañado no se sobrescribe');
        assert.deepEqual(fs.readdirSync(ws.outbox), [], 'no se procesó nada');
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('purging a batch that does not exist reports it instead of saying "clean"', () => {
    const ws = makeWorkspace();
    try {
        assert.throws(() => buzon.purgeBatch({
            buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile, metadataFile: ws.metadataFile, batchId: 'lote-20260101-000000'
        }), /Lote no encontrado/);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('a locked or unreadable file is left for the next batch without breaking the rest', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'bloqueado.pdf'), 'abierto en otro programa');
        fs.writeFileSync(path.join(ws.inbox, 'normal.pdf'), 'se puede leer');
        const lockedHash = async file => {
            if (path.basename(file) === 'bloqueado.pdf') throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
            return buzon.sha256File(file);
        };

        const result = await buzon.runBatch(options(ws, { hashFile: lockedHash }));

        assert.equal(result.total, 1);
        assert.ok(result.enCurso.some(item => item.rel === 'bloqueado.pdf' && /bloqueado/.test(item.why)));
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('a file that changes between hashing and copying is not registered with a wrong fingerprint', async () => {
    const ws = makeWorkspace();
    try {
        const changing = path.join(ws.inbox, 'cambia.pdf');
        fs.writeFileSync(changing, 'versión inicial');
        let changed = false;
        const beforeCopy = async file => {
            if (!changed && file.name === 'cambia.pdf') { changed = true; fs.writeFileSync(changing, 'versión modificada mientras se copiaba'); }
        };

        const first = await buzon.runBatch(options(ws, { beforeCopy }));
        assert.equal(first.loteId, null);
        assert.ok(first.enCurso.some(item => item.rel === 'cambia.pdf' && /cambió/.test(item.why)));
        assert.deepEqual(buzon.readRegistry(ws.registryFile).hashes, {});

        // En el siguiente lote, ya estable, se procesa con la huella correcta
        const second = await buzon.runBatch(options(ws, { beforeCopy }));
        assert.equal(second.total, 1);
        assert.equal(Object.values(buzon.readRegistry(ws.registryFile).hashes)[0].size, fs.statSync(changing).size);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('if the export fails the batch is marked incomplete, the files stay registered and nothing half-written is left', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'a.pdf'), 'uno');
        const failingExporter = ({ outbox, batchId }) => {
            fs.mkdirSync(path.join(outbox, `.tmp-${batchId}`), { recursive: true }); // deja restos, como un fallo real a medias
            throw new Error('ENAMETOOLONG simulado');
        };

        const result = await buzon.runBatch(options(ws, { exporter: failingExporter }));

        assert.equal(result.incompleto, true);
        assert.match(result.errorExportacion, /ENAMETOOLONG/);
        assert.equal(result.archivados, 1, 'el archivo SÍ se archivó en LexVault');
        assert.deepEqual(fs.readdirSync(ws.outbox), [], 'ni lote a medias ni LISTO.txt');
        const registry = buzon.readRegistry(ws.registryFile);
        assert.equal(Object.keys(registry.hashes).length, 1, 'no se reprocesará ni duplicará');
        assert.equal(registry.lotes[result.loteId].incompleto, true);

        const status = await buzon.getBuzonStatus({ buzonDir: ws.buzonDir, registryFile: ws.registryFile, allowedExtensions: ALLOWED });
        assert.equal(status.lotes[0].incompleto, true);
        // La purga del lote incompleto también funciona
        assert.equal(buzon.purgeBatch({
            buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile, metadataFile: ws.metadataFile, batchId: result.loteId
        }).limpio, true);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('repeated content inside one batch is listed in the index as a duplicate, not silently dropped', async () => {
    const ws = makeWorkspace();
    try {
        fs.mkdirSync(path.join(ws.inbox, 'A'));
        fs.mkdirSync(path.join(ws.inbox, 'B'));
        fs.writeFileSync(path.join(ws.inbox, 'A', 'escrito.pdf'), 'mismo contenido');
        fs.writeFileSync(path.join(ws.inbox, 'B', 'copia del escrito.pdf'), 'mismo contenido');

        const result = await buzon.runBatch(options(ws));
        const csv = fs.readFileSync(path.join(ws.outbox, result.loteId, 'indice.csv'), 'utf8');

        assert.equal(result.total, 1);
        assert.equal(result.duplicadosEnElLote, 1);
        assert.equal(csv.trim().split('\r\n').length, 3, 'cabecera + el original + la fila del duplicado');
        assert.match(csv, /copia del escrito\.pdf;B;Duplicado \(mismo contenido/);
        assert.match(csv, /;Duplicado;"Mismo contenido que ""A\\escrito\.pdf"""/, 'la fila indica de cuál es copia');
        assert.match(fs.readFileSync(path.join(ws.outbox, 'LISTO.txt'), 'utf8'), /Repetidos en este lote:\s+1/);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('accents, equal names in different subfolders and a missing inbox are all handled', async () => {
    const ws = makeWorkspace();
    try {
        fs.mkdirSync(path.join(ws.inbox, 'Cliente Ñandú'));
        fs.mkdirSync(path.join(ws.inbox, 'Otro'));
        fs.writeFileSync(path.join(ws.inbox, 'Cliente Ñandú', 'Resolución Año.pdf'), 'primera');
        fs.writeFileSync(path.join(ws.inbox, 'Otro', 'Resolución Año.pdf'), 'segunda distinta');

        const result = await buzon.runBatch(options(ws));
        assert.equal(result.archivados, 2, 'el mismo nombre con contenido distinto no se pisa');
        const lote = path.join(ws.outbox, result.loteId, 'Caso Prueba - 2026-01-01', 'Autos 1-2026', 'Demandas y Sentencias');
        assert.deepEqual(fs.readdirSync(lote).sort(), ['Resolución Año.pdf', 'Resolución Año_(1).pdf']);
        assert.match(fs.readFileSync(path.join(ws.outbox, result.loteId, 'indice.csv'), 'utf8'), /Cliente Ñandú/);

        // Si ENTREGAR desaparece, se vuelve a crear en lugar de fallar
        fs.rmSync(ws.inbox, { recursive: true, force: true });
        const empty = await buzon.runBatch(options(ws));
        assert.equal(empty.loteId, null);
        assert.equal(fs.existsSync(ws.inbox), true);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('mass content changes (possible ransomware) pause the batch until the user confirms', async () => {
    const ws = makeWorkspace();
    try {
        for (let i = 1; i <= 8; i += 1) fs.writeFileSync(path.join(ws.inbox, `doc${i}.pdf`), `contenido original ${i}`);
        const first = await buzon.runBatch(options(ws));
        assert.equal(first.total, 8);

        // De golpe, 6 de los 8 archivos ya entregados cambian de contenido (como haría un cifrado malicioso)
        for (let i = 1; i <= 6; i += 1) fs.writeFileSync(path.join(ws.inbox, `doc${i}.pdf`), `CIFRADO ${i} ${'x'.repeat(30)}`);
        const hashesBefore = Object.keys(buzon.readRegistry(ws.registryFile).hashes).sort();

        const paused = await buzon.runBatch(options(ws));
        assert.equal(paused.pausado, true);
        assert.match(paused.motivoPausa, /6 de 8 archivos/);
        assert.equal(paused.loteId, null);
        assert.deepEqual(Object.keys(buzon.readRegistry(ws.registryFile).hashes).sort(), hashesBefore, 'no se procesó ni registró nada');
        assert.equal(fs.readdirSync(ws.outbox).filter(name => name.startsWith('lote-')).length, 1, 'no se creó un lote nuevo');

        // Con confirmación explícita, se procesa
        const forced = await buzon.runBatch(options(ws, { ignoreGuard: true }));
        assert.equal(forced.total, 6);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('a couple of updated files is normal and does not trigger the guard', async () => {
    const ws = makeWorkspace();
    try {
        for (let i = 1; i <= 10; i += 1) fs.writeFileSync(path.join(ws.inbox, `doc${i}.pdf`), `contenido ${i}`);
        await buzon.runBatch(options(ws));
        fs.writeFileSync(path.join(ws.inbox, 'doc1.pdf'), 'versión nueva de uno');
        fs.writeFileSync(path.join(ws.inbox, 'doc2.pdf'), 'versión nueva de dos');

        const result = await buzon.runBatch(options(ws));
        assert.equal(result.pausado, undefined);
        assert.equal(result.total, 2);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('files with typical encryption extensions pause the batch', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'normal.pdf'), 'un documento normal');
        fs.writeFileSync(path.join(ws.inbox, 'escrito.pdf.locked'), 'basura cifrada');

        const result = await buzon.runBatch(options(ws));
        assert.equal(result.pausado, true);
        assert.match(result.motivoPausa, /cifrado malicioso/);
        assert.equal(result.total, 0);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('the batch size is capped by bytes and the rest waits for the next batch', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'a.pdf'), 'a'.repeat(600));
        fs.writeFileSync(path.join(ws.inbox, 'b.pdf'), 'b'.repeat(600));
        fs.writeFileSync(path.join(ws.inbox, 'c.pdf'), 'c'.repeat(600));

        const first = await buzon.runBatch(options(ws, { maxBatchBytes: 1000 }));
        assert.equal(first.total, 1);
        assert.equal(first.restantes, 2);
        const second = await buzon.runBatch(options(ws, { maxBatchBytes: 1000 }));
        assert.equal(second.total, 1);
        assert.equal(second.yaProcesados, 1);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('a damaged metadata file aborts the purge before deleting anything and is never overwritten', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'demanda.pdf'), 'contenido de la demanda');
        const result = await buzon.runBatch(options(ws));
        fs.writeFileSync(ws.metadataFile, '{ metadatos rotos');
        const archived = path.join(ws.destDir, 'Caso Prueba - 2026-01-01', 'Autos 1-2026', 'Demandas y Sentencias', 'demanda.pdf');

        assert.throws(() => buzon.purgeBatch({
            buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile, metadataFile: ws.metadataFile, batchId: result.loteId
        }), /metadatos de LexVault .* dañados/);
        assert.equal(fs.readFileSync(ws.metadataFile, 'utf8'), '{ metadatos rotos');
        assert.equal(fs.existsSync(archived), true, 'no se borró nada');
        assert.equal(fs.existsSync(path.join(ws.outbox, result.loteId)), true);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('the index also neutralises a leading carriage return', () => {
    assert.equal(buzon.csvCell('\r=1+1'), "'\r=1+1");
});

test('purge rejects an invalid batch id', () => {
    const ws = makeWorkspace();
    try {
        for (const batchId of ['../../etc', 'lote-1', '', undefined, 'lote-20260101-000000/..']) {
            assert.throws(() => buzon.purgeBatch({
                buzonDir: ws.buzonDir, destDir: ws.destDir, registryFile: ws.registryFile, metadataFile: ws.metadataFile, batchId
            }), /no válido/);
        }
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});

test('status reports pending files and the batches created', async () => {
    const ws = makeWorkspace();
    try {
        fs.writeFileSync(path.join(ws.inbox, 'a.pdf'), 'uno');
        fs.writeFileSync(path.join(ws.inbox, 'b.pdf'), 'dos');
        const before = await buzon.getBuzonStatus({ buzonDir: ws.buzonDir, registryFile: ws.registryFile, allowedExtensions: ALLOWED });
        assert.equal(before.totalEnEntregar, 2);
        assert.equal(before.nuevos, 2);
        assert.deepEqual(before.lotes, []);

        const batch = await buzon.runBatch(options(ws));
        const after = await buzon.getBuzonStatus({ buzonDir: ws.buzonDir, registryFile: ws.registryFile, allowedExtensions: ALLOWED });
        assert.equal(after.nuevos, 0);
        assert.equal(after.lotes.length, 1);
        assert.equal(after.lotes[0].id, batch.loteId);
        assert.equal(after.lotes[0].existe, true);
    } finally {
        fs.rmSync(ws.base, { recursive: true, force: true });
    }
});
