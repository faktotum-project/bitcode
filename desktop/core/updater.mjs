// Verified GitHub release update checker and artifact verifier.
// Verifies cryptographic signatures over SHA256SUMS and SHA-256 digests using
// Node built-in crypto, and never downloads or installs binaries silently.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { fail } from './primitives.mjs';

export const DEFAULT_REPO = 'faktotum-project/bitcode';
const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_LINE_RE = /^([a-fA-F0-9]{64})\s+\*?(.+)$/;
const SIGNATURE_ASSETS = ['SHA256SUMS.sig', 'SHA256SUMS.ed25519', 'SHA256SUMS.pem', 'SHA256SUMS.asc'];
const ALLOWED_GITHUB_HOSTS = /^(?:api\.github\.com|github\.com|[a-z0-9-]+\.githubusercontent\.com)$/i;

function parseSemver(input) {
  if (typeof input !== 'string') throw fail('INVALID_SEMVER', 'Version must be a string');
  const match = SEMVER_RE.exec(input.trim());
  if (!match) throw fail('INVALID_SEMVER', `Invalid semantic version: ${input}`);
  const pre = match[4] ? match[4].split('.') : [];
  for (const id of pre) {
    if (!id || (/^\d+$/.test(id) && id.length > 1 && id.startsWith('0'))) {
      throw fail('INVALID_SEMVER', `Invalid prerelease identifier in version: ${input}`);
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre,
    normalized: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`,
  };
}

/** Compare two semantic versions per SemVer 2.0.0 (-1, 0, or 1). */
export function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  for (const key of ['major', 'minor', 'patch']) {
    if (va[key] !== vb[key]) return va[key] < vb[key] ? -1 : 1;
  }
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;
  if (!vb.pre.length) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= va.pre.length) return -1;
    if (i >= vb.pre.length) return 1;
    const ia = va.pre[i];
    const ib = vb.pre[i];
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) return Number(ia) < Number(ib) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

/** Parse standard SHA256SUMS lines (`<sha256>  <filename>`) into a Map<filename, sha256>. */
export function parseChecksums(text) {
  if (typeof text !== 'string' || !text.trim()) throw fail('MISSING_CHECKSUMS', 'SHA256SUMS content is empty');
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = SHA256_LINE_RE.exec(line);
    if (!match) throw fail('INVALID_CHECKSUMS', `Malformed checksum line: ${line.slice(0, 80)}`);
    const digest = match[1].toLowerCase();
    const filename = match[2].trim().replace(/^\.\//, '');
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || /[\x00-\x1f]/.test(filename)) {
      throw fail('INVALID_CHECKSUMS', `Unsafe filename in SHA256SUMS: ${filename}`);
    }
    if (map.has(filename)) throw fail('INVALID_CHECKSUMS', `Duplicate entry in SHA256SUMS: ${filename}`);
    map.set(filename, digest);
  }
  if (!map.size) throw fail('MISSING_CHECKSUMS', 'No valid entries in SHA256SUMS');
  return map;
}

function decodeSignature(signatureBase64OrPem) {
  if (Buffer.isBuffer(signatureBase64OrPem)) return signatureBase64OrPem.length ? signatureBase64OrPem : null;
  if (signatureBase64OrPem instanceof Uint8Array) {
    const buf = Buffer.from(signatureBase64OrPem);
    return buf.length ? buf : null;
  }
  if (typeof signatureBase64OrPem !== 'string') return null;
  let body = signatureBase64OrPem.trim();
  const pemMatch = /^-----BEGIN [A-Z0-9 _-]+-----\r?\n([\s\S]+?)\r?\n-----END [A-Z0-9 _-]+-----$/.exec(body);
  if (pemMatch) body = pemMatch[1];
  const compact = body.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) return null;
  const padded = compact.padEnd(compact.length + ((4 - (compact.length % 4)) % 4), '=');
  const decoded = Buffer.from(padded, 'base64');
  return decoded.length ? decoded : null;
}

/** Verify a base64 or PEM-armored cryptographic signature over payloadBytes using Node built-in crypto. */
export function verifySignature(payloadBytes, signatureBase64OrPem, publicKeyPem) {
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) {
    throw fail('MISSING_PUBLIC_KEY', 'Public key PEM is required for signature verification');
  }
  let key;
  try {
    key = createPublicKey(publicKeyPem);
  } catch (e) {
    throw fail('INVALID_PUBLIC_KEY', `Invalid public key PEM: ${e.message}`);
  }
  const sigBuf = decodeSignature(signatureBase64OrPem);
  if (!sigBuf) return false;
  const payload = Buffer.isBuffer(payloadBytes)
    ? payloadBytes
    : payloadBytes instanceof Uint8Array
      ? Buffer.from(payloadBytes)
      : Buffer.from(String(payloadBytes ?? ''), 'utf8');
  const algorithm = key.asymmetricKeyType === 'ed25519' || key.asymmetricKeyType === 'ed448' ? null : 'sha256';
  try {
    return verify(algorithm, payload, key, sigBuf);
  } catch {
    return false;
  }
}

async function hashFileSha256(filePath) {
  if (!filePath || !statSync(filePath).isFile()) throw fail('FILE_NOT_FOUND', `Artifact not found: ${filePath}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

/** Verify BOTH the cryptographic signature over SHA256SUMS and the file's SHA-256 digest. */
export async function verifyReleaseArtifact({ filePath, filename, checksumsText, signature, publicKeyPem } = {}) {
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) {
    throw fail('MISSING_PUBLIC_KEY', 'Public key PEM is required');
  }
  if (!signature || (typeof signature === 'string' && !signature.trim())) {
    throw fail('MISSING_SIGNATURE', 'Release signature is required');
  }
  if (typeof checksumsText !== 'string' || !checksumsText.trim()) {
    throw fail('MISSING_CHECKSUMS', 'SHA256SUMS manifest is required');
  }
  if (!verifySignature(checksumsText, signature, publicKeyPem)) {
    throw fail('INVALID_SIGNATURE', 'Release SHA256SUMS signature verification failed');
  }
  const checksums = parseChecksums(checksumsText);
  const targetName = (filename || path.basename(String(filePath || ''))).trim();
  const expected = checksums.get(targetName);
  if (!expected) throw fail('CHECKSUM_NOT_FOUND', `No checksum entry for ${targetName}`);
  const actual = await hashFileSha256(filePath);
  const matches = timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  if (!matches) throw fail('CHECKSUM_MISMATCH', `SHA-256 mismatch for ${targetName}`);
  return { verified: true, filename: targetName, sha256: actual };
}

function normalizeArch(arch = process.arch) {
  const value = String(arch).toLowerCase();
  if (value === 'x64' || value === 'amd64' || value === 'x86_64') return 'x64';
  if (value === 'arm64' || value === 'aarch64') return 'arm64';
  throw fail('UNSUPPORTED_ARCH', `Unsupported architecture: ${arch}`);
}

function normalizeFormat(format = 'deb') {
  const value = String(format).toLowerCase();
  if (value === 'deb' || value === 'rpm') return value;
  if (value === 'appimage') return 'AppImage';
  throw fail('UNSUPPORTED_FORMAT', `Unsupported package format: ${format}`);
}

function selectAsset(assets, format, arch) {
  const ext = format === 'AppImage' ? '.appimage' : `.${format}`;
  const archPatterns = arch === 'x64' ? ['amd64', 'x86_64', 'x64'] : ['arm64', 'aarch64'];
  const otherPatterns = arch === 'x64' ? ['arm64', 'aarch64'] : ['amd64', 'x86_64', 'x64'];
  return assets.find(asset => {
    const name = String(asset?.name || '');
    const lower = name.toLowerCase();
    if (!lower.endsWith(ext)) return false;
    if (otherPatterns.some(token => lower.includes(token))) return false;
    return archPatterns.some(token => lower.includes(token));
  }) || null;
}

function assertSafeGithubUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw fail('INVALID_URL', `Invalid release URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_GITHUB_HOSTS.test(parsed.hostname)) {
    throw fail('UNTRUSTED_URL', `Refusing non-GitHub release URL: ${parsed.origin}`);
  }
  return parsed.toString();
}

async function fetchText(fetchImpl, url) {
  const safeUrl = assertSafeGithubUrl(url);
  const res = await fetchImpl(safeUrl, {
    headers: { Accept: 'text/plain', 'User-Agent': 'bitcode-desktop-updater' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw fail('UPDATE_CHECK_FAILED', `Failed to fetch ${safeUrl}: HTTP ${res.status}`);
  return res.text();
}

/**
 * Query GitHub Releases for a newer signed release without downloading or installing binaries.
 * Fails closed on any missing or invalid SHA256SUMS signature.
 */
export async function checkForUpdate({
  currentVersion,
  repo = DEFAULT_REPO,
  arch = process.arch,
  format = 'deb',
  fetchImpl = fetch,
  publicKeyPem,
} = {}) {
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) {
    throw fail('MISSING_PUBLIC_KEY', 'Public key PEM is required');
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo || ''))) {
    throw fail('INVALID_REPO', `Invalid GitHub repository: ${repo}`);
  }
  const current = parseSemver(currentVersion).normalized;
  const targetArch = normalizeArch(arch);
  const targetFormat = normalizeFormat(format);

  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetchImpl(apiUrl, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'bitcode-desktop-updater' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw fail('UPDATE_CHECK_FAILED', `GitHub release query failed: HTTP ${res.status}`);
  const release = await res.json();
  const latestVersion = parseSemver(String(release?.tag_name || '')).normalized;

  if (compareSemver(latestVersion, current) <= 0) {
    return {
      updateAvailable: false,
      currentVersion: current,
      latestVersion,
      asset: null,
      verified: false,
      autoInstall: false,
      requiresUserConfirmation: true,
    };
  }

  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const sumsAsset = assets.find(a => a?.name === 'SHA256SUMS');
  if (!sumsAsset?.browser_download_url) throw fail('MISSING_CHECKSUMS', 'Release is missing SHA256SUMS');

  const sigAsset = SIGNATURE_ASSETS.map(name => assets.find(a => a?.name === name)).find(Boolean);
  if (!sigAsset?.browser_download_url) throw fail('MISSING_SIGNATURE', 'Release is missing SHA256SUMS signature');

  const targetAsset = selectAsset(assets, targetFormat, targetArch);
  if (!targetAsset?.browser_download_url) {
    throw fail('ASSET_NOT_FOUND', `No ${targetFormat} asset found for ${targetArch}`);
  }
  assertSafeGithubUrl(targetAsset.browser_download_url);

  const [checksumsText, signature] = await Promise.all([
    fetchText(fetchImpl, sumsAsset.browser_download_url),
    fetchText(fetchImpl, sigAsset.browser_download_url),
  ]);
  if (!verifySignature(checksumsText, signature, publicKeyPem)) {
    throw fail('INVALID_SIGNATURE', 'Release SHA256SUMS signature verification failed');
  }
  const checksums = parseChecksums(checksumsText);
  const expectedSha256 = checksums.get(targetAsset.name);
  if (!expectedSha256) {
    throw fail('CHECKSUM_NOT_FOUND', `Signed SHA256SUMS does not contain ${targetAsset.name}`);
  }

  return {
    updateAvailable: true,
    currentVersion: current,
    latestVersion,
    releaseUrl: release.html_url || `https://github.com/${repo}/releases/tag/${release.tag_name}`,
    publishedAt: release.published_at || null,
    releaseNotes: release.body || '',
    asset: {
      name: targetAsset.name,
      url: targetAsset.browser_download_url,
      size: targetAsset.size ?? null,
      sha256: expectedSha256,
      format: targetFormat,
      arch: targetArch,
    },
    checksumsText,
    signature,
    verified: true,
    autoInstall: false,
    requiresUserConfirmation: true,
  };
}
