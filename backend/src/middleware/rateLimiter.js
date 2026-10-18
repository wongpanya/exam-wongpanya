const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const jwt = require('jsonwebtoken');

// Helper to extract verified user ID from JWT token for authenticated routes to avoid NAT IP blocking
const getAuthKey = (req) => {
    if (req.headers && typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
        const token = req.headers.authorization.split(' ')[1];
        if (token) {
            try {
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                if (decoded && decoded.id) {
                    return `user_${decoded.id}`;
                }
            } catch (_) {
                // If unverified/invalid token, fallback to IP to prevent rate limit bypass
                return ipKeyGenerator(req.ip);
            }
        }
    }
    return ipKeyGenerator(req.ip);
};

// Auth key by IP + email helper
const getAuthEmailKey = (req) => {
    if (req.body && typeof req.body.email === 'string' && req.body.email.trim()) {
        return `${ipKeyGenerator(req.ip)}_${req.body.email.toLowerCase().trim()}`;
    }
    return ipKeyGenerator(req.ip);
};

// Auth (login/register) — strict: prevent brute-force
// Uses IP + email to prevent brute-forcing a single account, while allowing a classroom (same NAT IP) to log in together
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { message: 'Too many attempts, please try again after 15 minutes' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: getAuthEmailKey
});

// General API — covers all /api/* endpoints globally
// Uses JWT token if logged in, otherwise falls back to IP
const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    message: { message: 'Too many requests, please slow down' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: getAuthKey
});

// Mutation (create/update/delete) — stricter to prevent abuse
// Uses JWT token if logged in, otherwise falls back to IP
const mutationLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: { message: 'Too many write requests, please slow down' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: getAuthKey
});

// Cheat log — students send batches every 10s at most
// Uses JWT token if logged in, otherwise falls back to IP
const cheatLogLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    message: { message: 'Too many cheat log requests' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: getAuthKey
});

// Paid/expensive AI grading operations — per authenticated user where possible.
const gradingLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: { message: 'Too many grading requests, please wait before trying again' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: getAuthKey,
});

module.exports = { authLimiter, apiLimiter, mutationLimiter, cheatLogLimiter, gradingLimiter, getAuthKey, getAuthEmailKey };
