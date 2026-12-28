import { audit, coreAddress, cancellationTopics, findEvent, isTx } from './audit.mjs'
import { ethereumReader, ethereum } from './live.mjs'
const hex = (n) => '0x' + n.toString(16)
const method = { pending: '77c7d7a9', requested: '9be446bf' }

async function locate(eth, messageHash, lo, hi) {
  async function read(selector, height) {
    const query = { to: coreAddress, data: '0x' + selector + messageHash.slice(2) }
    const value = await eth('eth_call', [query, hex(height)])
    if (!isTx(value)) throw Error('Missing contract state')
    return BigInt(value)
  }
  // A zero pending value might also mean consumption. Only a matching Core event counts.
  const completed = (await read(method.pending, hi)) === 0n
  if (!completed && (await read(method.requested, hi)) === 0n) return
  const changed = async (h) =>
    completed ? (await read(method.pending, h)) === 0n : (await read(method.requested, h)) !== 0n
  if (await changed(lo)) throw Error('Missing original state')
  while (hi - lo > 1n) {
    const middle = (lo + hi) / 2n
    if (await changed(middle)) hi = middle
    else lo = middle
  }
  const logs = await eth('eth_getLogs', [
    { address: coreAddress, topics: [cancellationTopics], fromBlock: hex(hi), toBlock: hex(hi) },
  ])
  const tx = findEvent(logs, messageHash, completed)
  if (!isTx(tx)) throw Error('Could not confirm cancellation event')
  const pair = await ethereum(tx, eth)
  if (BigInt(pair.block.number) !== hi) throw Error('Unexpected follow-up block')
  return pair
}

export async function trace(sample, eth = ethereumReader()) {
  const report = audit(sample)
  const output = { ...sample, followup: [...sample.followup], warnings: [...(sample.warnings ?? [])] }
  for (const m of report.messages) {
    if (m.outcome !== 'HANDLER_REVERTED' || m.cancellation !== 'NO_EVIDENCE') continue
    try {
      const pair = await locate(
        eth,
        m.messageHash,
        BigInt(report.ethereumBlock),
        BigInt(report.finalizedHeight),
      )
      if (
        !pair ||
        output.followup.some((p) => p.receipt.transactionHash === pair.receipt.transactionHash)
      )
        continue
      const candidate = { ...output, followup: [...output.followup, pair] }
      const checked = audit(candidate).messages.find((x) => x.messageHash === m.messageHash)
      if (checked.cancellation === 'NO_EVIDENCE') throw Error('No exact match')
      output.followup.push(pair)
    } catch {
      output.warnings.push(
        'Could not verify the cancellation history for ' +
          m.messageHash +
          '. Supply a receipt hash with --follow.',
      )
    }
  }
  return output
}
