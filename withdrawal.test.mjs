import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { auditWithdrawal, fetchWithdrawal } from './withdrawal.mjs'

const sample = JSON.parse(readFileSync(new URL('./fixtures/withdrawal-419.json', import.meta.url)))
const tx = sample.starknet.receipt.transaction_hash
const l1 = sample.claim.receipt.transactionHash
const hash = '0x90d43a021e7cd14b12813e63eebb7d74cb5dabdab35842bdba075f9211de274a'
const zero = sample.claim.after,
  one = sample.claim.before
const two = '0x' + '0'.repeat(63) + '2'
function alter(change) {
  const copy = structuredClone(sample)
  change(copy)
  return auditWithdrawal(copy, tx)
}
test('Realms #419 has an exact L2 message, L1 consumption and both recipient transfers', () => {
  const row = auditWithdrawal(sample, tx)
  assert.equal(row.messageHash, hash)
  assert.equal(row.outcome, 'TRANSFER_CONFIRMED')
  assert.deepEqual(row.tokenIds, ['1050', '3577'])
  assert.equal(row.ethereumTx, l1)
  assert.equal(row.ethereumBlock, 26643025)
  assert.equal(row.consumedLog, 228)
  assert.deepEqual(row.transfers, [
    { tokenId: '1050', logIndex: 230 },
    { tokenId: '3577', logIndex: 232 },
  ])
  assert.deepEqual(
    alter((d) => d.claim.receipt.logs.reverse()),
    row,
  )
  assert.equal(row.starknetBlock, 19462399)
  assert.equal(row.recipient, '0x782ad0abd502d94e205a407aa8cd0dd024983799')
  assert.equal(row.utc, '2026-12-16T12:56:23.000Z')
})
test('a zero balance alone is unresolved, one remaining message is only available', () => {
  for (const [count, expected] of [
    [zero, 'UNRESOLVED'],
    [one, 'MESSAGE_AVAILABLE'],
    [two, 'UNRESOLVED'],
  ]) {
    const r = alter((d) => {
      delete d.claim
      d.count = count
    })
    assert.equal(r.outcome, expected)
    assert.equal(r.ethereumTx, undefined)
  }
})
test('chains, transaction identity, finality and inclusion must match', () => {
  assert.throws(() => auditWithdrawal(sample, '0x1'))
  for (const change of [
    (d) => (d.ethChain = '0xa'),
    (d) => (d.snChain = '0x1'),
    (d) => (d.count = '0x0'),
    (d) => (d.starknet.receipt.finality_status = 'ACCEPTED_ON_L2'),
    (d) => (d.starknet.receipt.execution_status = 'REVERTED'),
    (d) => (d.starknet.block.status = 'ACCEPTED_ON_L2'),
    (d) => d.starknet.block.block_number--,
    (d) => (d.starknet.block.transactions = []),
    (d) => (d.starknet.block.block_hash = '0x1'),
    (d) => (d.claim.receipt.status = '0x0'),
    (d) => (d.claim.block.transactions = []),
    (d) => (d.claim.receipt.transactionIndex = '0x0'),
    (d) => (d.claim.receipt.blockHash = zero),
    (d) => (d.finalized.number = '0x1'),
    (d) => (d.finalized.hash = '0x2'),
    (d) => (d.claim.block.timestamp = '0x0'),
    (d) => (d.claim.before = zero),
    (d) => (d.claim.after = one),
    (d) => (d.count = one),
  ])
    assert.throws(() => alter(change), undefined, change.toString())
})
test('require the bridge event, one routed message and the exact encoded payload', () => {
  for (const change of [
    (d) => d.starknet.receipt.events.splice(7, 1),
    (d) => (d.starknet.receipt.events[7].keys[1] = '0x1'),
    (d) => d.starknet.receipt.messages_sent.push(d.starknet.receipt.messages_sent[0]),
    (d) => (d.starknet.receipt.messages_sent[0].to_address = '0x2'),
    (d) => d.starknet.receipt.messages_sent[0].payload.pop(),
    (d) => (d.starknet.receipt.messages_sent[0].payload[2] = '0x1'),
    (d) => (d.claim.receipt.logs[0].address = '0x1'),
    (d) => (d.claim.receipt.logs[0].topics[1] = zero),
    (d) => (d.claim.receipt.logs[0].topics[2] = zero),
    (d) => (d.claim.receipt.logs[0].data += '00'),
    (d) => (d.claim.receipt.logs[0].removed = true),
    (d) => (d.claim.receipt.logs[0].blockHash = zero),
    (d) => (d.claim.receipt.logs[0].transactionHash = zero),
    (d) => d.claim.receipt.logs.push(d.claim.receipt.logs[0]),
  ])
    assert.throws(() => alter(change), undefined, change.toString())
})
test('consumption is insufficient if an NFT is missing, duplicated, removed, or misdirected', () => {
  for (const change of [
    (d) => d.claim.receipt.logs.splice(4, 1),
    (d) => (d.claim.receipt.logs[2].removed = true),
    (d) => (d.claim.receipt.logs[2].logIndex = '0xffffffffffffffff'),
    (d) => (d.claim.receipt.logs[2].logIndex = '0x0e6'),
    (d) => (d.claim.receipt.logs[2].topics[2] = one),
    (d) => (d.claim.receipt.logs[2].topics[1] = zero),
    (d) => (d.claim.receipt.logs[2].address = d.claim.receipt.logs[0].address),
    (d) => (d.claim.receipt.logs[2].transactionHash = zero),
    (d) => (d.claim.receipt.logs[2].topics[3] = d.claim.receipt.logs[4].topics[3]),
    (d) => (d.claim.receipt.logs[2].logIndex = d.claim.receipt.logs[4].logIndex),
    (d) => (d.claim.receipt.logs[2].logIndex = d.claim.receipt.logs[0].logIndex),
  ])
    assert.notEqual(alter(change).outcome, 'TRANSFER_CONFIRMED', change.toString())
})
function readers(mod = {}) {
  const calls = []
  const eth = async (m, params = []) => {
    calls.push(m)
    const r = sample.claim
    if (m in mod) return mod[m](params)
    if (m === 'eth_chainId') return sample.ethChain
    if (m === 'eth_call') {
      assert.equal(params[0].data, '0xa46efaf3' + hash.slice(2))
      return BigInt(params[1]) < BigInt(r.block.number) ? one : zero
    }
    if (m === 'eth_getBlockByNumber') return params[0] === 'finalized' ? sample.finalized : r.block
    if (m === 'eth_getLogs') {
      assert.equal(params[0].fromBlock, r.block.number)
      assert.equal(params[0].toBlock, r.block.number)
      assert.deepEqual(params[0].topics, r.receipt.logs[0].topics)
      return [r.receipt.logs[0]]
    }
    if (m === 'eth_getTransactionReceipt') {
      assert.equal(params[0], l1)
      return r.receipt
    }
    throw Error('unexpected method ' + m)
  }
  const sn = async (m) =>
    ({
      starknet_chainId: sample.snChain,
      starknet_getTransactionReceipt: sample.starknet.receipt,
      starknet_getBlockWithTxHashes: sample.starknet.block,
    })[m]
  return { eth, sn, calls }
}
test('bounded historical search returns the same proof as supplying a known L1 transaction', async () => {
  for (const opts of [{ seenAt: 26642000 }, { claim: l1 }]) {
    const x = readers()
    const result = await fetchWithdrawal(tx, { ...x, ...opts })
    assert.equal(result.outcome, 'TRANSFER_CONFIRMED')
    assert.ok(x.calls.filter((c) => c === 'eth_call').length <= 28)
    assert.equal(x.calls.filter((c) => c === 'eth_getLogs').length, opts.claim ? 0 : 1)
  }
})
test('zero with no historical observation never triggers a scan or suggests retrying a claim', async () => {
  const x = readers()
  assert.equal((await fetchWithdrawal(tx, x)).outcome, 'UNRESOLVED')
  assert.equal(x.calls.filter((c) => c === 'eth_getLogs').length, 0)
})
test('invalid range, unavailable history, conflicting logs or no exact match fails closed', async () => {
  for (const flags of [
    { seenAt: 26644000 },
    { seenAt: 0 },
    { seenAt: 26741137 },
    { seenAt: 26642000, claim: l1 },
    { seenAt: 26642000, eth_getLogs: () => [] },
    {
      seenAt: 26642000,
      eth_getLogs: () => [sample.claim.receipt.logs[0], sample.claim.receipt.logs[0]],
    },
    {
      seenAt: 26642000,
      eth_call: () => {
        throw new Error('archive unavailable')
      },
    },
    {
      claim: l1,
      eth_getTransactionReceipt: () => ({ ...sample.claim.receipt, transactionHash: one }),
    },
  ])
    await assert.rejects(fetchWithdrawal(tx, { ...readers(flags), ...flags }))
})

test('CLI reports the offline case and rejects malformed, mixed, or repeated flags', () => {
  const run = (...args) =>
    spawnSync(process.execPath, ['withdraw.mjs', ...args], {
      cwd: new URL('.', import.meta.url),
      encoding: 'utf8',
      env: { ...process.env, ETH_RPC: 'http://127.0.0.1:1', STARKNET_RPC: 'http://127.0.0.1:1' },
    })
  const demo = run('--example')
  assert.equal(demo.status, 0, demo.stderr)
  assert.deepEqual(JSON.parse(demo.stdout), auditWithdrawal(sample, tx))
  for (const args of [
    [],
    ['--example', tx],
    [tx, '--seen-at', '2e5'],
    [tx, '--seen-at', '0'],
    [tx, '--seen-at', '3', '--claim', l1],
    [tx, '--claim', l1, '--claim', l1],
    [tx, '--claim', '0x1'],
    ['oops'],
  ]) {
    const invalid = run(...args)
    assert.equal(invalid.status, 2)
    assert.equal(invalid.stdout, '')
    assert.equal(JSON.parse(invalid.stderr).outcome, 'INDETERMINATE')
    assert.doesNotMatch(invalid.stderr, /No usable response/)
  }
})
