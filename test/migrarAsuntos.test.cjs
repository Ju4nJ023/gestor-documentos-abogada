const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planMigration, applyMigration, cleanEmptyLegacyCategories } = require('../scripts/migrarAsuntos.cjs');
const {
    parseCaseRelativePath,
    asuntoFromProcedureNumber,
    inferAsuntoFromText,
    isReservedCategoryName
} = require('../agents/caseLayout.cjs');

test('category names are recognised without distinguishing upper and lower case', () => {
    assert.equal(isReservedCategoryName('Pruebas'), true);
    assert.equal(isReservedCategoryName('pruebas'), true);
    assert.equal(isReservedCategoryName('Autos 123-2026'), false);
    assert.equal(parseCaseRelativePath(path.join('Caso A', 'pruebas', 'f.jpg')).legacy, true);
});

function makeLegacyLibrary() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-migracion-'));
    const destDir = path.join(base, 'Gestor_Casos');
    const client = 'Caso García - 2026-01-10';
    const write = (relative, content) => {
        const full = path.join(destDir, client, relative);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
        return full;
    };
    write(path.join('Demandas y Sentencias', 'Demanda_Autos_123-2026_Caso_Garcia.pdf'), 'demanda');
    write(path.join('Demandas y Sentencias', 'Sentencia_Principal.pdf'), 'sentencia sin autos en el nombre');
    write(path.join('Pruebas', 'foto.jpg'), 'foto');
    write('nota.txt', 'nota suelta');
    write('Desktop.ini', 'no es un documento');
    // Categoría antigua vacía: no hay nada que mover, pero tampoco debe quedar suelta junto a los asuntos
    fs.mkdirSync(path.join(destDir, client, 'Contratos'), { recursive: true });
    return { base, destDir, client };
}

test('cleaning removes only empty legacy category folders and keeps anything with content', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-limpieza-'));
    const destDir = path.join(base, 'Gestor_Casos');
    const client = path.join(destDir, 'Caso A - 2026-01-01');
    const make = relative => fs.mkdirSync(path.join(client, relative), { recursive: true });
    try {
        make('contratos');                                   // vacía, en minúsculas: se borra
        make(path.join('Facturas y Costas', 'vacia'));       // solo subcarpetas vacías: se borra
        make('Pruebas');                                     // con un archivo oculto: se conserva
        fs.writeFileSync(path.join(client, 'Pruebas', '.oculto'), 'x');
        make(path.join('Notificaciones y Escritos', 'sub')); // subcarpeta con contenido: se conserva
        fs.writeFileSync(path.join(client, 'Notificaciones y Escritos', 'sub', 'doc.pdf'), 'x');
        make(path.join('Autos 1-2026', 'Pruebas'));          // asunto real: nunca se toca

        const removed = cleanEmptyLegacyCategories(destDir).map(item => path.basename(item)).sort();

        assert.deepEqual(removed, ['Facturas y Costas', 'contratos']);
        assert.equal(fs.existsSync(path.join(client, 'Pruebas', '.oculto')), true);
        assert.equal(fs.existsSync(path.join(client, 'Notificaciones y Escritos', 'sub', 'doc.pdf')), true);
        assert.equal(fs.existsSync(path.join(client, 'Autos 1-2026', 'Pruebas')), true);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('derives the asunto from a procedure number or from text', () => {
    assert.equal(asuntoFromProcedureNumber('123/2026'), 'Autos 123-2026');
    assert.equal(asuntoFromProcedureNumber(null), 'General');
    assert.equal(inferAsuntoFromText('Demanda_Autos_45-2025_x.pdf'), 'Autos 45-2025');
    assert.equal(inferAsuntoFromText('sin numero.pdf', 'Resumen: autos 77/2024 del juzgado'), 'Autos 77-2024');
    assert.equal(inferAsuntoFromText('nada.pdf'), 'General');
});

test('understands both the old and the new folder structure', () => {
    assert.deepEqual(parseCaseRelativePath(path.join('Caso A', 'Pruebas', 'f.jpg')),
        { caseName: 'Caso A', asunto: 'General', subfolder: 'Pruebas', legacy: true });
    assert.deepEqual(parseCaseRelativePath(path.join('Caso A', 'Autos 1-2026', 'Contratos', 'f.pdf')),
        { caseName: 'Caso A', asunto: 'Autos 1-2026', subfolder: 'Contratos', legacy: false });
});

test('dry run lists the moves and changes nothing', () => {
    const { base, destDir } = makeLegacyLibrary();
    try {
        const before = fs.readdirSync(destDir, { recursive: true }).sort();
        const moves = planMigration(destDir, {});
        const targets = moves.map(move => move.relTo.split(path.sep).slice(1).join('/'));

        assert.equal(moves.length, 4, 'Desktop.ini no debe contarse como documento');
        assert.ok(targets.includes('Autos 123-2026/Demandas y Sentencias/Demanda_Autos_123-2026_Caso_Garcia.pdf'));
        assert.ok(targets.includes('General/Demandas y Sentencias/Sentencia_Principal.pdf'));
        assert.ok(targets.includes('General/Pruebas/foto.jpg'));
        assert.ok(targets.includes('General/Otros/nota.txt'));
        assert.deepEqual(fs.readdirSync(destDir, { recursive: true }).sort(), before);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('applies the migration with backup, new metadata ids, log and no overwrites', () => {
    const { base, destDir, client } = makeLegacyLibrary();
    const metadataFile = path.join(destDir, '.lexvault_metadata.json');
    const oldRel = path.join(client, 'Demandas y Sentencias', 'Demanda_Autos_123-2026_Caso_Garcia.pdf');
    const oldFull = path.join(destDir, oldRel);
    const photoRel = path.join(client, 'Pruebas', 'foto.jpg');
    fs.writeFileSync(metadataFile, JSON.stringify({
        [oldRel]: {
            id: Buffer.from(oldFull).toString('base64url'),
            caseName: client,
            subfolder: 'Demandas y Sentencias',
            summary: 'Demanda del procedimiento'
        },
        [photoRel]: {
            id: Buffer.from(path.join(destDir, photoRel)).toString('base64url'),
            caseName: client,
            newName: 'foto.jpg',
            subfolder: 'Pruebas'
        }
    }));
    // Ya existe un archivo en el destino: no se debe sobrescribir.
    const occupied = path.join(destDir, client, 'General', 'Pruebas', 'foto.jpg');
    fs.mkdirSync(path.dirname(occupied), { recursive: true });
    fs.writeFileSync(occupied, 'ya estaba aquí');

    let backupDir;
    try {
        const moves = planMigration(destDir, JSON.parse(fs.readFileSync(metadataFile, 'utf-8')));
        const result = applyMigration({ destDir, metadataFile, moves });
        backupDir = result.backupDir;

        // Archivos en su nuevo sitio y carpetas antiguas vacías eliminadas
        const newPath = path.join(destDir, client, 'Autos 123-2026', 'Demandas y Sentencias', 'Demanda_Autos_123-2026_Caso_Garcia.pdf');
        assert.equal(fs.readFileSync(newPath, 'utf8'), 'demanda');
        assert.equal(fs.existsSync(oldFull), false);
        assert.equal(fs.existsSync(path.join(destDir, client, 'Demandas y Sentencias')), false);
        assert.equal(fs.existsSync(path.join(destDir, client, 'Contratos')), false, 'la categoría antigua vacía debe desaparecer del nivel de cliente');

        // Nada se sobrescribe
        assert.equal(fs.readFileSync(occupied, 'utf8'), 'ya estaba aquí');
        assert.equal(fs.readFileSync(path.join(path.dirname(occupied), 'foto_(1).jpg'), 'utf8'), 'foto');

        // Todas las categorías estándar existen en el asunto
        assert.equal(fs.existsSync(path.join(destDir, client, 'Autos 123-2026', 'Contratos')), true);

        // Metadatos con la ruta, el id y el asunto nuevos
        const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf-8'));
        const newRel = path.relative(destDir, newPath);
        assert.equal(metadata[oldRel], undefined);
        assert.equal(metadata[newRel].id, Buffer.from(newPath).toString('base64url'));
        assert.equal(metadata[newRel].asunto, 'Autos 123-2026');
        assert.equal(metadata[newRel].summary, 'Demanda del procedimiento');

        // Si el destino estaba ocupado y el archivo recibió _(1), los metadatos reflejan el nombre real
        const renamedPhotoRel = path.join(client, 'General', 'Pruebas', 'foto_(1).jpg');
        assert.equal(metadata[renamedPhotoRel].newName, 'foto_(1).jpg');
        assert.equal(metadata[renamedPhotoRel].id, Buffer.from(path.join(destDir, renamedPhotoRel)).toString('base64url'));

        // Copia de seguridad con la estructura original y registro de movimientos
        assert.equal(fs.readFileSync(path.join(backupDir, client, 'Demandas y Sentencias', 'Demanda_Autos_123-2026_Caso_Garcia.pdf'), 'utf8'), 'demanda');
        const log = JSON.parse(fs.readFileSync(result.logFile, 'utf-8'));
        assert.equal(log.movimientos.length, 4);

        // Repetir la migración no mueve nada más
        assert.equal(planMigration(destDir, metadata).length, 0);
    } finally {
        if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true });
        fs.rmSync(base, { recursive: true, force: true });
    }
});
