'use strict';
const path = require('path');
const mime = require('mime-types');

const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.tiff',
  '.tif',
  '.ico',
]);

const IMAGE_MIME_PREFIXES = ['image/'];

/**
 * Determine whether a file is an image, based on its name and/or MIME type.
 */
function isImage(filename, contentType) {
  if (contentType) {
    const baseMime = contentType.split(';')[0].trim().toLowerCase();
    if (IMAGE_MIME_PREFIXES.some((p) => baseMime.startsWith(p))) return true;
  }
  const ext = path.extname(filename ?? '').toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return true;
  // Try mime-types lookup as fallback
  const guessed = mime.lookup(filename ?? '');
  return guessed
    ? IMAGE_MIME_PREFIXES.some((p) => guessed.startsWith(p))
    : false;
}

/**
 * Get the MIME type for a filename (best-guess).
 */
function getMimeType(filename, contentType) {
  if (contentType) return contentType.split(';')[0].trim();
  return mime.lookup(filename) || 'application/octet-stream';
}

module.exports = { isImage, getMimeType };
