'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const root = path.resolve(__dirname, '..'),
  stage = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tizentube-household-'));
const DEFAULT_ORIGIN = 'https://tizentube.example.com';
const origin = new URL(process.env.HOUSEHOLD_ORIGIN || DEFAULT_ORIGIN);
if (
  origin.protocol !== 'https:' ||
  origin.pathname !== '/' ||
  origin.username ||
  origin.password ||
  origin.search ||
  origin.hash
)
  throw Error('HOUSEHOLD_ORIGIN must be an HTTPS origin');
const out = path.resolve(process.argv[2] || path.join(root, 'dist/TizenTube-Household-Cobalt.wgt'));
const directory = path.join(stage, 'service/dist');
fs.mkdirSync(directory, { recursive: true });
const run = (cmd, args, cwd) => cp.execFileSync(cmd, args, { cwd, stdio: 'inherit' });
async function main() {
  run('npm', ['run', 'build'], path.join(root, 'mods'));
  const service = path.join(root, 'standalone/service');
  const ncc = require(path.join(service, 'node_modules/@vercel/ncc'));
  const result = await ncc(path.join(service, 'household-entry.js'), {
    minify: false,
    cache: false,
  });
  if (!result.code.includes(DEFAULT_ORIGIN))
    throw Error('fixed origin missing from service');
  const patched = result.code
    .replace(
      /if\s*\(\/.*?\/i?\.exec\(urlStr\)\)\s*\{\s*urlStr\s*=\s*new\s+URL\(urlStr\)\.toString\(\);\s*\}/g,
      '',
    )
    .replace(/(method:\s*request\.method,)/, '$1 maxHeaderSize: 5*1024*1024,');
  if (patched.includes('new URL(urlStr)'))
    throw Error('node-fetch parseURL patch did not apply');
  const babel = require(path.join(root, 'mods/node_modules/@babel/core'));
  const preset = require.resolve(path.join(root, 'mods/node_modules/@babel/preset-env'));
  const transpiled = babel.transformSync(patched, {
    configFile: false,
    babelrc: false,
    sourceType: 'script',
    compact: true,
    comments: false,
    presets: [[preset, { targets: { node: '20.18.1' }, modules: false }]],
  }).code;
  // Tizen 10 wrt-service runs service bundles via vm.runInThisContext without
  // CommonJS globals (__dirname, __filename, module, exports) pre-bound.
  const vmBanner =
    "var __filename=typeof __filename!=='undefined'?__filename:((typeof process!=='undefined'&&process.argv&&process.argv[1])||'/service/dist/index.js');" +
    "var __dirname=typeof __dirname!=='undefined'?__dirname:(typeof require==='function'?require('path').dirname(__filename):'/service/dist');" +
    "var module=typeof module!=='undefined'?module:{exports:{}};" +
    "var exports=typeof exports!=='undefined'?exports:module.exports;\n";
  const compiled = vmBanner + transpiled.replaceAll(DEFAULT_ORIGIN, origin.origin);
  fs.writeFileSync(path.join(directory, 'index.js'), compiled);
  for (const [name, obj] of Object.entries(result.assets)) {
    const dest = path.resolve(directory, name);
    if (!dest.startsWith(directory + path.sep)) throw Error('invalid build asset');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, obj.source);
  }
  for (const file of ['policy.js', 'browser.js'])
    fs.copyFileSync(path.join(__dirname, file), path.join(directory, file));
  fs.copyFileSync(path.join(root, 'dist/userScript.js'), path.join(directory, 'userScript.js'));
  for (const name of ['icon.png', 'icon_16b9.png'])
    fs.copyFileSync(path.join(root, 'standalone', name), path.join(stage, name));
  // Only the Q70D Cobalt launch path is shipped. The widget fallback can never enter stock YouTube.
  fs.copyFileSync(path.join(__dirname, 'launch.html'), path.join(stage, 'index.html'));
  let config = fs.readFileSync(path.join(root, 'standalone/config.xml'), 'utf8');
  config = config
    .replaceAll('xvvl3S1TT1', 'TTHomeQ70D')
    .replace('<name>TizenTube</name>', '<name>Household YouTube</name>');
  fs.writeFileSync(path.join(stage, 'config.xml'), config);
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // ZIP_STORED with fixed ordering and timestamps for reproducible unsigned widget packaging.
  run(
    'python3',
    [
      '-c',
      "import pathlib,sys,zipfile; p=pathlib.Path(sys.argv[1]); z=zipfile.ZipFile(sys.argv[2], 'w'); [(z.writestr(zipfile.ZipInfo(f.relative_to(p).as_posix(), (2020,1,1,0,0,0)), f.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)) for f in sorted(p.rglob('*')) if f.is_file()]; z.close()",
      stage,
      out,
    ],
    root,
  );
  console.log('Unsigned WGT ready for Apps2Samsung re-sign:', out);
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(stage, { recursive: true, force: true }));
