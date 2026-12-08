const test = require('node:test');
const assert = require('node:assert/strict');
const { isAutomationEnabled } = require('../automationConfig.cjs');

test('the automatic folder watcher is OFF by default, so it never moves files on its own', () => {
    assert.equal(isAutomationEnabled({}), false);
    assert.equal(isAutomationEnabled({ LEXVAULT_AUTOMATION: 'false' }), false);
    assert.equal(isAutomationEnabled({ LEXVAULT_AUTOMATION: '1' }), false, 'solo "true" la activa');
});

test('the watcher only turns on when explicitly requested, and the test switch always wins', () => {
    assert.equal(isAutomationEnabled({ LEXVAULT_AUTOMATION: 'true' }), true);
    assert.equal(isAutomationEnabled({ LEXVAULT_AUTOMATION: 'true', LEXVAULT_SKIP_AUTOMATION: 'true' }), false);
});
