const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMediaEvidenceAgent } = require('../agents/mediaEvidenceAgent.cjs');

test('leaves media untouched when no case folders exist', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-media-test-'));

    try {
        const result = await runMediaEvidenceAgent(
            path.join(temporaryDirectory, 'photo.jpg'),
            'photo.jpg',
            temporaryDirectory
        );

        assert.equal(result.isLegalDocument, false);
        assert.equal(result.caseFolder, null);
        assert.match(result.reviewReason, /se deja en su ubicación original/);
        assert.equal(fs.existsSync(path.join(temporaryDirectory, 'photo.jpg')), false);
    } finally {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test('associates media by an existing case name and keeps it marked for review', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-media-test-'));
    const caseFolder = 'Caso García - 2026-01-15';
    fs.mkdirSync(path.join(temporaryDirectory, caseFolder));

    try {
        const result = await runMediaEvidenceAgent(
            path.join(temporaryDirectory, 'prueba-caso-garcia.jpg'),
            'prueba-caso-garcia.jpg',
            temporaryDirectory
        );

        assert.equal(result.isLegalDocument, true);
        assert.equal(result.caseFolder, caseFolder);
        assert.equal(result.subfolder, 'Pruebas');
        assert.equal(result.needsReview, false);
    } finally {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
