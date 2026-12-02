const test = require('node:test');
const assert = require('node:assert/strict');
const {
    parseSizeToBytes,
    assertCloudHasRoom,
    resetCloudUsageCache,
    CLOUD_LIMIT_BYTES
} = require('../cloudSync.cjs');

const MB = 1024 * 1024;

// Cliente de Supabase falso: devuelve los tamaños que se le indiquen en la tabla `documents`.
function fakeSupabase(sizes) {
    return {
        from: () => ({
            select: () => ({
                range: async () => ({ data: sizes.map(size => ({ size })), error: null })
            })
        })
    };
}

test('converts the stored size text into bytes', () => {
    assert.equal(parseSizeToBytes('2.50 MB'), Math.round(2.5 * MB));
    assert.equal(parseSizeToBytes('1 GB'), 1024 * MB);
    assert.equal(parseSizeToBytes('512 KB'), 512 * 1024);
    assert.equal(parseSizeToBytes('texto raro'), 0);
    assert.equal(parseSizeToBytes(undefined), 0);
});

test('the cloud limit defaults to 5 GB', () => {
    assert.equal(CLOUD_LIMIT_BYTES, 5 * 1024 * MB);
});

test('allows an upload while there is room in the cloud', async () => {
    resetCloudUsageCache();
    await assert.doesNotReject(assertCloudHasRoom(fakeSupabase(['100.00 MB']), 10 * MB));
});

test('blocks an upload that would exceed the cloud limit', async () => {
    resetCloudUsageCache();
    await assert.rejects(
        assertCloudHasRoom(fakeSupabase(['5100.00 MB']), 30 * MB),
        /Límite de la nube alcanzado/
    );
});

test('does not count twice a document that is being synced again', async () => {
    resetCloudUsageCache();
    // La nube está casi llena, pero el documento que se resube ya ocupaba ese espacio.
    await assert.doesNotReject(
        assertCloudHasRoom(fakeSupabase(['5110.00 MB']), 20 * MB, 20 * MB)
    );
});
