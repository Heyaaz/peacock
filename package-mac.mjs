import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { packager } from '@electron/packager';
import { ensureHerdrCore } from './scripts/fetch-herdr-core.mjs';

const exec = promisify(execFile);
const root = process.cwd();
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const args = new Set(process.argv.slice(2));
const release = args.has('--release') || args.has('--public-release') || process.env.PUBLIC_RELEASE === '1' || process.env.GJC_PUBLIC_RELEASE === '1';
if (args.has('--notarize') && !release)
  throw new Error('--notarize is valid only with --public-release.');
if (args.has('--adhoc') && !release)
  throw new Error('--adhoc is valid only with --public-release.');
const adhoc = release && args.has('--adhoc');
const notarize = release && !adhoc;

function option(name) {
  const prefix = `${name}=`;
  const value = process.argv.find((arg) => arg.startsWith(prefix));
  return value ? value.slice(prefix.length) : undefined;
}

const identity = option('--identity') || process.env.GJC_DEVELOPER_IDENTITY;
const notaryProfile = option('--notary-profile') || process.env.GAJA_NOTARY_KEYCHAIN_PROFILE;
const assetRightsConfirmed = process.env.GAJAE_ASSET_RIGHTS_CONFIRMED === '1';
const entitlements = path.join(root, 'build', 'entitlements.mac.plist');
const releaseDirectory = path.join(root, 'release');
const releaseBaseName = `${packageJson.productName}-${packageJson.version}-darwin-arm64`;
const publicDirectory = path.join(releaseDirectory, releaseBaseName);
const stagingDirectory = path.join(releaseDirectory, `.gajae-${packageJson.version}-${process.pid}`);
const keptLocales = new Set(['en.lproj', 'en_GB.lproj', 'ko.lproj']);

async function exists(file) {
  try { await access(file); return true; }
  catch { return false; }
}

async function iconComposerUsable() {
  if (process.platform !== 'darwin') return false;
  if (Number(os.release().split('.')[0]) < 25) return false;
  try {
    const { stdout } = await exec('actool', ['--version']);
    const version = /<key>short-bundle-version<\/key>\s*<string>(\d+)\./u.exec(stdout);
    return version ? Number(version[1]) >= 26 : false;
  } catch {
    return false;
  }
}

if (notarize && (!identity || !identity.startsWith('Developer ID Application:'))) {
  throw new Error('Public release requires a Developer ID Application identity (--identity or GJC_DEVELOPER_IDENTITY).');
}
if (release && !assetRightsConfirmed) {
  throw new Error('Public release requires GAJAE_ASSET_RIGHTS_CONFIRMED=1 after confirming redistribution rights for bundled artwork.');
}
if (notarize && !notaryProfile) {
  throw new Error('Notarization requires a Keychain profile (--notary-profile or GAJA_NOTARY_KEYCHAIN_PROFILE).');
}
if (release) {
  if (await exists(publicDirectory))
    throw new Error(`Release ${releaseBaseName} already exists; bump package.json version before publishing again.`);
  await rm(stagingDirectory, { recursive: true, force: true });
  process.once('exit', () => rmSync(stagingDirectory, { recursive: true, force: true }));
}

await exec('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' });
await exec(path.join(root, 'node_modules', '.bin', 'electron-rebuild'), ['--force', '--only', 'node-pty'], {
  cwd: root,
  stdio: 'inherit',
});

const herdrCore = await ensureHerdrCore(root);

let iconPath = path.join(root, 'src/assets/peacock-icon');
let iconStaging;
if (!(await iconComposerUsable())) {
  console.log('icon: Xcode 26 actool not found; packaging with the .icns icon only');
  iconStaging = await mkdtemp(path.join(os.tmpdir(), 'peacock-icon-'));
  iconPath = path.join(iconStaging, 'peacock-icon.icns');
  await copyFile(path.join(root, 'src/assets/peacock-icon.icns'), iconPath);
  process.once('exit', () => rmSync(iconStaging, { recursive: true, force: true }));
}

const [outputDirectory] = await packager({
  dir: root,
  name: packageJson.productName,
  platform: 'darwin',
  arch: 'arm64',
  out: release ? stagingDirectory : releaseDirectory,
  overwrite: true,
  asar: {
    unpack: '**/*.node',
    unpackDir: 'node_modules/node-pty/**/*',
  },
  prune: true,
  appBundleId: 'dev.peacock.app',
  protocols: [{ name: 'Peacock', schemes: ['peacock', 'gajae'] }],
  appVersion: packageJson.version,
  icon: iconPath,
  extraResource: [
    path.join(root, 'src/assets/peacock-menubar-Template.png'),
    path.join(root, 'src/assets/peacock-menubar-Template@2x.png'),
    herdrCore.bundle,
    herdrCore.licenses,
  ],
  ...(notarize
    ? {
        osxSign: {
          identity,
          hardenedRuntime: true,
          entitlements,
          entitlementsInherit: entitlements,
          gatekeeperAssess: false,
          ignore: (file) => file.includes('/Contents/Resources/Herdr Core.app'),
        },
      }
    : {}),
  ignore: [
    /^\/\.[^/]+(?:\/|$)/,
    /^\/(?:src|electron|scripts|build|artifacts|release|docs|web)(?:\/|$)/,
    /^\/(?:README(?:\.[^/]+)?|CHANGELOG(?:\.[^/]+)?|package-lock\.json|package-mac\.mjs)$/,
    /^\/(?:tsconfig|vite\.config|vite\.web\.config|vitest\.config)(?:\.[^/]+)?$/,
    /\/(?:test|tests|__tests__)(?:\/|$)/,
    /\/(?:[^/]+)\.(?:test|spec)\.[^/]+$/,
    /^\/node_modules\/(?:\.[^/]+|node-addon-api)(?:\/|$)/,
    /^\/node_modules\/node-pty\/(?:prebuilds|bin|deps|third_party|src|scripts|node-addon-api|typings|binding\.gyp)(?:\/|$)/,
    /^\/node_modules\/node-pty\/build\/(?!Release(?:\/(?:pty\.node|spawn-helper))?$)/,
    /\.map$/,
  ],
  afterExtract: [
    async ({ buildPath }) => {
      const resources = path.join(buildPath, 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources');
      for (const entry of await readdir(resources)) {
        if (entry.endsWith('.lproj') && !keptLocales.has(entry))
          await rm(path.join(resources, entry), { recursive: true, force: true });
      }
    },
  ],
});
const appPath = path.join(outputDirectory, `${packageJson.productName}.app`);

if (!notarize)
  await exec('codesign', ['--force', '--deep', '--sign', '-', appPath], {
    cwd: root,
  });
await exec('codesign', ['--verify', '--deep', '--strict', appPath], { cwd: root, stdio: 'inherit' });

if (notarize) {
  const submissionZip = path.join(stagingDirectory, `${packageJson.productName}-notary.zip`);
  await exec('ditto', ['-c', '-k', '--keepParent', appPath, submissionZip], { cwd: root });
  await exec('xcrun', ['notarytool', 'submit', submissionZip, '--keychain-profile', notaryProfile, '--wait'], { cwd: root });
  await exec('xcrun', ['stapler', 'staple', appPath], { cwd: root, stdio: 'inherit' });
  await exec('xcrun', ['stapler', 'validate', appPath], { cwd: root });
  await rm(submissionZip, { force: true });
}

if (release) {
  if (notarize) await exec('spctl', ['--assess', '--type', 'execute', '--verbose=4', appPath], { cwd: root });
  const publicationDirectory = path.join(stagingDirectory, 'publication');
  await mkdir(publicationDirectory);
  const temporaryArchive = path.join(publicationDirectory, `${releaseBaseName}.zip`);
  await exec('ditto', ['-c', '-k', '--keepParent', appPath, temporaryArchive], { cwd: root });
  const { stdout } = await exec('shasum', ['-a', '256', path.basename(temporaryArchive)], { cwd: publicationDirectory });
  const temporaryChecksum = `${temporaryArchive}.sha256`;
  await writeFile(temporaryChecksum, stdout, 'utf8');
  try {
    await rename(publicationDirectory, publicDirectory);
  } catch (error) {
    throw error;
  }
  await rm(stagingDirectory, { recursive: true, force: true });
}

console.log(
  release
    ? `Public ${adhoc ? 'ad-hoc signed' : 'notarized'} macOS arm64 package ready: ${publicDirectory}`
    : `Development macOS arm64 package ready: ${appPath}`,
);
