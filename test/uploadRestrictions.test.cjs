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

test('rejects uploads and opens of executable file types, using a temporary document folder', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-upload-test-'));
    const documentDirectory = path.join(temporaryDirectory, 'documents');
    const executable = path.join(documentDirectory, 'case-test', 'virus.exe');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, 'not a real program');

    const port = await getFreePort();
    const server = spawn(process.execPath, ['robot.cjs'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            DEST_DIR: documentDirectory,
            LEXVAULT_SKIP_AUTOMATION: 'true',
            LEXVAULT_METADATA_FILE: path.join(temporaryDirectory, 'metadata.json'),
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

        // Subir un .exe: se rechaza y se informa, sin guardarlo.
        const form = new FormData();
        form.append('files', new Blob(['MZ fake'], { type: 'application/octet-stream' }), 'instalador.exe');
        const uploadResponse = await fetch(`${baseUrl}/api/upload`, { method: 'POST', headers, body: form });
        const uploadBody = await uploadResponse.json();
        assert.equal(uploadResponse.status, 207);
        assert.equal(uploadBody.failures[0].originalName, 'instalador.exe');
        assert.deepEqual(uploadBody.processed, []);

        // Abrir un .exe que ya esté en la carpeta de casos: se prohíbe.
        const fileId = Buffer.from(executable).toString('base64url');
        const openResponse = await fetch(`${baseUrl}/api/files/${fileId}/open`, { method: 'POST', headers });
        assert.equal(openResponse.status, 403);
    } finally {
        server.kill();
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
