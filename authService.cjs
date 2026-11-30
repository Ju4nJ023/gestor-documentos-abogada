const { randomBytes, timingSafeEqual } = require('node:crypto');

const SESSION_COOKIE = 'lexvault_session';
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const LOCAL_USER = Object.freeze({
    id: 'local-user',
    username: 'local',
    displayName: 'Usuario local',
    role: 'admin'
});
const sessions = new Map();

function createSession() {
    const sessionId = randomBytes(32).toString('hex');
    const session = {
        user: LOCAL_USER,
        csrfToken: randomBytes(32).toString('hex'),
        expiresAt: Date.now() + SESSION_LIFETIME_MS
    };
    sessions.set(sessionId, session);
    return { sessionId, ...session };
}

function readSessionId(request) {
    const cookieHeader = request.headers.cookie || '';
    const cookie = cookieHeader.split(';').map(part => part.trim())
        .find(part => part.startsWith(`${SESSION_COOKIE}=`));
    return cookie ? decodeURIComponent(cookie.slice(SESSION_COOKIE.length + 1)) : null;
}

function getSession(request) {
    const sessionId = readSessionId(request);
    const session = sessionId ? sessions.get(sessionId) : null;
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
        sessions.delete(sessionId);
        return null;
    }
    return { sessionId, ...session };
}

function setSessionCookie(response, sessionId, secure) {
    const secureFlag = secure ? '; Secure' : '';
    response.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_LIFETIME_MS / 1000}${secureFlag}`
    );
}

function csrfIsValid(session, providedToken) {
    if (typeof providedToken !== 'string') return false;
    const expected = Buffer.from(session.csrfToken);
    const provided = Buffer.from(providedToken);
    return expected.length === provided.length && timingSafeEqual(expected, provided);
}

module.exports = {
    SESSION_COOKIE,
    createSession,
    csrfIsValid,
    getSession,
    setSessionCookie
};
