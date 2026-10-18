const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { generateQRToken, parseQRToken, verifyQRToken } = require('../src/utils/qrToken');
const { getAuthKey, getAuthEmailKey } = require('../src/middleware/rateLimiter');

test('Security: verifyQRToken validates valid token and rejects forged signature', () => {
    const secret = 'test-secret-key-12345';
    const examId = '507f1f77bcf86cd799439011';
    const token = generateQRToken(examId, secret, 60);

    const parsed = parseQRToken(token);
    const validResult = verifyQRToken(parsed, secret);
    assert.equal(validResult.valid, true);

    // Tampered examId
    const tamperedExamParsed = { ...parsed, examId: '507f1f77bcf86cd799439099' };
    const wrongExamResult = verifyQRToken(tamperedExamParsed, secret);
    assert.equal(wrongExamResult.valid, false);

    // Tampered signature
    const tamperedSigParsed = { ...parsed, sig: 'badSig1234567890123456' };
    const forgedResult = verifyQRToken(tamperedSigParsed, secret);
    assert.equal(forgedResult.valid, false);
});

test('Security: authLimiter keyGenerator handles non-string email without crashing', () => {
    const reqArrayEmail = { ip: '127.0.0.1', body: { email: ['malicious', 'array'] } };
    assert.doesNotThrow(() => {
        const key = getAuthEmailKey(reqArrayEmail);
        assert.equal(typeof key, 'string');
    });

    const reqNullEmail = { ip: '127.0.0.1', body: { email: null } };
    assert.doesNotThrow(() => {
        const key = getAuthEmailKey(reqNullEmail);
        assert.equal(typeof key, 'string');
    });

    const reqValidEmail = { ip: '127.0.0.1', body: { email: 'Student@UP.AC.TH ' } };
    const validKey = getAuthEmailKey(reqValidEmail);
    assert.match(validKey, /student@up\.ac\.th$/);
});

test('Security: apiLimiter getAuthKey keys on verified JWT user ID and falls back to IP on invalid token', () => {
    const jwtSecret = 'jwt-secret-test-key';
    process.env.JWT_SECRET = jwtSecret;

    // Valid JWT
    const token = jwt.sign({ id: 'user123' }, jwtSecret);
    const validReq = {
        ip: '127.0.0.1',
        headers: { authorization: `Bearer ${token}` }
    };
    const validKey = getAuthKey(validReq);
    assert.equal(validKey, 'user_user123');

    // Invalid / forged bearer token falls back to IP to prevent rate limit bypass
    const invalidReq = {
        ip: '127.0.0.1',
        headers: { authorization: 'Bearer random-forged-token-abc' }
    };
    const invalidKey = getAuthKey(invalidReq);
    assert.equal(invalidKey, '127.0.0.1');
});

test('Security: escapeRegex neutralizes regex injection and catastrophic backtracking patterns', () => {
    const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const maliciousPatterns = [
        '[a-z]+',
        '(a+)+$',
        'test.*(evil|injection)',
        '{1,1000000}',
        '\\',
        '^$()[]{}?+*.'
    ];

    for (const pattern of maliciousPatterns) {
        const escaped = escapeRegex(pattern);
        assert.doesNotThrow(() => {
            const re = new RegExp(escaped, 'i');
            assert.equal(re.test(pattern), true);
        });
    }
});

test('Security: CSV formula prefix is neutralized by single quote prepend', () => {
    const escapeCsvValue = (value) => {
        let stringValue = String(value ?? '');
        if (/^[=+\-@\t\r]/.test(stringValue)) {
            stringValue = `'${stringValue}`;
        }
        return `"${stringValue.replace(/"/g, '""')}"`;
    };

    assert.equal(escapeCsvValue('=1+1'), '"\'=1+1"');
    assert.equal(escapeCsvValue('+cmd|/c calc'), '"\'+cmd|/c calc"');
    assert.equal(escapeCsvValue('-123'), '"\'-123"');
    assert.equal(escapeCsvValue('@SUM(A1:A10)'), '"\'@SUM(A1:A10)"');
    assert.equal(escapeCsvValue('Normal Name'), '"Normal Name"');
    assert.equal(escapeCsvValue('John "The Boss"'), '"John ""The Boss"""');
});
