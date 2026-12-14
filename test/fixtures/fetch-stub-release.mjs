// Preload into a disposable Node process. No real network or gh invocation.
import childProcess from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const files = ['SHA256SUMS', 'bash-x64.exe'];
globalThis.fetch = async (url) => {
  if (url.endsWith('/releases/latest')) {
    return Response.json({
      tag_name: 'v2.3.0',
      assets: files.map(name => ({ name, browser_download_url: 'https://example.invalid/' + name })),
    });
  }
  const asset = files.find(name => url === 'https://example.invalid/' + name);
  if (!asset) throw new Error('unexpected fixture request');
  return new Response(readFileSync(asset));
};

childProcess.spawnSync = (command, args) => {
  writeFileSync('verification.json', JSON.stringify({
    command, args, staged: readFileSync(args[2], 'utf8'), previous: readFileSync('cached.exe', 'utf8'),
  }));
  switch (process.env.FAUXNIX_TEST_GH) {
    case 'ok': return { status: 0 };
    case 'missing': return { status: null, error: new Error('gh unavailable') };
    default: return { status: 1, stderr: 'verification failed' };
  }
};
syncBuiltinESMExports();
