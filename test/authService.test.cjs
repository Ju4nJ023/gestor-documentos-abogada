const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../authService.cjs');

test('creates a local session with a valid CSRF token and no account credentials', () => {
    const session = auth.createSession();

    assert.ok(session.sessionId);
    assert.equal(session.user.username, 'local');
    assert.equal(session.user.role, 'admin');
    assert.equal(auth.csrfIsValid(session, session.csrfToken), true);
    assert.equal(auth.csrfIsValid(session, 'wrong-token'), false);
});
