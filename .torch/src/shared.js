// Small helpers shared by the server, mock and CLI. (browser.js is standalone and has its own copy
// so it can be loaded from a single <script type="module"> tag.)

/** The production HR system. Override with `apiUrl` (or TORCH_API_URL for the CLI). */
export const DEFAULT_API_URL = 'https://hr.trytorchlabs.com';

export class TorchAuthError extends Error {
  /** @param {string} message @param {{code?: string, status?: number}} [options] */
  constructor(message, { code = 'torch_auth_error', status = 401 } = {}) {
    super(message);
    this.name = 'TorchAuthError';
    this.code = code;
    this.status = status;
  }
}

export function trimSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

export function base64urlToBytes(value) {
  const padded = String(value).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(value).length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64urlToString(value) {
  return new TextDecoder().decode(base64urlToBytes(value));
}
