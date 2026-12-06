// Check the actual Linux package payload (.deb, .rpm, or .AppImage), including its
// bundled Node runtime and CLI, from a directory outside the source checkout. No installation runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../../', import.meta.url));
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hashFile = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function detectPackageFormat(archivePath) {
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.deb')) return 'deb';
  if (lower.endsWith('.rpm')) return 'rpm';
  if (lower.endsWith('.appimage')) return 'AppImage';
  throw new Error(`Unsupported package format: ${path.basename(archivePath)} (expected .deb, .rpm, or .AppImage)`);
}

export function findSquashfsOffset(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');
  try {
    const magic = Buffer.alloc(4);
    if (fs.readSync(fd, magic, 0, 4, 0) < 4 || !magic.equals(Buffer.from('\x7fELF'))) {
      throw new Error(`Invalid AppImage ELF header: ${filePath}`);
    }
    const chunkSize = 64 * 1024;
    const overlap = 96;
    const buf = Buffer.alloc(chunkSize + overlap);
    let pos = 0;
    while (pos < stat.size) {
      const read = fs.readSync(fd, buf, 0, buf.length, pos);
      if (read < 96) break;
      const limit = read - 96;
      for (let i = 0; i <= limit; i++) {
        if (buf[i] !== 0x68 || buf[i + 1] !== 0x73 || buf[i + 2] !== 0x71 || buf[i + 3] !== 0x73) continue;
        const inodes = buf.readUInt32LE(i + 4);
        const blockSize = buf.readUInt32LE(i + 12);
        const compression = buf.readUInt16LE(i + 20);
        const sMajor = buf.readUInt16LE(i + 28);
        const sMinor = buf.readUInt16LE(i + 30);
        const bytesUsed = Number(buf.readBigUInt64LE(i + 40));
        const validBlock = blockSize >= 4096 && blockSize <= 1048576 && (blockSize & (blockSize - 1)) === 0;
        if (inodes > 0 && validBlock && compression >= 1 && compression <= 6 && sMajor === 4 && sMinor === 0 && bytesUsed > 0 && pos + i + bytesUsed <= stat.size) {
          return pos + i;
        }
      }
      if (pos + read >= stat.size) break;
      pos += chunkSize;
    }
    throw new Error(`No valid SquashFS 4.0 superblock found in AppImage: ${filePath}`);
  } finally {
    fs.closeSync(fd);
  }
}

export function verifyDesktopRewrite(postinst, entryFile, exec = execFileSync) {
  const rewrite = /^sed -i '([^']+)' /m.exec(postinst)?.[1];
  assert.ok(rewrite, 'postinst rewrites the desktop entry');
  const rewritten = exec('sed', [rewrite, entryFile], { encoding: 'utf8' });
  assert.match(rewritten, /^Exec=\/usr\/bin\/bitcode-desktop %U$/m);
  assert.doesNotMatch(rewritten, /^Exec=.*\/opt\//m);
  assert.match(postinst, /ln -s "\$APP_DIR" "\$LEGACY_DIR"/);
}

function verifyDeb(archive, temp, { desktopVersion, exec }) {
  const fields = exec('dpkg-deb', ['--field', archive, 'Package', 'Version', 'Architecture'], { encoding: 'utf8' });
  assert.match(fields, /Package: bitcode-desktop/);
  const debVersion = desktopVersion.replace(/-/g, '~');
  assert.ok(fields.includes(`Version: ${desktopVersion}\n`) || fields.includes(`Version: ${debVersion}\n`));
  exec('dpkg-deb', ['--extract', archive, temp]);
  const entryFile = path.join(temp, 'usr/share/applications/bitcode-desktop.desktop');
  const control = path.join(temp, 'DEBIAN');
  exec('dpkg-deb', ['--control', archive, control]);
  const postinst = fs.readFileSync(path.join(control, 'postinst'), 'utf8');
  verifyDesktopRewrite(postinst, entryFile, exec);
  return { appRoot: path.join(temp, 'opt/bitcode'), fields: fields.trim().split('\n'), identityLabel: 'Debian identity' };
}

function verifyRpm(archive, temp, { desktopVersion, exec }) {
  const raw = exec('rpm', ['-qp', '--qf', '%{NAME}\\n%{VERSION}\\n%{ARCH}\\n', archive], { encoding: 'utf8' });
  const [name, version, arch] = raw.trim().split('\n');
  assert.equal(name, 'bitcode-desktop');
  const rpmVersion = desktopVersion.replace(/-/g, '~');
  assert.ok(version === desktopVersion || version === rpmVersion, `unexpected RPM version: ${version}`);
  exec('sh', ['-c', 'rpm2cpio "$1" | (cd "$2" && cpio -idmu --quiet)', '_', archive, temp]);
  const entryFile = path.join(temp, 'usr/share/applications/bitcode-desktop.desktop');
  const scripts = exec('rpm', ['-qp', '--scripts', archive], { encoding: 'utf8' });
  verifyDesktopRewrite(scripts, entryFile, exec);
  return {
    appRoot: path.join(temp, 'opt/bitcode'),
    fields: [`Package: ${name}`, `Version: ${version}`, `Architecture: ${arch}`],
    identityLabel: 'RPM identity',
  };
}

function verifyAppImage(archive, temp, { desktopVersion, exec }) {
  const offset = findSquashfsOffset(archive);
  const extractDir = path.join(temp, 'squashfs-root');
  exec('unsquashfs', ['-no-progress', '-f', '-o', String(offset), '-d', extractDir, archive]);
  assert.ok(fs.existsSync(path.join(extractDir, 'AppRun')), 'AppRun entry missing from AppImage');
  const desktopFile = path.join(extractDir, 'bitcode-desktop.desktop');
  assert.ok(fs.existsSync(desktopFile), 'bitcode-desktop.desktop missing from AppImage');
  const entry = fs.readFileSync(desktopFile, 'utf8');
  assert.match(entry, /^Exec=AppRun(?:\s|$)/m);
  assert.match(entry, new RegExp(`^X-AppImage-Version=${desktopVersion.replaceAll('.', '\\.')}$`, 'm'));
  return {
    appRoot: extractDir,
    fields: ['Format: AppImage', `Version: ${desktopVersion}`, `SquashFS-Offset: ${offset}`],
    identityLabel: 'AppImage identity',
  };
}

function verifyPayload({ appRoot, temp, root, desktopVersion, cliVersion, exec }) {
  const app = path.join(appRoot, 'resources/app');
  assert.equal(readJSON(path.join(app, 'package.json')).version, desktopVersion);
  const cli = path.join(app, 'dist/cli');
  assert.equal(readJSON(path.join(cli, 'package.json')).version, cliVersion);
  const resourceRoot = path.join(root, 'src/node');
  const resources = fs.readdirSync(resourceRoot, { recursive: true }).filter(rel => !rel.includes('__pycache__') && fs.statSync(path.join(resourceRoot, rel)).isFile());
  for (const relative of resources) {
    const expected = hashFile(path.join(root, 'src/node', relative));
    assert.equal(hashFile(path.join(app, 'dist/node-resources', relative)), expected, relative);
    assert.equal(hashFile(path.join(cli, 'src/node', relative)), expected, relative);
  }
  assert.ok(fs.existsSync(path.join(app, 'dist/skills/bitcoin-fullnode/SKILL.md')));
  assert.ok(fs.existsSync(path.join(cli, 'content/skills/bitcoin-fullnode/references/workflow.md')));
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', BITCODE_HOME: path.join(temp, 'state') };
  const executable = path.join(appRoot, 'bitcode-desktop');
  const run = args => exec(executable, [path.join(cli, 'bitcode.mjs'), ...args], { cwd: temp, env, encoding: 'utf8', timeout: 30_000 });
  assert.match(run(['--version']), new RegExp(cliVersion.replaceAll('.', '\\.')));
  assert.match(exec(path.join(app, 'dist/bin/bitcode'), ['--version'], { cwd: temp, env, encoding: 'utf8', timeout: 30_000 }), new RegExp(cliVersion.replaceAll('.', '\\.')));
  const plan = JSON.parse(run(['node', 'plan', '--network', 'mainnet', '--profile', 'pruned', '--rpc-port', '58332', '--p2p-port', '58333', '--json']));
  assert.equal(plan.instance.ports.rpc, 58332);
  assert.equal(plan.instance.ports.p2p, 58333);
  const commands = JSON.parse(run(['node', 'commands', '--explorer', '--json']));
  assert.ok(commands.bootstrap.includes(path.join(cli, 'src/node/node-helper.py')));
  let wizard = false;
  if (process.env.BITCODE_RELEASE_UI_SMOKE === '1') {
    exec(process.execPath, [path.join(root, 'desktop/tests/node-ui-smoke.mjs')], { cwd: temp, env: { ...env, BITCODE_DESKTOP_EXECUTABLE: executable }, stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
    wizard = true;
  }
  return wizard;
}

export function verifyPackage(archivePath, { root = defaultRoot, exec = execFileSync } = {}) {
  const desktopVersion = readJSON(path.join(root, 'desktop/package.json')).version;
  const cliVersion = readJSON(path.join(root, 'package.json')).version;
  const archive = path.resolve(archivePath || path.join(root, `desktop/release/bitcode-desktop_${desktopVersion}_amd64.deb`));
  const format = detectPackageFormat(archive);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `bitcode-${format.toLowerCase()}-check-`));
  try {
    const handler = format === 'deb' ? verifyDeb : format === 'rpm' ? verifyRpm : verifyAppImage;
    const { appRoot, fields, identityLabel } = handler(archive, temp, { desktopVersion, exec });
    const wizard = verifyPayload({ appRoot, temp, root, desktopVersion, cliVersion, exec });
    return {
      passed: true,
      format,
      archive,
      desktopVersion,
      cliVersion,
      fields,
      sha256: hashFile(archive),
      packagedWizard: wizard,
      checks: [
        identityLabel,
        'bundled CLI version and runtime',
        'node helper, keys, web service and fonts',
        'bundled skill',
        'desktop entry and stable launch paths',
        'Mainnet installation preview from a foreign cwd',
        ...(wizard ? ['native wizard from the extracted package'] : []),
      ],
    };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = verifyPackage(process.argv[2]);
  console.log(JSON.stringify(report, null, 2));
}
