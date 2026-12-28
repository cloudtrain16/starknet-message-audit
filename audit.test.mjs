import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { audit } from './audit.mjs'
const load = (name = 'reverted') =>
  JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url)))
const core = (p) => p.receipt.logs.find((l) => l.address.startsWith('0xc662'))
const first = (d) => audit(d).messages[0]
const good = () => load('processed')

test('finality does not imply successful execution and cancellation does not prove refund', () => {
  const m = first(load())
  assert.equal(m.messageHash, '0x59ada9212ebf2bc19591d2ccf0bca462ea2f85d54ec50ee8bd60fc5d7fd5e655')
  assert.equal(m.outcome, 'HANDLER_REVERTED')
  assert.equal(m.l1Gas, 47763)
  assert.match(m.reason, /40000/)
  assert.equal(m.cancellation, 'CANCELED')
  assert.equal(m.events[1].tx, load().followup[1].receipt.transactionHash)
  assert.equal(m.refunded, undefined)
})
test('neighboring finalized handler succeeded', () => {
  const m = first(good())
  assert.equal(m.outcome, 'HANDLER_SUCCEEDED')
  assert.equal(m.cancellation, 'NO_EVIDENCE')
  assert.equal(m.l1Gas, 28443)
})
test('no status is an unknown state even for a final L1 receipt', () => {
  const d = load()
  d.statuses = []
  d.handlers = []
  assert.equal(first(d).outcome, 'UNVERIFIED')
  assert.equal(first(d).cancellation, 'CANCELED')
})
for (const [name, change] of Object.entries({
  network: (d) => (d.ethChain = '0x5'),
  snNetwork: (d) => (d.snChain = '0x1'),
  failed: (d) => (d.origin.receipt.status = '0x0'),
  orphan: (d) => (d.origin.block.hash = d.finalized.hash),
  notFinal: (d) => (d.finalized.number = '0x0'),
  noBlockMembership: (d) => (d.origin.block.transactions = []),
  removed: (d) => (core(d.origin).removed = true),
  wrongTx: (d) => (core(d.origin).transactionHash = d.finalized.hash),
  forgedCore: (d) => (core(d.origin).address = '0x' + '1'.repeat(40)),
  truncated: (d) => (core(d.origin).data = core(d.origin).data.slice(0, -64)),
  offset: (d) => (core(d.origin).data = '0x' + '0'.repeat(64) + core(d.origin).data.slice(66)),
  duplicate: (d) => d.origin.receipt.logs.push(core(d.origin)),
}))
  test('reject bad origin ' + name, () => {
    const d = good()
    change(d)
    assert.throws(() => audit(d))
  })
test('bind the origin to the requested hash', () => {
  const d = good()
  assert.throws(() => audit(d, load().origin.receipt.transactionHash))
})
for (const [name, change] of Object.entries({
  nonce: (h) => (h.transaction.nonce = '0x44'),
  address: (h) => (h.transaction.contract_address = '0x5'),
  sender: (h) => (h.transaction.calldata[0] = '0x7'),
  payload: (h) => h.transaction.calldata.pop(),
  selector: (h) => (h.transaction.entry_point_selector = '0x8'),
  hash: (h) => (h.receipt.message_hash = '0x' + 'a'.repeat(64)),
  type: (h) => (h.receipt.type = 'INVOKE'),
  wrongReceipt: (h) => (h.receipt.transaction_hash = '0xabc'),
  mismatch: (h) => (h.receipt.execution_status = 'REVERTED'),
  missing: (h) => (h.block.transactions = []),
  unfinal: (h) => (h.block.status = 'ACCEPTED_ON_L2'),
  pending: (h) => (h.receipt.finality_status = 'ACCEPTED_ON_L2'),
  wrongBlock: (h) => h.receipt.block_number++,
}))
  test('unverified handler on ' + name, () => {
    const d = good()
    change(d.handlers[0])
    assert.equal(first(d).outcome, 'UNVERIFIED')
  })
test('duplicate RPC entries cannot inflate confidence', () => {
  const d = good()
  d.statuses.push({ ...d.statuses[0] })
  assert.equal(first(d).outcome, 'UNVERIFIED')
})
test('unrelated, invalid or misordered follow-up cannot cancel a transfer', () => {
  for (const change of [
    (p) => (p.receipt.status = '0x0'),
    (p) => (core(p).data = core(p).data.slice(0, -1) + '1'),
    (p) => {
      p.block.number = p.receipt.blockNumber = core(p).blockNumber = '0x1'
    },
  ]) {
    const d = load()
    change(d.followup[1])
    assert.throws(() => audit(d))
  }
})
test('cancellation request alone is never treated as a completed cancellation', () => {
  const d = load()
  d.followup.pop()
  assert.equal(first(d).cancellation, 'CANCEL_STARTED')
})
function batch() {
  const d = load(),
    more = good(),
    l = structuredClone(core(more.origin))
  for (const key of ['blockNumber', 'blockHash', 'transactionHash', 'transactionIndex'])
    l[key] = d.origin.receipt[key]
  l.logIndex = '0x777'
  d.origin.receipt.logs.push(l)
  d.statuses.unshift(...more.statuses)
  d.handlers.push(...more.handlers)
  return d
}
test('batch joins reversed statuses by hash and message contents', () => {
  const d = batch()
  assert.deepEqual(
    audit(d).messages.map((m) => m.outcome),
    ['HANDLER_REVERTED', 'HANDLER_SUCCEEDED'],
  )
  d.handlers.shift()
  assert.deepEqual(
    audit(d).messages.map((m) => m.outcome),
    ['UNVERIFIED', 'HANDLER_SUCCEEDED'],
  )
})
const transfers = (p) => p.receipt.logs.filter((l) => l.topics[0].startsWith('0xddf252'))
test('exact ERC-721 round trip for all ten token IDs even if events are reordered', () => {
  const d = load()
  d.followup.reverse()
  const result = first(d).realms
  assert.equal(result.returnedToDepositor, true)
  assert.deepEqual(result.tokenIds, [
    '1723',
    '2641',
    '2871',
    '3173',
    '3547',
    '3743',
    '4331',
    '4362',
    '4817',
    '5073',
  ])
})
test('actual cancellation proof may exist even without a supplied start receipt', () => {
  const d = load()
  d.followup.shift()
  assert.equal(first(d).cancellation, 'CANCELED')
  assert.equal(first(d).realms.returnedToDepositor, true)
})
test('a request does not prove asset return', () => {
  const d = load()
  d.followup.pop()
  assert.equal(first(d).realms.returnedToDepositor, null)
})
for (const [name, change] of Object.entries({
  wrongOwner: (l) => (l[0].topics[2] = l[0].topics[1]),
  wrongId: (l) => (l[0].topics[3] = l[1].topics[3]),
  wrongCollection: (l) => (l[0].address = '0x' + '1'.repeat(40)),
  removed: (l) => (l[0].removed = true),
  duplicateIndex: (l) => (l[0].logIndex = l[1].logIndex),
  otherReceipt: (l) => (l[0].transactionHash = l[0].blockHash),
}))
  test('no asset return confirmation on ' + name, () => {
    const d = load()
    change(transfers(d.followup[1]))
    assert.equal(first(d).realms.returnedToDepositor, null)
  })
test('missing original escrow transfer forbids asset confirmation', () => {
  const d = load()
  transfers(d.origin)[0].removed = true
  assert.equal(first(d).realms.returnedToDepositor, null)
})
test('two incompatible handler receipts must not resolve as a success', () => {
  const d = good()
  d.handlers.push(structuredClone(d.handlers[0]))
  d.handlers[1].receipt.execution_status = 'REVERTED'
  assert.equal(first(d).outcome, 'UNVERIFIED')
})
