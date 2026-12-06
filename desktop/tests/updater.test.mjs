import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkForUpdate,
  compareSemver,
  parseChecksums,
  verifyReleaseArtifact,
  verifySignature,
} from '../core/updater.mjs';

function makeEd25519Keys() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function signEd25519Base64(payload, privateKeyPem) {
  return sign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64');
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function makeMockReleaseFetch({ tag = 'v1.0.0', assets = [], files = {} } = {}) {
  const requested = [];
  const fetchImpl = async url => {
    requested.push(url);
    if (url.endsWith('/releases/latest')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: tag,
          html_url: `https://github.com/faktotum-project/bitcode/releases/tag/${tag}`,
          published_at: '2026-12-06T12:00:00Z',
          body: 'Release notes',
          assets,
        }),
      };
    }
    if (Object.hasOwn(files, url)) {
      return { ok: true, status: 200, text: async () => files[url] };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  return { fetchImpl, requested };
}

test('compareSemver handles releases, prereleases, build metadata, and invalid versions', () => {
  assert.equal(compareSemver('1.0.0', '0.4.0'), 1);
  assert.equal(compareSemver('0.4.0', '1.0.0'), -1);
  assert.equal(compareSemver('v1.0.0', '1.0.0+build.42'), 0);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compareSemver('1.0.0-rc.2', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-rc.10', '1.0.0-rc.2'), 1);
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0-alpha.9'), 1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
  assert.equal(compareSemver('1.0.0-rc.1.1', '1.0.0-rc.1'), 1);
  assert.throws(() => compareSemver('not-a-version', '1.0.0'), /INVALID_SEMVER|Invalid semantic version/);
  assert.throws(() => compareSemver('1.0.0-01', '1.0.0'), /Invalid prerelease/);
});

test('parseChecksums parses standard SHA256SUMS and rejects malformed or unsafe lines', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'B'.repeat(64);
  const parsed = parseChecksums(`# comment\n${h1}  bitcode-desktop_1.0.0_amd64.deb\n\n${h2} *./bitcode-desktop-1.0.0.x86_64.rpm\n`);
  assert.equal(parsed.get('bitcode-desktop_1.0.0_amd64.deb'), h1);
  assert.equal(parsed.get('bitcode-desktop-1.0.0.x86_64.rpm'), h2.toLowerCase());
  assert.throws(() => parseChecksums(''), /empty/);
  assert.throws(() => parseChecksums('bad line'), /Malformed/);
  assert.throws(() => parseChecksums(`${h1}  ../escape.deb`), /Unsafe filename/);
  assert.throws(() => parseChecksums(`${h1}  dup.deb\n${h1}  dup.deb`), /Duplicate entry/);
});

test('verifySignature supports Ed25519 (base64 & PEM-armored), RSA, and ECDSA, rejecting invalid signatures', () => {
  const ed = makeEd25519Keys();
  const payload = 'deadbeef  bitcode-desktop_1.0.0_amd64.deb\n';
  const sigB64 = signEd25519Base64(payload, ed.privateKey);
  const sigPem = `-----BEGIN SIGNATURE-----\n${sigB64}\n-----END SIGNATURE-----`;

  assert.equal(verifySignature(payload, sigB64, ed.publicKey), true);
  assert.equal(verifySignature(payload, sigPem, ed.publicKey), true);
  assert.equal(verifySignature(payload + ' ', sigB64, ed.publicKey), false);
  assert.equal(verifySignature(payload, 'not-valid-base64!!!', ed.publicKey), false);
  assert.equal(verifySignature(payload, '', ed.publicKey), false);

  const otherEd = makeEd25519Keys();
  assert.equal(verifySignature(payload, sigB64, otherEd.publicKey), false);
  assert.throws(() => verifySignature(payload, sigB64, ''), /Public key PEM is required/);

  const ec = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const ecSig = sign('sha256', Buffer.from(payload), ec.privateKey).toString('base64');
  assert.equal(verifySignature(payload, ecSig, ec.publicKey), true);
  assert.equal(verifySignature('tampered', ecSig, ec.publicKey), false);

  const rsa = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rsaSig = sign('sha256', Buffer.from(payload), rsa.privateKey).toString('base64');
  assert.equal(verifySignature(payload, rsaSig, rsa.publicKey), true);
  assert.equal(verifySignature('tampered', rsaSig, rsa.publicKey), false);
});

test('verifyReleaseArtifact verifies valid Ed25519 signed artifact and fails closed on tampering or missing/bad signature', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bc-updater-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = makeEd25519Keys();
  const filename = 'bitcode-desktop_1.0.0_amd64.deb';
  const filePath = path.join(dir, filename);
  const content = Buffer.from('authentic-deb-payload-v1.0.0');
  writeFileSync(filePath, content);
  const expectedDigest = sha256Hex(content);
  const checksumsText = `${expectedDigest}  ${filename}\n`;
  const signature = signEd25519Base64(checksumsText, privateKey);

  const ok = await verifyReleaseArtifact({ filePath, filename, checksumsText, signature, publicKeyPem: publicKey });
  assert.deepEqual(ok, { verified: true, filename, sha256: expectedDigest });

  await assert.rejects(
    () => verifyReleaseArtifact({ filePath, filename, checksumsText, signature: '', publicKeyPem: publicKey }),
    err => err.code === 'MISSING_SIGNATURE',
  );

  const other = makeEd25519Keys();
  const badSig = signEd25519Base64(checksumsText, other.privateKey);
  await assert.rejects(
    () => verifyReleaseArtifact({ filePath, filename, checksumsText, signature: badSig, publicKeyPem: publicKey }),
    err => err.code === 'INVALID_SIGNATURE',
  );

  writeFileSync(filePath, Buffer.from('tampered-deb-payload-v1.0.0'));
  await assert.rejects(
    () => verifyReleaseArtifact({ filePath, filename, checksumsText, signature, publicKeyPem: publicKey }),
    err => err.code === 'CHECKSUM_MISMATCH',
  );

  await assert.rejects(
    () => verifyReleaseArtifact({ filePath, filename: 'missing.deb', checksumsText, signature, publicKeyPem: publicKey }),
    err => err.code === 'CHECKSUM_NOT_FOUND',
  );
});

test('checkForUpdate verifies signed SHA256SUMS, selects format/arch, and never downloads or auto-installs binaries', async () => {
  const { publicKey, privateKey } = makeEd25519Keys();
  const debName = 'bitcode-desktop_1.0.0_amd64.deb';
  const rpmName = 'bitcode-desktop-1.0.0.aarch64.rpm';
  const appImageName = 'bitcode-desktop-1.0.0-arm64.AppImage';
  const debHash = '1'.repeat(64);
  const rpmHash = '2'.repeat(64);
  const appImageHash = '3'.repeat(64);
  const checksumsText = `${debHash}  ${debName}\n${rpmHash}  ${rpmName}\n${appImageHash}  ${appImageName}\n`;
  const signature = signEd25519Base64(checksumsText, privateKey);

  const base = 'https://github.com/faktotum-project/bitcode/releases/download/v1.0.0';
  const assets = [
    { name: debName, browser_download_url: `${base}/${debName}`, size: 1000 },
    { name: rpmName, browser_download_url: `${base}/${rpmName}`, size: 2000 },
    { name: appImageName, browser_download_url: `${base}/${appImageName}`, size: 3000 },
    { name: 'SHA256SUMS', browser_download_url: `${base}/SHA256SUMS`, size: checksumsText.length },
    { name: 'SHA256SUMS.sig', browser_download_url: `${base}/SHA256SUMS.sig`, size: signature.length },
  ];

  const { fetchImpl, requested } = makeMockReleaseFetch({
    tag: 'v1.0.0',
    assets,
    files: { [`${base}/SHA256SUMS`]: checksumsText, [`${base}/SHA256SUMS.sig`]: signature },
  });

  const debResult = await checkForUpdate({ currentVersion: '0.4.0', arch: 'x64', format: 'deb', fetchImpl, publicKeyPem: publicKey });
  assert.equal(debResult.updateAvailable, true);
  assert.equal(debResult.latestVersion, '1.0.0');
  assert.equal(debResult.verified, true);
  assert.equal(debResult.autoInstall, false);
  assert.equal(debResult.requiresUserConfirmation, true);
  assert.equal(debResult.asset.name, debName);
  assert.equal(debResult.asset.sha256, debHash);
  assert.ok(!requested.some(u => u.endsWith('.deb') || u.endsWith('.rpm') || u.endsWith('.AppImage')), 'must never download binary silently');

  const rpmResult = await checkForUpdate({ currentVersion: '1.0.0-rc.1', arch: 'arm64', format: 'rpm', fetchImpl, publicKeyPem: publicKey });
  assert.equal(rpmResult.updateAvailable, true);
  assert.equal(rpmResult.asset.name, rpmName);
  assert.equal(rpmResult.autoInstall, false);

  const appImageResult = await checkForUpdate({ currentVersion: '0.4.0', arch: 'arm64', format: 'AppImage', fetchImpl, publicKeyPem: publicKey });
  assert.equal(appImageResult.updateAvailable, true);
  assert.equal(appImageResult.asset.name, appImageName);
  assert.equal(appImageResult.autoInstall, false);
});

test('checkForUpdate rejects missing/bad signatures and refuses same-version or downgrades', async () => {
  const { publicKey, privateKey } = makeEd25519Keys();
  const debName = 'bitcode-desktop_1.0.0_amd64.deb';
  const checksumsText = `${'a'.repeat(64)}  ${debName}\n`;
  const base = 'https://github.com/faktotum-project/bitcode/releases/download/v1.0.0';

  const same = makeMockReleaseFetch({ tag: 'v1.0.0', assets: [] });
  const sameRes = await checkForUpdate({ currentVersion: '1.0.0', fetchImpl: same.fetchImpl, publicKeyPem: publicKey });
  assert.equal(sameRes.updateAvailable, false);
  assert.equal(sameRes.autoInstall, false);
  assert.equal(sameRes.requiresUserConfirmation, true);

  const downRes = await checkForUpdate({ currentVersion: '1.1.0', fetchImpl: same.fetchImpl, publicKeyPem: publicKey });
  assert.equal(downRes.updateAvailable, false);
  assert.equal(downRes.autoInstall, false);

  const rcDownRes = await checkForUpdate({ currentVersion: '1.0.0', fetchImpl: makeMockReleaseFetch({ tag: 'v1.0.0-rc.2', assets: [] }).fetchImpl, publicKeyPem: publicKey });
  assert.equal(rcDownRes.updateAvailable, false);
  assert.equal(rcDownRes.autoInstall, false);

  const noSig = makeMockReleaseFetch({
    tag: 'v1.0.0',
    assets: [
      { name: debName, browser_download_url: `${base}/${debName}` },
      { name: 'SHA256SUMS', browser_download_url: `${base}/SHA256SUMS` },
    ],
    files: { [`${base}/SHA256SUMS`]: checksumsText },
  });
  await assert.rejects(
    () => checkForUpdate({ currentVersion: '0.4.0', arch: 'x64', format: 'deb', fetchImpl: noSig.fetchImpl, publicKeyPem: publicKey }),
    err => err.code === 'MISSING_SIGNATURE',
  );

  const badSig = makeMockReleaseFetch({
    tag: 'v1.0.0',
    assets: [
      { name: debName, browser_download_url: `${base}/${debName}` },
      { name: 'SHA256SUMS', browser_download_url: `${base}/SHA256SUMS` },
      { name: 'SHA256SUMS.sig', browser_download_url: `${base}/SHA256SUMS.sig` },
    ],
    files: {
      [`${base}/SHA256SUMS`]: checksumsText,
      [`${base}/SHA256SUMS.sig`]: signEd25519Base64(checksumsText, makeEd25519Keys().privateKey),
    },
  });
  await assert.rejects(
    () => checkForUpdate({ currentVersion: '0.4.0', arch: 'x64', format: 'deb', fetchImpl: badSig.fetchImpl, publicKeyPem: publicKey }),
    err => err.code === 'INVALID_SIGNATURE',
  );
  void privateKey;
});
