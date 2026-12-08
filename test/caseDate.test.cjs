const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseCaseDate, extractCaseDateFromText } = require('../agents/caseDateAgent.cjs');

test('a date invented by the AI is ignored: the date from the text, or else the file date, wins', () => {
    const textWithoutDate = 'Demanda sin ninguna fecha escrita en el cuerpo del documento.';
    const fileDate = '2026-12-02';
    assert.equal(chooseCaseDate('2026-10-17', fileDate, textWithoutDate), fileDate);
});

test('the AI date is accepted only when it appears literally in the text or matches the extracted one', () => {
    assert.equal(chooseCaseDate('2026-03-15', '2026-12-02', 'Firmado el 2026-03-15 en Madrid.'), '2026-03-15');
    assert.equal(chooseCaseDate('2026-03-15', '2026-03-15', 'Firmado el 15 de marzo de 2026.'), '2026-03-15');
});

test('malformed AI dates are ignored', () => {
    for (const bad of [undefined, null, '', 'ayer', '15/03/2026', '2026-3-5', 12345]) {
        assert.equal(chooseCaseDate(bad, '2026-12-02', 'texto'), '2026-12-02');
    }
});

test('the date written in the text is extracted by rules, and the file date is only the fallback', () => {
    const fallback = new Date('2026-12-02T10:00:00Z');
    assert.equal(extractCaseDateFromText('Madrid, a 20 de julio de 2026.', fallback), '2026-07-20');
    assert.equal(extractCaseDateFromText('Fecha 05/03/2026', fallback), '2026-03-05');
    assert.equal(extractCaseDateFromText('sin fecha', fallback), '2026-12-02');
});
