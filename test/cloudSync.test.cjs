const test = require('node:test');
const assert = require('node:assert/strict');

process.env.PRIVACY_LOCAL_ONLY = 'false';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_KEY = 'test-supabase-key-long-enough';

const { syncAllLocalToCloud } = require('../cloudSync.cjs');

test('reports partial cloud-sync failures instead of returning success', async () => {
    const result = await syncAllLocalToCloud(
        [{ name: 'documento-correcto.pdf' }, { name: 'documento-fallido.pdf' }],
        ['Caso de prueba'],
        {
            syncCase: async () => true,
            syncFile: async file => file.name === 'documento-correcto.pdf'
        }
    );

    assert.equal(result.synced, false);
    assert.equal(result.count, 1);
    assert.equal(result.failedCount, 1);
    assert.deepEqual(result.failures, [
        { type: 'file', name: 'documento-fallido.pdf' }
    ]);
    assert.match(result.error, /Sincronización incompleta/);
});

test('reports case synchronization failures and still attempts document sync', async () => {
    let fileAttempted = false;
    const result = await syncAllLocalToCloud(
        [{ name: 'documento.pdf' }],
        ['Caso fallido'],
        {
            syncCase: async () => false,
            syncFile: async () => {
                fileAttempted = true;
                return true;
            }
        }
    );

    assert.equal(fileAttempted, true);
    assert.equal(result.synced, false);
    assert.equal(result.count, 1);
    assert.equal(result.failedCount, 1);
    assert.deepEqual(result.failures, [
        { type: 'case', name: 'Caso fallido' }
    ]);
});
