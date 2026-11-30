const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { executeMoveToCaseFolder } = require('../agents/folderExecutorAgent.cjs');

test('rejects path traversal in AI-generated case names', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-folders-test-'));
    const sourcePath = path.join(temporaryDirectory, 'source.pdf');
    fs.writeFileSync(sourcePath, 'legal document fixture');

    try {
        await assert.rejects(
            executeMoveToCaseFolder(sourcePath, temporaryDirectory, '..', 'Pruebas', 'document.pdf'),
            /nombre no permitido/
        );
        assert.equal(fs.existsSync(sourcePath), true);
        assert.deepEqual(fs.readdirSync(temporaryDirectory), ['source.pdf']);
    } finally {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test('copies files across volumes when rename reports EXDEV', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-cross-volume-test-'));
    const sourcePath = path.join(temporaryDirectory, 'source.pdf');
    fs.writeFileSync(sourcePath, 'legal document fixture');
    const originalRename = fs.renameSync;
    let injectedCrossDeviceError = false;

    fs.renameSync = (source, destination) => {
        if (!injectedCrossDeviceError) {
            injectedCrossDeviceError = true;
            const error = new Error('Cross-device link');
            error.code = 'EXDEV';
            throw error;
        }
        return originalRename(source, destination);
    };

    try {
        const result = await executeMoveToCaseFolder(
            sourcePath,
            temporaryDirectory,
            'Caso de prueba - 2026-01-15',
            'Pruebas',
            'documento.pdf'
        );

        assert.equal(result.moved, true);
        assert.equal(fs.readFileSync(result.destPath, 'utf8'), 'legal document fixture');
        assert.equal(fs.existsSync(sourcePath), false);
    } finally {
        fs.renameSync = originalRename;
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
