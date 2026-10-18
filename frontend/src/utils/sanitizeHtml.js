import DOMPurify from 'dompurify';

/**
 * Sanitizes question prompt and rich text HTML to prevent XSS attacks
 * while preserving safe formatting, lists, tables, and embedded images.
 */
export const sanitizeHtml = (dirtyHtml) => {
    if (!dirtyHtml || typeof dirtyHtml !== 'string') return '';
    return DOMPurify.sanitize(dirtyHtml, {
        USE_PROFILES: { html: true },
        ALLOWED_TAGS: [
            'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike',
            'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
            'span', 'div', 'img', 'a', 'hr', 'sub', 'sup',
            'table', 'thead', 'tbody', 'tr', 'th', 'td'
        ],
        ALLOWED_ATTR: [
            'href', 'target', 'rel', 'src', 'alt', 'title', 'class', 'style', 'width', 'height'
        ],
        ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$)|data:image\/)/i,
    });
};

export default sanitizeHtml;
