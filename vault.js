// Encryption for Folio's journal. One random data key encrypts every record.
// A key derived from the passphrase, and another derived from the recovery key,
// each wrap (encrypt) that data key, so either one can open the journal.
// Changing the passphrase re-wraps the data key without re-encrypting entries.
// On one device, a passkey secret (fingerprint unlock) can wrap it too.

// Exposed so tests can use fewer rounds. A keyring records its own round count.
export const settings = { iterations: 600000 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32: no I, L, O or U
const random = size => crypto.getRandomValues(new Uint8Array(size));

export function toBase64(bytes) {
  bytes = new Uint8Array(bytes);
  let text = '';
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(text);
}
export function fromBase64(text) {
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}
function wrongSecret(message) {
  const error = new Error(message);
  error.code = 'wrong-secret';
  return error;
}

// Recovery keys: 160 random bits written as 32 characters in groups of four.
function newRecoveryBytes() {
  return random(20);
}
export function formatRecoveryCode(bytes) {
  let bits = 0;
  let value = 0;
  let text = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += alphabet[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return text.match(/.{4}/g).join('-');
}
function parseRecoveryCode(code) {
  const text = String(code).toUpperCase().replace(/[\s-]/g, '').replaceAll('O', '0').replace(/[IL]/g, '1');
  if (!/^[0-9A-HJKMNP-TV-Z]{32}$/.test(text)) throw wrongSecret('Enter the 32-character recovery key, including any letters and numbers.');
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 255);
    }
    value &= (1 << bits) - 1;
  }
  return new Uint8Array(bytes);
}

async function passphraseKey(passphrase, salt, iterations) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
}
async function recoveryKey(bytes, salt) {
  // The recovery key is already random, so a fast key derivation is enough.
  const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('folio recovery key') }, material, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
}
// A passkey's PRF secret is random, so like the recovery key it needs only HKDF.
async function secretKey(bytes, salt) {
  const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('folio fingerprint unlock') }, material, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
}
async function wrap(dataKey, wrappingKey) {
  const iv = random(12);
  return { iv: toBase64(iv), key: toBase64(await crypto.subtle.wrapKey('raw', dataKey, wrappingKey, { name: 'AES-GCM', iv })) };
}
function unwrap(wrapped, wrappingKey) {
  return crypto.subtle.unwrapKey('raw', fromBase64(wrapped.key), wrappingKey, { name: 'AES-GCM', iv: fromBase64(wrapped.iv) },
    { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

// Wraps the data key with another key, such as one that can't leave IndexedDB.
export const wrapDataKey = wrap;
export const unwrapDataKey = unwrap;
// Wraps the data key with a secret from this device's passkey.
export async function wrapWithSecret(dataKey, secret) {
  const salt = random(16);
  return { salt: toBase64(salt), ...await wrap(dataKey, await secretKey(secret, salt)) };
}
export async function openWithSecret(wrapped, secret) {
  try {
    return await unwrap(wrapped, await secretKey(secret, fromBase64(wrapped.salt)));
  } catch {
    throw wrongSecret('Fingerprint unlock could not open this journal. Use your passphrase.');
  }
}

export function isKeyring(value) {
  return Boolean(value) && value.schema === 1 && typeof value.id === 'string' && Number.isFinite(value.updated) &&
    (value.disabled === true || (typeof value.passphrase?.key === 'string' && typeof value.recovery?.key === 'string'));
}
// Returns a copy of the keyring whose passphrase wrapping uses a new passphrase.
export async function withPassphrase(keyring, dataKey, passphrase) {
  const salt = random(16);
  const iterations = settings.iterations;
  const wrapped = await wrap(dataKey, await passphraseKey(passphrase, salt, iterations));
  return { ...keyring, updated: Date.now(), passphrase: { salt: toBase64(salt), iterations, ...wrapped } };
}
// Returns a copy of the keyring with a new recovery key, and the key to show the user once.
export async function withRecoveryCode(keyring, dataKey) {
  const bytes = newRecoveryBytes();
  const salt = random(16);
  const wrapped = await wrap(dataKey, await recoveryKey(bytes, salt));
  return { keyring: { ...keyring, updated: Date.now(), recovery: { salt: toBase64(salt), ...wrapped } }, recoveryCode: formatRecoveryCode(bytes) };
}
export async function createKeyring(passphrase) {
  const dataKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const now = Date.now();
  const base = await withPassphrase({ schema: 1, id: crypto.randomUUID(), created: now, updated: now }, dataKey, passphrase);
  const { keyring, recoveryCode } = await withRecoveryCode(base, dataKey);
  return { keyring, dataKey, recoveryCode };
}
export async function openWithPassphrase(keyring, passphrase) {
  const { salt, iterations } = keyring.passphrase;
  try {
    return await unwrap(keyring.passphrase, await passphraseKey(passphrase, fromBase64(salt), iterations));
  } catch {
    throw wrongSecret('Incorrect passphrase.');
  }
}
export async function openWithRecoveryCode(keyring, code) {
  const bytes = parseRecoveryCode(code);
  try {
    return await unwrap(keyring.recovery, await recoveryKey(bytes, fromBase64(keyring.recovery.salt)));
  } catch {
    throw wrongSecret('This recovery key does not open this journal.');
  }
}

// Encrypted values are stored as { schema: 2, iv, data }.
export function isSealed(value) {
  return Boolean(value) && value.schema === 2 && typeof value.iv === 'string' && typeof value.data === 'string';
}
export async function seal(dataKey, value) {
  const iv = random(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dataKey, encoder.encode(JSON.stringify(value)));
  return { schema: 2, iv: toBase64(iv), data: toBase64(data) };
}
export async function unseal(dataKey, envelope) {
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(envelope.iv) }, dataKey, fromBase64(envelope.data));
  return JSON.parse(decoder.decode(data));
}
