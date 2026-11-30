const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.join(__dirname, '..');
const setupSql = fs.readFileSync(path.join(projectRoot, 'supabase_setup.sql'), 'utf8');
const cloudSettings = fs.readFileSync(
    path.join(projectRoot, 'src', 'components', 'CloudSettingsModal.tsx'),
    'utf8'
);
const embeddedSql = cloudSettings.match(/const DEFAULT_SQL = `([\s\S]*?)`;/)?.[1];

test('Supabase setup revokes anonymous access and keeps the storage bucket private', () => {
    assert.ok(embeddedSql, 'Cloud settings must expose the SQL setup script');

    for (const [source, sql] of [['supabase_setup.sql', setupSql], ['CloudSettingsModal', embeddedSql]]) {
        assert.match(sql, /REVOKE ALL ON TABLE public\.cases FROM PUBLIC, anon, authenticated;/i, source);
        assert.match(sql, /REVOKE ALL ON TABLE public\.documents FROM PUBLIC, anon, authenticated;/i, source);
        assert.match(sql, /ALTER TABLE public\.cases ENABLE ROW LEVEL SECURITY;/i, source);
        assert.match(sql, /ALTER TABLE public\.documents ENABLE ROW LEVEL SECURITY;/i, source);
        assert.match(sql, /ON CONFLICT \(id\) DO UPDATE SET public = false;/i, source);
        assert.doesNotMatch(sql, /CREATE\s+POLICY/i, `${source} must not create permissive access policies`);
        assert.doesNotMatch(sql, /SET public = true/i, `${source} must not make the bucket public`);
    }
});
