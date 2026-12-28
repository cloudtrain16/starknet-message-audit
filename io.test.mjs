import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fetchAudit, rpcPool } from './live.mjs'
import { audit } from './audit.mjs'
const d = JSON.parse(readFileSync(new URL('./fixtures/reverted.json', import.meta.url)))
const tx = d.origin.receipt.transactionHash,
  follows = d.followup.map((f) => f.receipt.transactionHash)
const fixtures = {
  eth_chainId: d.ethChain,
  starknet_chainId: d.snChain,
  starknet_getMessagesStatus: d.statuses,
  starknet_getTransactionByHash: d.handlers[0].transaction,
  starknet_getTransactionReceipt: d.handlers[0].receipt,
  starknet_getBlockWithTxHashes: d.handlers[0].block,
}
const records = [d.origin, ...d.followup]
async function rpc(method, [key] = []) {
  if (method === 'eth_getBlockByNumber')
    return key === 'finalized' ? d.finalized : records.find((f) => f.block.number === key)?.block
  if (method === 'eth_getTransactionReceipt')
    return records.find((f) => f.receipt.transactionHash === key)?.receipt
  return fixtures[method]
}
test('read through both RPC interfaces and audit receipt evidence', async () => {
  const report = audit(await fetchAudit(tx, follows, rpc, rpc), tx)
  assert.equal(report.messages[0].realms.returnedToDepositor, true)
})
test('unavailable Starknet receipt cannot become success', async () => {
  const sn = async (m, p) => {
    if (m === 'starknet_getTransactionReceipt') throw Error('unavailable')
    return rpc(m, p)
  }
  const sample = await fetchAudit(tx, follows, rpc, sn)
  assert.equal(audit(sample).messages[0].outcome, 'UNVERIFIED')
  assert.ok(sample.warnings.length)
})
test('cannot substitute a different follow-up by hash', async () => {
  await assert.rejects(
    fetchAudit(
      tx,
      ['0x' + '3'.repeat(64)],
      (m, p) => (m === 'eth_getTransactionReceipt' && p[0] !== tx ? d.followup[1].receipt : rpc(m, p)),
      rpc,
    ),
  )
})
test('null history at one RPC tries the next provider', async () => {
  let calls = 0
  const get = rpcPool(['one', 'two'], async (url, { body }) => {
    calls++
    return Response.json({
      id: JSON.parse(body).id,
      jsonrpc: '2.0',
      result: url === 'one' ? null : '0x1',
    })
  })
  assert.equal(await get('eth_chainId', []), '0x1')
  assert.equal(calls, 2)
})
test('invalid RPC response is not a substitute for missing data', async () => {
  const get = rpcPool(['one'], async () => Response.json({ jsonrpc: '2.0', id: -1, result: true }))
  await assert.rejects(get('eth_chainId', []))
})
test('offline CLI runs both mainnet fixtures', () => {
  const p = spawnSync(process.execPath, ['cli.mjs', '--examples'], { encoding: 'utf8' })
  assert.equal(p.status, 0, p.stderr)
  assert.deepEqual(
    JSON.parse(p.stdout).map((r) => r.messages[0].outcome),
    ['HANDLER_REVERTED', 'HANDLER_SUCCEEDED'],
  )
})
import { trace } from './trace.mjs'
function archive(mode = 'canceled') {
  const [request, complete] = d.followup
  const expected = mode === 'started' ? request : complete
  return async (method, args) => {
    if (method === 'eth_call') {
      const [{ data }, height] = args
      assert.equal(data.slice(10), d.handlers[0].receipt.message_hash.slice(2))
      const started = BigInt(height) >= BigInt(request.block.number)
      const canceled = BigInt(height) >= BigInt(complete.block.number) && mode !== 'started'
      if (data.startsWith('0x9be446bf')) return '0x' + (started ? '1' : '0').padStart(64, '0')
      assert.ok(data.startsWith('0x77c7d7a9'))
      return '0x' + (canceled ? '0' : 'f').padStart(64, '0')
    }
    if (method === 'eth_getLogs') {
      assert.equal(args[0].fromBlock, expected.block.number)
      assert.equal(args[0].toBlock, expected.block.number)
      return expected.receipt.logs.filter((l) => l.address.startsWith('0xc662'))
    }
    return rpc(method, args)
  }
}
test('trace identifies the single cancellation block and rechecks the receipt', async () => {
  const sample = await trace({ ...d, followup: [] }, archive())
  const m = audit(sample).messages[0]
  assert.equal(m.cancellation, 'CANCELED')
  assert.equal(m.realms.returnedToDepositor, true)
})
test('trace identifies an outstanding request separately', async () => {
  const sample = await trace({ ...d, followup: [] }, archive('started'))
  const m = audit(sample).messages[0]
  assert.equal(m.cancellation, 'CANCEL_STARTED')
  assert.equal(m.realms.returnedToDepositor, null)
})
test('archive gaps cannot be interpreted as cancellation', async () => {
  const sample = await trace({ ...d, followup: [] }, async () => {
    throw Error('no history')
  })
  assert.ok(sample.warnings.length)
  assert.equal(audit(sample).messages[0].cancellation, 'NO_EVIDENCE')
})
test('a contract counter with no matching log is inconclusive', async () => {
  const sample = await trace({ ...d, followup: [] }, (m, p) =>
    m === 'eth_getLogs' ? [] : archive()(m, p),
  )
  assert.ok(sample.warnings.length)
  assert.equal(audit(sample).messages[0].cancellation, 'NO_EVIDENCE')
})
test('historical re-estimation pins block and only queries fees', async () => {
  const { estimate } = await import('./estimates.mjs')
  const sizes = []
  const results = await estimate(async (url, { body }) => {
    const r = JSON.parse(body)
    assert.equal(r.method, 'starknet_estimateMessageFee')
    assert.equal(r.params[1].block_number, 5352979)
    const count = Number(r.params[0].payload[4])
    assert.equal(r.params[0].payload.length, 5 + 2 * count)
    sizes.push(count)
    const result =
      count > 7
        ? {
            error: {
              code: 40,
              data: {
                revert_error:
                  'Insufficient max L1Gas: max amount: 40000, actual used: ' +
                  (count === 8 ? '42243' : '47763') +
                  '.',
              },
            },
          }
        : { result: { l1_gas_consumed: count === 7 ? '0x9b39' : '0x59bb' } }
    return Response.json({ id: r.id, jsonrpc: '2.0', ...result })
  })
  assert.deepEqual(sizes, [1, 7, 8, 10])
  assert.deepEqual(
    results.map((r) => r.l1Gas),
    [22971, 39737, 42243, 47763],
  )
})
test('a provider error is not the historical gas limit', async () => {
  const { estimate } = await import('./estimates.mjs')
  await assert.rejects(
    estimate(async () =>
      Response.json({
        id: 1,
        jsonrpc: '2.0',
        error: { code: 40, data: { revert_error: 'Other failure' } },
      }),
    ),
  )
})
