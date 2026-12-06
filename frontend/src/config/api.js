import axios from 'axios';

const rawApiUrl = import.meta.env.VITE_API_URL;
const isLocalHostPage = typeof window !== 'undefined' && ['localhost', '127.0.0.1'].includes(window.location.hostname);
const pointsToLocalApi = !rawApiUrl || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(rawApiUrl);
const useViteProxy = import.meta.env.DEV && !isLocalHostPage && pointsToLocalApi;

const api = axios.create({
    baseURL: useViteProxy ? '/api' : (rawApiUrl || 'http://localhost:5001/api'),
    headers: {
        'Content-Type': 'application/json',
    },
});

// Request interceptor — inject auth token
api.interceptors.request.use(
    (config) => {
        try {
            const user = JSON.parse(localStorage.getItem('user'));
            if (user?.token) {
                config.headers.Authorization = `Bearer ${user.token}`;
            }
        } catch (e) {
            // ignore parse errors
        }
        return config;
    },
    (error) => Promise.reject(error)
);

// Response interceptor — handle 401
api.interceptors.response.use(
    (response) => response,
    (error) => {
        if (error.response?.status === 401) {
            localStorage.removeItem('user');
            // Only redirect if not already on login/register page
            if (!window.location.pathname.startsWith('/login') && !window.location.pathname.startsWith('/register')) {
                const currentPath = window.location.pathname + window.location.search + window.location.hash;
                if (currentPath !== '/student' && currentPath !== '/teacher') {
                    sessionStorage.setItem('redirectAfterLogin', currentPath);
                }
                window.location.href = `/login?redirect=${encodeURIComponent(currentPath)}`;
            }
        }
        return Promise.reject(error);
    }
);

export default api;
