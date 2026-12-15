import esbuild from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tokengauge-test-'));
const outfile = path.join(tempDir, 'adapters.test.cjs');
const entryPoint = path.join(projectRoot, 'test', 'adapters.test.ts');
const stubPath = path.join(projectRoot, 'test', 'vscode-stub.ts');

let exitCode = 1;
try {
  await esbuild.build({
    absWorkingDir: projectRoot,
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile,
    alias: { vscode: stubPath },
    logLevel: 'warning',
  });

  exitCode = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', outfile], { stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

process.exitCode = exitCode;
