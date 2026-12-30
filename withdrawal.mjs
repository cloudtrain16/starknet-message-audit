import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { coreAddress, isTx } from './audit.mjs'
import { BRIDGE, DESTINATION, transferLogs } from './realms.mjs'
import { ethereum, ethereumReader, rpcPool } from './live.mjs'

const sig = (name) => '0x' + bytesToHex(keccak_256(new TextEncoder().encode(name)))
const CONSUMED = sig('ConsumedMessageToL1(uint256,address,uint256[])')
const COUNT = sig('l2ToL1Messages(bytes32)').slice(0, 10)
const EVENT = 0x1682ccdc90fbee2d6cc3e930539cb4ca29390a438db1c2e4c7d493e01a61abbn
const word = (n) => BigInt(n).toString(16).padStart(64, '0')
const hex = (n) => '0x' + n.toString(16)
const topics = [CONSUMED, '0x' + word(DESTINATION), '0x' + word(BRIDGE)]
function need(test, message) {
  if (!test) throw Error(message)
}
function felt(s) {
  need(typeof s === 'string' && /^0x[0-9a-f]{1,64}$/i.test(s), 'Malformed Starknet field')
  const n = BigInt(s)
  need(n < (1n << 251n) + 17n * (1n << 192n) + 1n, 'Invalid field element')
  return n
}
function number(s) {
  need(
    typeof s === 'string' &&
      /^0x(0|[1-9a-f][0-9a-f]*)$/i.test(s) &&
      Number.isSafeInteger(Number(s)),
    'Invalid Ethereum quantity',
  )
  return Number(s)
}
function balance(s) {
  need(isTx(s), 'Missing message count')
  return BigInt(s)
}
function origin(d, expected) {
  need(d.snChain === '0x534e5f4d41494e' && d.ethChain === '0x1', 'Both mainnets required')
  const { receipt: r, block: b } = d.starknet
  need(
    felt(expected) > 0n &&
      felt(r.transaction_hash) === felt(expected) &&
      r.execution_status === 'SUCCEEDED' &&
      r.finality_status === 'ACCEPTED_ON_L1' &&
      b.status === 'ACCEPTED_ON_L1' &&
      Number.isSafeInteger(b.block_number) &&
      b.block_number >= 0 &&
      r.block_number === b.block_number &&
      felt(b.block_hash) > 0n &&
      felt(b.block_hash) === felt(r.block_hash) &&
      b.transactions.filter((x) => felt(x) === felt(expected)).length === 1,
    'Unverified Starknet inclusion',
  )
  const routed = r.messages_sent.filter(
    (m) => felt(m.from_address) === DESTINATION && felt(m.to_address) === BRIDGE,
  )
  need(routed.length === 1, 'Expected one Realms withdrawal')
  const payload = routed[0].payload.map(felt)
  const [lo, hi, owner, l2owner, count, ...limbs] = payload
  need(
    lo < 1n << 128n &&
      hi < 1n << 128n &&
      owner > 0n &&
      owner < 1n << 160n &&
      l2owner > 0n &&
      count > 0n &&
      count * 2n === BigInt(limbs.length) &&
      limbs.every((n) => n < 1n << 128n),
    'Invalid withdrawal payload',
  )
  const ids = new Set()
  for (let i = 0; i < limbs.length; i += 2) ids.add((limbs[i] + (limbs[i + 1] << 128n)).toString())
  need(BigInt(ids.size) === count, 'Duplicate asset')
  const events = r.events.filter(
    (e) =>
      felt(e.from_address) === DESTINATION &&
      e.keys.length === 4 &&
      felt(e.keys[0]) === EVENT &&
      felt(e.keys[1]) === lo &&
      felt(e.keys[2]) === hi &&
      Number.isSafeInteger(b.timestamp) &&
      felt(e.keys[3]) === BigInt(b.timestamp) &&
      e.data.length === payload.length &&
      e.data.every((x, i) => felt(x) === payload[i]),
  )
  need(events.length === 1, 'Missing or ambiguous withdrawal event')
  const encoded = [payload.length, ...payload].map(word).join('')
  const preimage = word(DESTINATION) + word(BRIDGE) + encoded
  const messageHash = '0x' + bytesToHex(keccak_256(hexToBytes(preimage)))
  return {
    owner,
    ids,
    body: '0x' + word(32) + encoded,
    summary: {
      starknetTx: hex(felt(expected)),
      starknetBlock: b.block_number,
      messageHash,
      recipient: '0x' + word(owner).slice(-40),
      tokenIds: [...ids],
    },
  }
}
function exact(log, body) {
  return (
    log.address?.toLowerCase() === coreAddress &&
    log.removed === false &&
    log.topics?.length === 3 &&
    topics.every((v, i) => log.topics[i]?.toLowerCase() === v) &&
    log.data?.toLowerCase() === body
  )
}
export function auditWithdrawal(d, expected) {
  const { summary, ids, owner, body } = origin(d, expected)
  const count = balance(d.count)
  const height = number(d.finalized.number)
  need(isTx(d.finalized.hash), 'Missing finalized header')
  const base = { ...summary, finalizedHeight: height, messageCount: count.toString() }
  // Zero can mean previously consumed OR a message that has not arrived yet.
  if (!d.claim) return { ...base, outcome: count === 1n ? 'MESSAGE_AVAILABLE' : 'UNRESOLVED' }
  const { receipt: r, block: b, before, after } = d.claim
  const n = number(b.number),
    time = number(b.timestamp)
  need(count === 0n && balance(before) === 1n && balance(after) === 0n, 'Missing 1 to 0 transition')
  need(
    n > 0 &&
      n <= height &&
      time >= d.starknet.block.timestamp &&
      (n !== height || b.hash === d.finalized.hash) &&
      isTx(b.hash) &&
      b.hash === r.blockHash &&
      number(r.blockNumber) === n &&
      number(r.status) === 1 &&
      isTx(r.transactionHash) &&
      b.transactions[number(r.transactionIndex)] === r.transactionHash,
    'Unverified Ethereum inclusion',
  )
  const logs = r.logs.filter((e) => exact(e, body))
  need(logs.length === 1, 'Missing or ambiguous Core consumption')
  const [log] = logs
  need(
    log.transactionHash === r.transactionHash &&
      log.blockHash === r.blockHash &&
      number(log.blockNumber) === n &&
      log.transactionIndex === r.transactionIndex,
    'Inconsistent Core event',
  )
  const consumedLog = number(log.logIndex)
  const transfers = transferLogs(d.claim, BRIDGE, owner, ids, BigInt(consumedLog))
  return {
    ...base,
    ethereumTx: r.transactionHash,
    ethereumBlock: n,
    utc: new Date(time * 1000).toISOString(),
    consumedLog,
    transfers: transfers || null,
    outcome: transfers ? 'TRANSFER_CONFIRMED' : 'CONSUMED_REVIEW_TRANSFERS',
  }
}

export async function fetchWithdrawal(
  tx,
  {
    eth = ethereumReader(),
    sn = rpcPool([process.env.STARKNET_RPC || 'https://starknet-rpc.publicnode.com']),
    seenAt,
    claim,
  } = {},
) {
  need(
    felt(tx) > 0n && !(seenAt !== undefined && claim !== undefined),
    'Provide only one lookup hint',
  )
  if (claim !== undefined) need(isTx(claim), 'Invalid claim transaction')
  const [snChain, ethChain, receipt, head] = await Promise.all([
    sn('starknet_chainId', []),
    eth('eth_chainId', []),
    sn('starknet_getTransactionReceipt', [tx]),
    eth('eth_getBlockByNumber', ['finalized', false]),
  ])
  need(
    Number.isSafeInteger(receipt.block_number) && receipt.block_number >= 0,
    'Missing receipt height',
  )
  const block = await sn('starknet_getBlockWithTxHashes', [{ block_number: receipt.block_number }])
  const finalized = { number: head.number, hash: head.hash }
  const d = { snChain, ethChain, starknet: { receipt, block }, finalized }
  const { body, summary } = origin(d, tx)
  const read = (n) =>
    eth('eth_call', [{ to: coreAddress, data: COUNT + summary.messageHash.slice(2) }, hex(n)])
  const hi = number(head.number)
  d.count = await read(hi)
  let target
  if (seenAt !== undefined) {
    need(
      Number.isSafeInteger(seenAt) &&
        seenAt > 0 &&
        seenAt < hi &&
        balance(await read(seenAt)) === 1n,
      'Start at a finalized Ethereum block with one pending message',
    )
    if (balance(d.count) === 0n) {
      let left = seenAt,
        right = hi
      // Search supplies a candidate only. Always verify its receipt and the state change.
      while (right - left > 1) {
        const mid = left + Math.floor((right - left) / 2)
        const v = balance(await read(mid))
        need(v <= 1n, 'Ambiguous multiplicity')
        if (v === 1n) left = mid
        else right = mid
      }
      target = right
      const events = await eth('eth_getLogs', [
        { address: coreAddress, fromBlock: hex(right), toBlock: hex(right), topics },
      ])
      const found = events.filter((e) => exact(e, body))
      need(
        found.length === 1 && isTx(found[0].transactionHash),
        'No unique consumption in candidate block',
      )
      claim = found[0].transactionHash
    }
  }
  if (claim !== undefined) {
    d.claim = await ethereum(claim, eth)
    const n = number(d.claim.block.number)
    need(
      n > 0 && n <= hi && (target === undefined || n === target),
      'Unexpected consumption height',
    )
    ;[d.claim.before, d.claim.after] = await Promise.all([read(n - 1), read(n)])
  }
  return auditWithdrawal(d, tx)
}
