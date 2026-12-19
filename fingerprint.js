// Fingerprint unlock with a passkey on this device. The WebAuthn PRF extension
// returns a secret only after the device checks the fingerprint (or its screen
// lock), and that secret wraps the journal's data key (see vault.js). Folio never
// sees the fingerprint. Devices whose passkeys can't give a secret aren't offered it.
import { fromBase64, toBase64 } from './vault.js';

const random = size => crypto.getRandomValues(new Uint8Array(size));
const unsupported = () => new Error('This device\'s passkeys can\'t protect your journal\'s key, so fingerprint unlock isn\'t available here. Keep using your passphrase.');
const secretOf = credential => credential?.getClientExtensionResults?.().prf?.results?.first;
const base64url = text => text.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
// The device must confirm it checked the fingerprint or screen lock: the UV flag in the authenticator data.
function checkVerified(authenticatorData) {
  if (authenticatorData && !(new Uint8Array(authenticatorData)[32] & 0x04)) {
    throw new Error('Your device didn\'t confirm your fingerprint. Try again, or use your passphrase.');
  }
}

// The device has a fingerprint reader or another screen lock that WebAuthn can use.
export async function fingerprintAvailable() {
  try {
    return Boolean(globalThis.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable) &&
      await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

// Asks the passkey for its secret. The device checks the fingerprint first.
export async function fingerprintSecret({ credential, prfSalt }) {
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: random(32),
      allowCredentials: [{ type: 'public-key', id: fromBase64(credential) }],
      userVerification: 'required',
      timeout: 60000,
      extensions: { prf: { eval: { first: fromBase64(prfSalt) } } }
    }
  });
  checkVerified(assertion.response.authenticatorData);
  const secret = secretOf(assertion);
  if (!secret) throw unsupported();
  return new Uint8Array(secret);
}

// Asks the device's password manager to remove a passkey Folio no longer uses.
// Browsers without this leave it listed; it opens nothing on its own.
export function forgetPasskey(credential) {
  try {
    PublicKeyCredential.signalUnknownCredential?.({ rpId: location.hostname, credentialId: base64url(credential) })?.catch?.(() => {});
  } catch {
    // Nothing to tidy up.
  }
}

// Makes a passkey for this device and returns { credential, prfSalt, secret }.
export async function createFingerprintKey(label) {
  const prfSalt = random(32);
  const created = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Folio' },
      user: { id: random(16), name: label, displayName: label },
      challenge: random(32),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
      timeout: 60000,
      extensions: { prf: { eval: { first: prfSalt } } }
    }
  });
  const key = { credential: toBase64(created.rawId), prfSalt: toBase64(prfSalt) };
  try {
    if (created.getClientExtensionResults().prf?.enabled === false) throw unsupported();
    // Some devices return the secret when the passkey is made. Others need one fingerprint check.
    const secret = secretOf(created);
    if (!secret) return { ...key, secret: await fingerprintSecret(key) };
    checkVerified(created.response.getAuthenticatorData?.());
    return { ...key, secret: new Uint8Array(secret) };
  } catch (error) {
    forgetPasskey(key.credential);
    throw error;
  }
}
