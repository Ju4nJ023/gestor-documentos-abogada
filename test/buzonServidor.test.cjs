const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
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

function snapshot(directory) {
    const result = {};
    const walk = current => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else result[path.relative(directory, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        }
    };
    walk(directory);
    return result;
}

test('end to end through the server: ENTREGAR -> RESULTADO, original files untouched, idempotent, purge verified', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-buzon-server-test-'));
    const buzonDir = path.join(base, 'Buzon');
    const destDir = path.join(base, 'Gestor_Casos');
    const inbox = path.join(buzonDir, 'ENTREGAR');
    const outbox = path.join(buzonDir, 'RESULTADO');
    fs.mkdirSync(inbox, { recursive: true });

    // Un texto demasiado corto para leerlo: queda "sin texto legible" -> Por Revisar, sin necesidad de la IA.
    fs.writeFileSync(path.join(inbox, 'nota suelta.txt'), 'hola');
    fs.writeFileSync(path.join(inbox, 'programa.exe'), 'MZ no debe entrar');
    fs.writeFileSync(path.join(inbox, '~$temporal.docx'), 'temporal');
    const inboxBefore = snapshot(inbox);

    const port = await getFreePort();
    const server = spawn(process.execPath, ['robot.cjs'], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            BUZON_DIR: buzonDir,
            DEST_DIR: destDir,
            LEXVAULT_SKIP_AUTOMATION: 'true',
            LEXVAULT_BUZON_SETTLE_MS: '0',
            LEXVAULT_BUZON_MIN_AGE_MS: '0',
            LEXVAULT_METADATA_FILE: path.join(base, 'metadata.json'),
            LEXVAULT_CLASSIFICATION_LOG: path.join(base, 'clasificacion.jsonl'),
            PORT: String(port)
        },
        stdio: 'ignore'
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

    try {
        let ready = false;
        for (let attempt = 0; attempt < 80 && !ready; attempt += 1) {
            try { ready = (await fetch(`${baseUrl}/api/health`)).ok; } catch { await wait(150); }
        }
        assert.equal(ready, true, 'El servidor de prueba no arrancó');

        const sessionResponse = await fetch(`${baseUrl}/api/auth/session`);
        const cookie = sessionResponse.headers.getSetCookie()[0].split(';')[0];
        const { csrfToken } = await sessionResponse.json();
        const json = { Cookie: cookie, 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' };

        // Estado antes de procesar
        const before = await (await fetch(`${baseUrl}/api/buzon/estado`, { headers: { Cookie: cookie } })).json();
        assert.equal(before.totalEnEntregar, 1);
        assert.equal(before.nuevos, 1);

        // Sin sesión CSRF no se puede procesar
        const noCsrf = await fetch(`${baseUrl}/api/buzon/procesar`, { method: 'POST', headers: { Cookie: cookie } });
        assert.equal(noCsrf.status, 403);

        // Procesar el buzón
        const run = await fetch(`${baseUrl}/api/buzon/procesar`, { method: 'POST', headers: json, body: '{}' });
        const summary = await run.json();
        assert.equal(run.status, 200);
        assert.match(summary.loteId, /^lote-\d{8}-\d{6}/);
        assert.equal(summary.total, 1);
        assert.equal(summary.revision, 1);
        assert.equal(summary.ignorados.length, 2, 'el .exe y el temporal no entran');
        assert.deepEqual(snapshot(inbox), inboxBefore, 'ENTREGAR queda exactamente igual');

        // RESULTADO: copia ordenada, índice y LISTO.txt
        assert.equal(fs.readFileSync(path.join(outbox, summary.loteId, 'Por Revisar', 'General', 'Otros', 'nota suelta.txt'), 'utf8'), 'hola');
        assert.match(fs.readFileSync(path.join(outbox, summary.loteId, 'indice.csv'), 'utf8'), /Para revisar;Por Revisar;General;Otros/);
        assert.match(fs.readFileSync(path.join(outbox, 'LISTO.txt'), 'utf8'), new RegExp(summary.loteId));

        // El documento también está en la aplicación, pendiente de revisión
        const files = await (await fetch(`${baseUrl}/api/files`, { headers: { Cookie: cookie } })).json();
        assert.equal(files.length, 1);
        assert.equal(files[0].status, 'needs_review');

        // Procesar otra vez no crea nada nuevo
        const again = await (await fetch(`${baseUrl}/api/buzon/procesar`, { method: 'POST', headers: json, body: '{}' })).json();
        assert.equal(again.loteId, null);
        assert.equal(again.yaProcesados, 1);

        // Purgar exige confirmación explícita y un identificador válido
        const noConfirm = await fetch(`${baseUrl}/api/buzon/purgar`, { method: 'POST', headers: json, body: JSON.stringify({ batchId: summary.loteId }) });
        assert.equal(noConfirm.status, 400);
        const invalid = await fetch(`${baseUrl}/api/buzon/purgar`, { method: 'POST', headers: json, body: JSON.stringify({ batchId: '../..', confirmar: true }) });
        assert.equal(invalid.status, 400);

        const purge = await (await fetch(`${baseUrl}/api/buzon/purgar`, {
            method: 'POST', headers: json, body: JSON.stringify({ batchId: summary.loteId, confirmar: true })
        })).json();
        assert.equal(purge.limpio, true);
        assert.equal(purge.borrados.archivos, 1);
        assert.equal(fs.existsSync(path.join(outbox, summary.loteId)), false);
        assert.equal(fs.existsSync(path.join(outbox, 'LISTO.txt')), false);
        assert.deepEqual(snapshot(inbox), inboxBefore, 'ENTREGAR sigue intacto tras la purga');

        const afterPurge = await (await fetch(`${baseUrl}/api/files`, { headers: { Cookie: cookie } })).json();
        assert.equal(afterPurge.length, 0);
    } finally {
        server.kill();
        fs.rmSync(base, { recursive: true, force: true });
    }
});
