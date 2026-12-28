import { trace } from './trace.mjs'
import { readFile } from 'node:fs/promises'
import { audit } from './audit.mjs'
import { fetchAudit } from './live.mjs'
const help = 'node cli.mjs --examples | --file snapshot.json | ETH_TX [--trace | --follow ETH_TX ...]'
const read = async (path) => audit(JSON.parse(await readFile(path, 'utf8')))
async function main([cmd, ...args]) {
  if (cmd === '--examples' && !args.length)
    return Promise.all(
      ['reverted', 'processed'].map((f) =>
        read(new URL('./fixtures/' + f + '.json', import.meta.url)),
      ),
    )
  if (cmd === '--file' && args.length === 1) return [await read(args[0])]
  const auto = args.length === 1 && args[0] === '--trace'
  if (auto) args = []
  if (
    !cmd ||
    cmd.startsWith('-') ||
    args.length % 2 ||
    args.some((a, i) => i % 2 === 0 && a !== '--follow')
  )
    throw Error(help)
  let sample = await fetchAudit(
    cmd,
    args.filter((a, i) => i % 2 === 1),
  )
  if (auto) sample = await trace(sample)
  return [{ ...audit(sample, cmd), warnings: sample.warnings }]
}
try {
  const reports = await main(process.argv.slice(2))
  console.log(JSON.stringify(reports, null, 2))
  if (reports.some((r) => r.warnings?.length || r.messages.some((m) => m.outcome === 'UNVERIFIED')))
    process.exitCode = 2
} catch (e) {
  console.error('Could not verify: ' + e.message)
  process.exitCode = 1
}
