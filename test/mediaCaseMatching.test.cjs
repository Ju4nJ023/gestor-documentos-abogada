const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMediaEvidenceAgent } = require('../agents/mediaEvidenceAgent.cjs');

function makeCasesDirectory(...folders) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-media-match-test-'));
    folders.forEach(folder => fs.mkdirSync(path.join(directory, folder)));
    return directory;
}

test('picks the most specific case when two similar names match the file name', async () => {
    const directory = makeCasesDirectory('Caso García - 2026-01-15', 'Caso García López - 2026-02-01');
    try {
        const result = await runMediaEvidenceAgent(
            path.join(directory, 'foto garcia lopez.jpg'),
            'foto garcia lopez.jpg',
            directory
        );
        assert.equal(result.caseFolder, 'Caso García López - 2026-02-01');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('does not attach media to a case whose name only appears inside another word', async () => {
    const directory = makeCasesDirectory('Caso Ana - 2026-01-15');
    try {
        // Se usa audio para no invocar el modelo de visión local.
        const result = await runMediaEvidenceAgent(
            path.join(directory, 'banana.mp3'),
            'banana.mp3',
            directory
        );
        assert.equal(result.isLegalDocument, false);
        assert.equal(result.caseFolder, null);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('leaves media in place when similar cases exist but none matches', async () => {
    const directory = makeCasesDirectory('Caso García - 2026-01-15', 'Caso García López - 2026-02-01');
    try {
        const result = await runMediaEvidenceAgent(
            path.join(directory, 'recuerdo.mp3'),
            'recuerdo.mp3',
            directory
        );
        assert.equal(result.isLegalDocument, false);
        assert.equal(result.caseFolder, null);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
