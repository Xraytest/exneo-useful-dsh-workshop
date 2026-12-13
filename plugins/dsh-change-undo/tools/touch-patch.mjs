/**
 * Rewrite the profile patch's reload marker so the running profile recomposes.
 *
 * The marker is one comment line; keeping a single line instead of appending a
 * new one each deploy keeps cordis.patch.yml readable.
 *
 * Usage: node tools/touch-patch.mjs <path-to-cordis.patch.yml>
 */
import { readFileSync, writeFileSync } from 'node:fs'

const target = process.argv[2]
if (typeof target !== 'string' || target === '') {
  console.error('usage: node tools/touch-patch.mjs <cordis.patch.yml>')
  process.exit(2)
}
const marker = '# change-undo-reload: ' + new Date().toISOString()
const text = readFileSync(target, 'utf8')
const lines = text.split(/\r?\n/)
const kept = lines.filter((line) => !line.startsWith('# change-undo-reload:') && !line.startsWith('# touch 2026-12-11T'))
while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
kept.push(marker, '')
writeFileSync(target, kept.join('\n'), 'utf8')
console.log('patched ' + target + ' -> ' + marker)
