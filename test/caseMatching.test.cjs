const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveCaseFolderWithDate } = require('../agents/contextMemory.cjs');
const { analyzeWithMultiAgentLocal } = require('../agents/orchestrator.cjs');

function makeCasesDirectory(...folders) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-cases-test-'));
    folders.forEach(folder => fs.mkdirSync(path.join(directory, folder)));
    return directory;
}

test('does not merge a case with another whose name merely contains it', () => {
    const directory = makeCasesDirectory('Caso García - 2026-01-10');
    try {
        const folder = resolveCaseFolderWithDate('García López', '2026-02-01', directory);
        assert.equal(folder, 'Caso García López - 2026-02-01');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('reuses the existing folder only when the client name matches exactly', () => {
    const directory = makeCasesDirectory('Caso García - 2026-01-10');
    try {
        assert.equal(resolveCaseFolderWithDate('Caso García', '2026-02-01', directory), 'Caso García - 2026-01-10');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('does not rename an existing folder on disk while analysing', () => {
    const directory = makeCasesDirectory('Caso Pérez');
    try {
        const folder = resolveCaseFolderWithDate('Pérez', '2026-03-05', directory);
        assert.equal(folder, 'Caso Pérez');
        assert.equal(fs.existsSync(path.join(directory, 'Caso Pérez')), true);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('leaves a photo in place instead of failing when there is no case to attach it to', async () => {
    const directory = makeCasesDirectory();
    const photo = path.join(directory, 'foto.jpg');
    fs.writeFileSync(photo, 'not really an image');
    try {
        const analysis = await analyzeWithMultiAgentLocal(photo, 'foto.jpg', directory);
        assert.equal(analysis.isLegalDocument, false);
        assert.match(analysis.reviewReason, /ubicación original/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
