import * as esbuild from 'esbuild'

const watch = process.argv.includes('--watch')

const context = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'out/extension.js',
  // The extension runs in VSCode's Node process; 'vscode' is provided by the editor at runtime.
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
})

if (watch) {
  await context.watch()
  console.log('esbuild: watching src/')
} else {
  await context.rebuild()
  await context.dispose()
}
