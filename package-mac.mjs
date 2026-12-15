import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const args = new Set(process.argv.slice(2));

const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const tauriConfig = JSON.parse(await readFile(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const cargoToml = await readFile(path.join(root, 'src-tauri', 'Cargo.toml'), 'utf8');
const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];
if (packageJson.version !== tauriConfig.version || packageJson.version !== cargoVersion) {
  throw new Error('package.json, src-tauri/Cargo.toml and src-tauri/tauri.conf.json versions must match');
}

const release =
  args.has('--release') ||
  args.has('--public-release') ||
  process.env.PUBLIC_RELEASE === '1' ||
  process.env.GJC_PUBLIC_RELEASE === '1';
if (!release && (args.has('--adhoc') || args.has('--notarize'))) {
  throw new Error('--adhoc and --notarize require --release or --public-release');
}
const adhoc = args.has('--adhoc');
const notarize = release && !adhoc;

function option(name) {
  const prefix = `--${name}=`;
  const value = process.argv.slice(2).find((argument) => argument.startsWith(prefix));
  return value ? value.slice(prefix.length) : undefined;
}

const identity = option('identity') ?? process.env.GJC_DEVELOPER_IDENTITY?.trim();
const notaryProfile = option('notary-profile') ?? process.env.GAJA_NOTARY_KEYCHAIN_PROFILE?.trim();
const assetRightsConfirmed = process.env.GAJAE_ASSET_RIGHTS_CONFIRMED === '1';

if (release && !assetRightsConfirmed) {
  throw new Error('Set GAJAE_ASSET_RIGHTS_CONFIRMED=1 after confirming the bundled artwork may be redistributed');
}
if (notarize && (!identity || !identity.startsWith('Developer ID Application:'))) {
  throw new Error('Set --identity=... or GJC_DEVELOPER_IDENTITY to a Developer ID Application identity, or pass --adhoc');
}
if (notarize && !notaryProfile) {
  throw new Error('Set --notary-profile=... or GAJA_NOTARY_KEYCHAIN_PROFILE to a notarytool Keychain profile, or pass --adhoc');
}

const productName = tauriConfig.productName;
const productSlug = productName.replace(/\s+/g, '-');
const releaseDirectory = path.join(root, 'release');
const publicDirectory = path.join(releaseDirectory, `${productSlug}-${packageJson.version}-darwin-arm64`);
const localDirectory = path.join(releaseDirectory, `${productSlug}-darwin-arm64`);
const stagingDirectory = path.join(releaseDirectory, `.${productSlug}-${packageJson.version}-${process.pid}`);
const builtApp = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'macos', `${productName}.app`);

const exists = async (target) => access(target).then(() => true, () => false);

async function run(command, commandArgs, options = {}) {
  const { stdout } = await execFileAsync(command, commandArgs, {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  return stdout;
}

if (release) {
  if (await exists(publicDirectory)) {
    throw new Error(`Release output already exists: ${publicDirectory}`);
  }
  await mkdir(releaseDirectory, { recursive: true });
  await rm(stagingDirectory, { recursive: true, force: true });
  process.once('exit', () => rmSync(stagingDirectory, { recursive: true, force: true }));
}

await run(path.join(root, 'node_modules', '.bin', 'tauri'), ['build', '--bundles', 'app', '--no-sign', '--ci'], {
  stdio: 'inherit',
});
if (!(await exists(builtApp))) {
  throw new Error(`Tauri did not produce ${builtApp}`);
}

let outputDirectory;
let appPath;
if (release) {
  outputDirectory = path.join(stagingDirectory, 'publication');
  await mkdir(outputDirectory, { recursive: true });
  appPath = path.join(stagingDirectory, `${productName}.app`);
} else {
  await rm(localDirectory, { recursive: true, force: true });
  await mkdir(localDirectory, { recursive: true });
  appPath = path.join(localDirectory, `${productName}.app`);
}

await run('ditto', [builtApp, appPath]);

if (!release || adhoc) {
  await run('codesign', ['--force', '--sign', '-', appPath], { stdio: 'inherit' });
} else {
  await run('codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, appPath], {
    stdio: 'inherit',
  });
}
await run('codesign', ['--verify', '--deep', '--strict', appPath]);

if (notarize) {
  const notaryArchive = path.join(stagingDirectory, `${productSlug}-notary.zip`);
  await run('ditto', ['-c', '-k', '--keepParent', appPath, notaryArchive]);
  await run('xcrun', ['notarytool', 'submit', notaryArchive, '--keychain-profile', notaryProfile, '--wait'], {
    stdio: 'inherit',
  });
  await run('xcrun', ['stapler', 'staple', appPath], { stdio: 'inherit' });
  await run('xcrun', ['stapler', 'validate', appPath], { stdio: 'inherit' });
  await run('spctl', ['--assess', '--type', 'execute', '--verbose=4', appPath], { stdio: 'inherit' });
  await rm(notaryArchive, { force: true });
}

if (!release) {
  console.log(`Local ad-hoc signed macOS arm64 app ready: ${appPath}`);
} else {
  const archiveName = `${productSlug}-${packageJson.version}-darwin-arm64.zip`;
  const archivePath = path.join(outputDirectory, archiveName);
  await run('ditto', ['-c', '-k', '--keepParent', appPath, archivePath]);
  const checksum = await run('shasum', ['-a', '256', archiveName], { cwd: outputDirectory });
  await writeFile(`${archivePath}.sha256`, checksum, 'utf8');
  await rename(outputDirectory, publicDirectory);
  await rm(stagingDirectory, { recursive: true, force: true });
  console.log(`Public ${adhoc ? 'ad-hoc' : 'notarized'} signed macOS arm64 package ready: ${publicDirectory}`);
}
