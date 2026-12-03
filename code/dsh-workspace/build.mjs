import { build } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
const css = await readFile(new URL('./workspace/style.css', import.meta.url), 'utf8')
const result = await build({
  entryPoints: ['workspace/client.jsx'],
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  external: ['react', 'react-dom'],
  write: false,
  minify: true,
  target: 'es2022',
  legalComments: 'none',
})
const output =
  'window.__ModuleLoader__.load({id:"library-research-workspace",meta(){return {stylesheets:{"style.css":{text:()=>' +
  JSON.stringify(css) +
  '}}}},factory(require){const module={exports:{}}; const exports=module.exports;\n' +
  result.outputFiles[0].text +
  '\nreturn module.exports;}});\n'
await writeFile(new URL('./workspace/client.js', import.meta.url), output)
