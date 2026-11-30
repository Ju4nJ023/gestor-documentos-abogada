const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');

function getStatus(port, headers, requestPath) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: requestPath, method: 'GET', headers }, res => {
            res.resume();
            resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
    });
}

async function waitForServer(port, timeoutMs = 20000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        try {
            await getStatus(port, {}, '/api/health');
            return;
        } catch {
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    }
    throw new Error('El backend no arrancó a tiempo');
}

test('the backend only answers requests addressed to loopback hosts', async () => {
    const port = 3200 + Math.floor(Math.random() * 500);
    const child = spawn(process.execPath, ['robot.cjs'], {
        cwd: ROOT,
        env: { ...process.env, PORT: String(port), LEXVAULT_SKIP_AUTOMATION: 'true' },
        stdio: 'ignore',
        windowsHide: true
    });
    try {
        await waitForServer(port);

        assert.equal(await getStatus(port, { Host: `127.0.0.1:${port}` }, '/api/health'), 200);
        assert.equal(await getStatus(port, { Host: `localhost:${port}` }, '/api/health'), 200);
        assert.equal(await getStatus(port, { Host: 'attacker.example.com' }, '/api/health'), 403);
        assert.equal(await getStatus(port, {
            Host: `127.0.0.1:${port}`,
            Origin: 'https://evil.example.com'
        }, '/api/auth/session'), 403);
    } finally {
        child.kill();
    }
});
