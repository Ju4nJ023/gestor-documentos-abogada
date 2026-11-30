const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toSafeStorageKey } = require('../cloudSync.cjs');

test('names that differ only by accents share the same storage key', () => {
    // Por eso, al renombrar solo tildes, no se debe borrar el objeto de Storage recién subido.
    assert.equal(
        toSafeStorageKey('Pérez - 2026', 'Pruebas', 'Informe.pdf'),
        toSafeStorageKey('Perez - 2026', 'Pruebas', 'Informe.pdf')
    );
});

test('different file names produce different storage keys', () => {
    assert.notEqual(
        toSafeStorageKey('Caso', 'Pruebas', 'Informe.pdf'),
        toSafeStorageKey('Caso', 'Pruebas', 'Informe-final.pdf')
    );
});
