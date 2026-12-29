import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  loadEncryptionKeyConfig,
} from '../convex/lib/crypto.ts';

describe('AES-256-GCM Token Encryption (Step 1)', () => {
  const keyV1 = `v1:${Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')}`;
  const keyV2 = `v2:${Buffer.from('fedcba9876543210fedcba9876543210').toString('base64')}`;

  it('encrypts with fresh random IV and round-trips plaintext', async () => {
    const cfg = loadEncryptionKeyConfig({ TOKEN_ENCRYPTION_KEY_CURRENT: keyV1 });
    const secret = 'xoxp-user-slack-token-secret-12345';

    const ct1 = await encryptSecret(secret, cfg);
    const ct2 = await encryptSecret(secret, cfg);

    assert.ok(isEncryptedSecret(ct1));
    assert.ok(isEncryptedSecret(ct2));
    assert.notEqual(ct1, ct2, 'Each encryption call must use a fresh random IV');
    assert.ok(!ct1.includes(secret), 'Ciphertext must never contain plaintext');
    assert.equal(await decryptSecret(ct1, cfg), secret);
    assert.equal(await decryptSecret(ct2, cfg), secret);
  });

  it('supports key rotation from retired v1 to current v2', async () => {
    const oldCfg = loadEncryptionKeyConfig({ TOKEN_ENCRYPTION_KEY_CURRENT: keyV1 });
    const rotatedCfg = loadEncryptionKeyConfig({
      TOKEN_ENCRYPTION_KEY_CURRENT: keyV2,
      TOKEN_ENCRYPTION_KEY_RETIRED: keyV1,
    });

    const oldCiphertext = await encryptSecret('gho_user_token_abc', oldCfg);
    assert.ok(oldCiphertext.startsWith('v1:'));

    const newCiphertext = await encryptSecret('gho_user_token_xyz', rotatedCfg);
    assert.ok(newCiphertext.startsWith('v2:'));

    assert.equal(await decryptSecret(oldCiphertext, rotatedCfg), 'gho_user_token_abc');
    assert.equal(await decryptSecret(newCiphertext, rotatedCfg), 'gho_user_token_xyz');
  });

  it('rejects tampered ciphertext and wrong keys', async () => {
    const cfg1 = loadEncryptionKeyConfig({ TOKEN_ENCRYPTION_KEY_CURRENT: keyV1 });
    const cfg2 = loadEncryptionKeyConfig({ TOKEN_ENCRYPTION_KEY_CURRENT: keyV2 });
    const ct = await encryptSecret('sensitive-token', cfg1);

    await assert.rejects(() => decryptSecret(ct, cfg2), /Unknown encryption key version/);

    const [ver, iv, data] = ct.split(':');
    const tamperedBytes = Buffer.from(data, 'base64');
    tamperedBytes[0] ^= 0xff;
    const tampered = `${ver}:${iv}:${tamperedBytes.toString('base64')}`;
    await assert.rejects(() => decryptSecret(tampered, cfg1));
  });

  it('flags plaintext values as unencrypted', () => {
    assert.equal(isEncryptedSecret('xoxp-plaintext-token'), false);
    assert.equal(isEncryptedSecret('gho_plaintext_token'), false);
    assert.equal(isEncryptedSecret('v1:iv'), false);
    assert.equal(isEncryptedSecret('v1:abc:def'), true);
  });
});

describe('Consent return path validation (Step 4)', () => {
  const sanitize = (candidate: string | null | undefined, origin = 'https://app.example.com') => {
    if (!candidate) return null;
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('/oauth/consent')) return null;
    try {
      const parsed = new URL(trimmed, origin);
      if (parsed.origin !== origin) return null;
      if (parsed.pathname !== '/oauth/consent') return null;
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return null;
    }
  };

  it('allows valid /oauth/consent paths with authorization_id', () => {
    assert.equal(
      sanitize('/oauth/consent?authorization_id=auth_123'),
      '/oauth/consent?authorization_id=auth_123',
    );
  });

  it('blocks open redirects and non-consent paths', () => {
    assert.equal(sanitize('https://evil.example/oauth/consent?authorization_id=1'), null);
    assert.equal(sanitize('//evil.example/oauth/consent?authorization_id=1'), null);
    assert.equal(sanitize('/oauth/consent-evil'), null);
    assert.equal(sanitize('/#chat'), null);
  });
});
