const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractDocumentData } = require('../extractor.cjs');
const { getDocumentType } = require('../agents/orchestrator.cjs');

test('extracts an uploaded text file using its original filename when the temp path has no extension', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-extractor-test-'));
    const temporaryUpload = path.join(temporaryDirectory, 'random-upload-id');
    const originalFilename = 'Demanda-Caso-Prueba-Martinez.txt';
    const fixtureText = 'DOCUMENTO DE PRUEBA FICTICIO\nDemanda para Caso Prueba Martinez.';
    fs.writeFileSync(temporaryUpload, fixtureText);

    try {
        const result = await extractDocumentData(temporaryUpload, { fileName: originalFilename });

        assert.equal(result.fileName, originalFilename);
        assert.equal(result.extension, '.txt');
        assert.equal(result.hasReadableText, true);
        assert.equal(result.textSample, fixtureText);
        assert.equal(result.hints.looksLegalByScript, true);
    } finally {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});

test('classifies text extensions separately from Word documents', () => {
    assert.equal(getDocumentType('.txt'), 'text');
    assert.equal(getDocumentType('.md'), 'text');
    assert.equal(getDocumentType('.docx'), 'word');
    assert.equal(getDocumentType('.doc'), 'word');
    assert.equal(getDocumentType('.pdf'), 'pdf');
});
