import { readFileSync } from 'node:fs'
import { auditWithdrawal, fetchWithdrawal } from './withdrawal.mjs'

async function run(args) {
  if (args.length === 1 && args[0] === '--example') {
    const d = JSON.parse(readFileSync(new URL('./fixtures/withdrawal-419.json', import.meta.url)))
    return auditWithdrawal(d, d.starknet.receipt.transaction_hash)
  }
  const [tx, option, value] = args
  if (args.length === 1) return fetchWithdrawal(tx)
  if (args.length === 3) {
    if (option === '--claim') return fetchWithdrawal(tx, { claim: value })
    if (
      option === '--seen-at' &&
      /^[1-9][0-9]*$/.test(value) &&
      Number.isSafeInteger(Number(value))
    )
      return fetchWithdrawal(tx, { seenAt: Number(value) })
  }
  throw Error(
    'Usage: node withdraw.mjs --example | STARKNET_TX [--seen-at ETH_BLOCK | --claim ETH_TX]',
  )
}
try {
  console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2))
} catch (e) {
  console.error(JSON.stringify({ outcome: 'INDETERMINATE', error: e.message }))
  process.exitCode = 2
}
