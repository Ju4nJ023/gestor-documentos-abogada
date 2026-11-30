const test = require('node:test');
const assert = require('node:assert/strict');
const { checkMiNubeConnection } = require('../minubeClient.cjs');

test('reports missing configuration without making a network request', async () => {
    let called = false;
    const result = await checkMiNubeConnection('', '', async () => {
        called = true;
    });

    assert.equal(result.configured, false);
    assert.equal(result.connected, false);
    assert.equal(called, false);
});

test('checks the MiNube manifest using the backend sync token', async () => {
    let request;
    const result = await checkMiNubeConnection(
        'http://127.0.0.1:8000/',
        'mnsync_test-token',
        async (url, options) => {
            request = { url, options };
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    files: { 'caso/documento.pdf': { id: 12 } },
                    folders: ['caso']
                })
            };
        }
    );

    assert.equal(request.url, 'http://127.0.0.1:8000/api/sync/manifest');
    assert.equal(request.options.headers.Authorization, 'Bearer mnsync_test-token');
    assert.deepEqual(result, {
        configured: true,
        connected: true,
        fileCount: 1,
        folderCount: 1
    });
});

test('explains when MiNube rejects the sync token', async () => {
    await assert.rejects(
        checkMiNubeConnection('http://127.0.0.1:8000', 'mnsync_test-token', async () => ({
            ok: false,
            status: 401
        })),
        /rechazó el token/
    );
});

test('accepts MiNube empty lists encoded as JSON arrays', async () => {
    const result = await checkMiNubeConnection(
        'http://127.0.0.1:8000',
        'mnsync_test-token',
        async () => ({
            ok: true,
            status: 200,
            json: async () => ({ files: [], folders: [] })
        })
    );

    assert.deepEqual(result, {
        configured: true,
        connected: true,
        fileCount: 0,
        folderCount: 0
    });
});

test('rejects a response without a files manifest', async () => {
    await assert.rejects(
        checkMiNubeConnection('http://127.0.0.1:8000', 'mnsync_test-token', async () => ({
            ok: true,
            status: 200,
            json: async () => ({})
        })),
        /manifiesto de archivos válido/
    );
});
