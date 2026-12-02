const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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

test('rejects a whole upload that exceeds the total batch limit', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-batch-test-'));
    const port = await getFreePort();
    const server = spawn(process.execPath, ['robot.cjs'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            DEST_DIR: path.join(temporaryDirectory, 'documents'),
            LEXVAULT_SKIP_AUTOMATION: 'true',
            LEXVAULT_METADATA_FILE: path.join(temporaryDirectory, 'metadata.json'),
            MAX_UPLOAD_BATCH_MB: '1', // tope total de 1 MB solo para esta prueba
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

        const form = new FormData();
        form.append('files', new Blob([new Uint8Array(2 * 1024 * 1024)]), 'grande.pdf');
        const response = await fetch(`${baseUrl}/api/upload`, {
            method: 'POST',
            headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken },
            body: form
        });
        const body = await response.json();

        assert.equal(response.status, 413);
        assert.match(body.error, /supera el límite/);

        // Una subida "por partes" (sin Content-Length) no puede saltarse el tope: se rechaza con 411.
        const chunkedStatus = await new Promise((resolve, reject) => {
            const request = http.request({
                host: '127.0.0.1',
                port,
                path: '/api/upload',
                method: 'POST',
                headers: {
                    Cookie: cookie,
                    'X-CSRF-Token': csrfToken,
                    'Transfer-Encoding': 'chunked',
                    'Content-Type': 'multipart/form-data; boundary=x'
                }
            }, res => {
                res.resume();
                resolve(res.statusCode);
            });
            request.on('error', reject);
            request.write('--x--\r\n');
            request.end();
        });
        assert.equal(chunkedStatus, 411);
    } finally {
        server.kill();
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
