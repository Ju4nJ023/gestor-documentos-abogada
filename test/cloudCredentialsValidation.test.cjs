const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateSupabaseCredentials } = require('../cloudSync.cjs');

test('accepts a Supabase project URL served over https', () => {
    assert.equal(validateSupabaseCredentials({ supabaseUrl: 'https://abcd1234.supabase.co' }), null);
});

test('rejects a URL outside supabase.co so files cannot be sent to another server', () => {
    assert.ok(validateSupabaseCredentials({ supabaseUrl: 'https://attacker.example.com' }));
});

test('rejects a non-https Supabase URL', () => {
    assert.ok(validateSupabaseCredentials({ supabaseUrl: 'http://abcd1234.supabase.co' }));
});

test('rejects a key containing a newline that could inject .env variables', () => {
    assert.ok(validateSupabaseCredentials({
        supabaseKey: 'abcdefghijklmnopqrstu\nPRIVACY_LOCAL_ONLY=false'
    }));
});

test('accepts a key with a normal format', () => {
    assert.equal(validateSupabaseCredentials({
        supabaseKey: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abc_def-123'
    }), null);
});
