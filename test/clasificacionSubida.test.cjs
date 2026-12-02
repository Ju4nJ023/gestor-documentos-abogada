const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

async function getFreePort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
}

test('a manual upload that cannot be read is kept in "Por Revisar" and the response explains the decision', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-clasificacion-test-'));
    const documentDirectory = path.join(temporaryDirectory, 'documents');
    const port = await getFreePort();
    const server = spawn(process.execPath, ['robot.cjs'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            DEST_DIR: documentDirectory,
            LEXVAULT_SKIP_AUTOMATION: 'true',
            LEXVAULT_METADATA_FILE: path.join(temporaryDirectory, 'metadata.json'),
            LEXVAULT_CLASSIFICATION_LOG: path.join(temporaryDirectory, 'clasificacion.jsonl'),
            PORT: String(port)
        },
        stdio: 'ignore'
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

    try {
        let ready = false;
        for (let attempt = 0; attempt < 80 && !ready; attempt += 1) {
            try {
                ready = (await fetch(`${baseUrl}/api/health`)).ok;
            } catch {
                await wait(150);
            }
        }
        assert.equal(ready, true, 'El servidor de prueba no arrancó');

        const sessionResponse = await fetch(`${baseUrl}/api/auth/session`);
        const cookie = sessionResponse.headers.getSetCookie()[0].split(';')[0];
        const { csrfToken } = await sessionResponse.json();
        const headers = { Cookie: cookie, 'X-CSRF-Token': csrfToken };

        // Un texto demasiado corto para leerlo: sin texto legible no se decide, se manda a revisión (la IA no interviene).
        const form = new FormData();
        form.append('files', new Blob(['hola']), 'nota suelta.txt');
        const uploadResponse = await fetch(`${baseUrl}/api/upload`, { method: 'POST', headers, body: form });
        const body = await uploadResponse.json();

        assert.equal(uploadResponse.status, 200);
        assert.equal(body.processed.length, 1);
        assert.equal(body.skipped.length, 0);
        assert.equal(body.decisions.length, 1);
        assert.equal(body.decisions[0].outcome, 'revision');
        assert.equal(body.decisions[0].verdict, 'dudoso');
        assert.equal(body.decisions[0].decidedBy, 'Sin texto legible');
        assert.deepEqual(body.decisions[0].destination, { caseName: 'Por Revisar', asunto: 'General', subfolder: 'Otros' });

        // El documento aparece en el listado, pendiente de revisión, con la explicación guardada.
        const files = await (await fetch(`${baseUrl}/api/files`, { headers: { Cookie: cookie } })).json();
        assert.equal(files.length, 1);
        assert.equal(files[0].caseName, 'Por Revisar');
        assert.equal(files[0].status, 'needs_review');
        assert.equal(files[0].decision.decidedBy, 'Sin texto legible');
        assert.equal(fs.existsSync(path.join(documentDirectory, 'Por Revisar', 'General', 'Otros', 'nota suelta.txt')), true);

        // Y queda anotado en el registro de clasificación (solo el resultado, sin citas del documento).
        const log = fs.readFileSync(path.join(temporaryDirectory, 'clasificacion.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.equal(log[0].outcome, 'revision');
        assert.equal(log[0].originalName, 'nota suelta.txt');
        assert.equal(Object.hasOwn(log[0], 'evidence'), false);
    } finally {
        server.kill();
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
