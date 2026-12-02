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

test('protects document routes and restricts file IDs to the document directory', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-api-test-'));
    const documentDirectory = path.join(temporaryDirectory, 'documents');
    const testDocument = path.join(documentDirectory, 'case-test', 'test.pdf');
    const outsideDocument = path.join(temporaryDirectory, 'outside.txt');
    const metadataFile = path.join(temporaryDirectory, 'metadata.json');
    fs.mkdirSync(path.dirname(testDocument), { recursive: true });
    fs.writeFileSync(testDocument, 'temporary document fixture');
    fs.writeFileSync(outsideDocument, 'must not be accessible');

    const port = await getFreePort();
    const server = spawn(process.execPath, ['robot.cjs'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            DEST_DIR: documentDirectory,
            LEXVAULT_SKIP_AUTOMATION: 'true',
            LEXVAULT_METADATA_FILE: metadataFile,
            PORT: String(port)
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let serverOutput = '';
    server.stdout.setEncoding('utf8').on('data', chunk => { serverOutput += chunk; });
    server.stderr.setEncoding('utf8').on('data', chunk => { serverOutput += chunk; });

    const baseUrl = `http://127.0.0.1:${port}`;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const request = (route, options = {}) => fetch(`${baseUrl}${route}`, options);
    let sessionCookie = '';
    let csrfToken = '';

    try {
        let ready = false;
        for (let attempt = 0; attempt < 50; attempt += 1) {
            if (server.exitCode !== null) {
                throw new Error(`Test server exited early:\n${serverOutput}`);
            }
            try {
                const response = await request('/api/health');
                if (response.ok) {
                    ready = true;
                    break;
                }
            } catch {
                await wait(100);
            }
        }
        assert.equal(ready, true, `Test server did not start:\n${serverOutput}`);

        const unauthenticated = await request('/api/files');
        assert.equal(unauthenticated.status, 401);

        const sessionResponse = await request('/api/auth/session');
        assert.equal(sessionResponse.status, 200);
        sessionCookie = sessionResponse.headers.getSetCookie()[0].split(';')[0];
        const session = await sessionResponse.json();
        csrfToken = session.csrfToken;
        assert.equal(session.authenticated, true);
        assert.equal(session.user.username, 'local');
        assert.equal(session.user.role, 'admin');

        const filesResponse = await request('/api/files', {
            headers: { Cookie: sessionCookie }
        });
        assert.equal(filesResponse.status, 200);
        const files = await filesResponse.json();
        assert.equal(files.length, 1);
        assert.equal(files[0].name, 'test.pdf');
        assert.equal(Object.hasOwn(files[0], 'fullPath'), false);
        assert.match(files[0].id, /^[A-Za-z0-9_-]+$/);

        const viewResponse = await request(`/api/files/${files[0].id}/view`, {
            headers: { Cookie: sessionCookie }
        });
        assert.equal(viewResponse.status, 200);
        assert.equal(await viewResponse.text(), 'temporary document fixture');

        const outsideId = Buffer.from(outsideDocument).toString('base64url');
        const outsideResponse = await request(`/api/files/${outsideId}/view`, {
            headers: { Cookie: sessionCookie }
        });
        assert.equal(outsideResponse.status, 404);

        const editHeaders = {
            Cookie: sessionCookie,
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken
        };
        const traversalResponse = await request(`/api/files/${files[0].id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                newName: 'fuera',
                caseName: '..',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(traversalResponse.status, 400);
        assert.equal(fs.existsSync(testDocument), true);
        assert.equal(fs.existsSync(outsideDocument), true);

        const validEditResponse = await request(`/api/files/${files[0].id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                newName: 'documento revisado',
                caseName: 'Caso de prueba',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(validEditResponse.status, 200);
        const editedFile = (await validEditResponse.json()).file;
        // Estructura actual: Cliente / Asunto / Categoría. Sin indicar asunto, un archivo antiguo pasa a "General".
        const editedPath = path.join(documentDirectory, 'Caso de prueba', 'General', 'Pruebas', 'documento_revisado.pdf');
        assert.equal(fs.existsSync(editedPath), true);
        assert.equal(editedFile.asunto, 'General');

        fs.writeFileSync(path.join(path.dirname(editedPath), 'ya_existe.pdf'), 'keep this file');
        const collisionResponse = await request(`/api/files/${editedFile.id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                newName: 'ya existe',
                caseName: 'Caso de prueba',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(collisionResponse.status, 409);
        assert.equal(fs.readFileSync(path.join(path.dirname(editedPath), 'ya_existe.pdf'), 'utf8'), 'keep this file');

        // Un asunto no puede llamarse como una categoría (se confundiría con la estructura de carpetas).
        const reservedAsuntoResponse = await request(`/api/files/${editedFile.id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                caseName: 'Caso de prueba',
                asunto: 'Pruebas',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(reservedAsuntoResponse.status, 400);

        // En Windows "pruebas" y "Pruebas" son la misma carpeta: también se rechaza en minúsculas.
        const lowerReservedResponse = await request(`/api/files/${editedFile.id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                caseName: 'Caso de prueba',
                asunto: 'pruebas',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(lowerReservedResponse.status, 400);

        const secondEditResponse = await request(`/api/files/${editedFile.id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                newName: 'documento actualizado',
                caseName: 'Caso de prueba',
                asunto: 'Autos 123-2026',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(secondEditResponse.status, 200);
        const updatedPath = path.join(documentDirectory, 'Caso de prueba', 'Autos 123-2026', 'Pruebas', 'documento_actualizado.pdf');
        assert.equal(fs.existsSync(updatedPath), true);
        const updatedFile = (await secondEditResponse.json()).file;
        assert.equal(updatedFile.asunto, 'Autos 123-2026');

        // El listado informa del asunto de cada documento.
        const relistedResponse = await request('/api/files', { headers: { Cookie: sessionCookie } });
        const relisted = await relistedResponse.json();
        const relistedFile = relisted.find(file => file.name === 'documento_actualizado.pdf');
        assert.equal(relistedFile.asunto, 'Autos 123-2026');
        assert.equal(relistedFile.subfolder, 'Pruebas');

        fs.writeFileSync(metadataFile, '{ invalid json');
        const failedMetadataEdit = await request(`/api/files/${updatedFile.id}/review`, {
            method: 'PUT',
            headers: editHeaders,
            body: JSON.stringify({
                newName: 'no mover',
                caseName: 'Caso diferente',
                subfolder: 'Pruebas',
                status: 'reviewed'
            })
        });
        assert.equal(failedMetadataEdit.status, 500);
        assert.equal(fs.existsSync(updatedPath), true);
        assert.equal(fs.existsSync(path.join(documentDirectory, 'Caso diferente', 'Autos 123-2026', 'Pruebas', 'no_mover.pdf')), false);
        fs.unlinkSync(metadataFile);

        const missingCsrfResponse = await request('/api/cloud/sync', {
            method: 'POST',
            headers: { Cookie: sessionCookie }
        });
        assert.equal(missingCsrfResponse.status, 403);
    } finally {
        server.kill();
        await new Promise(resolve => {
            if (server.exitCode !== null) return resolve();
            server.once('exit', resolve);
            setTimeout(resolve, 3000);
        });
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
});
