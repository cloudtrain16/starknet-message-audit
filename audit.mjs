import { realms } from './realms.mjs'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

const CORE = '0xc662c410c0ecf747543f5ba90660f6abebd9c8c4'
const digest = (bytes) => '0x' + bytesToHex(keccak_256(bytes))
const signature = (name) => digest(new TextEncoder().encode(name))
const send = signature('LogMessageToL2(address,uint256,uint256,uint256[],uint256,uint256)')
const start = signature('MessageToL2CancellationStarted(address,uint256,uint256,uint256[],uint256)')
const end = signature('MessageToL2Canceled(address,uint256,uint256,uint256[],uint256)')
const isHex = (v, n) => typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v) && v.length === n + 2
export const isTx = (v) => isHex(v, 64)
function requireThat(test, reason) {
  if (!test) throw new Error(reason)
}
function uint(v) {
  requireThat(typeof v === 'string' && /^0x[0-9a-f]{1,64}$/i.test(v), 'Invalid hex value')
  return BigInt(v)
}
function felt(v) {
  const n = uint(v)
  requireThat(n < (1n << 251n) + 17n * (1n << 192n) + 1n, 'Invalid Starknet field element')
  return n
}
const hex = (n) => '0x' + n.toString(16)
const eq = (a, b) => uint(a) === uint(b)
const word = (n) => n.toString(16).padStart(64, '0')
function decode(log) {
  const { topics, data } = log
  requireThat(topics.length === 4 && topics.every((t) => isHex(t, 64)), 'Malformed event topics')
  const [kind, from, to, selector] = topics.map((t) => t.toLowerCase())
  const sender = uint(from),
    destination = felt(to),
    entry = felt(selector)
  requireThat(sender < 1n << 160n, 'Invalid Ethereum address')
  requireThat(
    typeof data === 'string' && /^0x[0-9a-f]+$/i.test(data) && (data.length - 2) % 64 === 0,
    'Malformed event data',
  )
  const parts = data
    .slice(2)
    .match(/.{64}/g)
    .map((w) => uint('0x' + w))
  const pos = kind === send ? 3 : 2
  requireThat(
    parts.length > pos &&
      parts[0] === BigInt(pos * 32) &&
      parts[pos] === BigInt(parts.length - pos - 1),
    'Invalid ABI array',
  )
  const nonce = parts[1],
    payload = parts.slice(pos + 1)
  for (const n of [nonce, ...payload]) felt(hex(n))
  // Solidity StarknetMessaging.l1ToL2MsgHash uses full 32-byte values, without the fee.
  const encoded = [sender, destination, nonce, entry, parts[pos], ...payload].map(word).join('')
  return {
    kind,
    sender,
    destination,
    entry,
    nonce,
    payload,
    messageHash: digest(hexToBytes(encoded)),
    tx: log.transactionHash,
    at: [log.blockNumber, log.transactionIndex, log.logIndex].map(uint),
  }
}

function l1(pair, finalized, requested, kinds) {
  const { receipt: r, block: b } = pair
  requireThat(
    isTx(requested) &&
      isTx(r.transactionHash) &&
      requested.toLowerCase() === r.transactionHash.toLowerCase(),
    'Ethereum transaction mismatch',
  )
  requireThat(
    uint(r.status) === 1n &&
      isTx(r.blockHash) &&
      r.blockHash === b.hash &&
      eq(b.number, r.blockNumber),
    'Ethereum receipt failed or block mismatch',
  )
  requireThat(
    uint(b.number) <= uint(finalized.number) &&
      (!eq(b.number, finalized.number) || b.hash === finalized.hash),
    'Ethereum block is not finalized',
  )
  requireThat(
    b.transactions[uint(r.transactionIndex)] === r.transactionHash,
    'Ethereum transaction missing from block',
  )
  const seen = new Set(),
    events = []
  for (const log of r.logs) {
    if (log.address.toLowerCase() !== CORE || !kinds.includes(log.topics[0]?.toLowerCase())) continue
    requireThat(
      log.removed === false &&
        log.blockHash === b.hash &&
        eq(log.blockNumber, b.number) &&
        log.transactionHash === r.transactionHash &&
        eq(log.transactionIndex, r.transactionIndex),
      'Removed or inconsistent event',
    )
    const index = uint(log.logIndex)
    requireThat(!seen.has(index), 'Duplicate log index')
    seen.add(index)
    events.push(decode(log))
  }
  requireThat(events.length > 0, 'No applicable Starknet Core event')
  return events
}

function compare(a, b) {
  for (let i = 0; i < a.at.length; i++) {
    if (a.at[i] !== b.at[i]) return a.at[i] < b.at[i] ? -1 : 1
  }
  return 0
}

function handlerMatches(m, { transaction: t, receipt: r, block: b }, statuses) {
  try {
    const key = t.transaction_hash
    const matches = statuses.filter((s) => eq(s.transaction_hash, key))
    if (matches.length !== 1) return false
    const [s] = matches
    if (
      t.type !== 'L1_HANDLER' ||
      r.type !== 'L1_HANDLER' ||
      !eq(key, r.transaction_hash) ||
      !isTx(r.message_hash) ||
      r.message_hash.toLowerCase() !== m.messageHash
    )
      return false
    if (
      ![s.finality_status, r.finality_status, b.status].every((v) => v === 'ACCEPTED_ON_L1') ||
      !['SUCCEEDED', 'REVERTED'].includes(r.execution_status) ||
      s.execution_status !== r.execution_status ||
      !Number.isSafeInteger(r.block_number) ||
      r.block_number < 0 ||
      b.block_number !== r.block_number ||
      !eq(r.block_hash, b.block_hash) ||
      !b.transactions.some((tx) => eq(tx, key))
    )
      return false
    const calldata = [m.sender, ...m.payload]
    return (
      felt(t.nonce) === m.nonce &&
      felt(t.contract_address) === m.destination &&
      felt(t.entry_point_selector) === m.entry &&
      Array.isArray(t.calldata) &&
      t.calldata.length === calldata.length &&
      calldata.every((v, i) => v === felt(t.calldata[i]))
    )
  } catch {
    return false
  }
}

export function audit(d, requested = d.origin.receipt.transactionHash) {
  requireThat(
    uint(d.ethChain) === 1n && uint(d.snChain) === 0x534e5f4d41494en,
    'Expected Ethereum and Starknet mainnet',
  )
  requireThat(isTx(d.finalized.hash), 'Invalid finalized header')
  const origins = l1(d.origin, d.finalized, requested, [send]).sort(compare)
  const hashes = new Set(origins.map((o) => o.messageHash))
  requireThat(hashes.size === origins.length, 'Duplicate message identity')
  const actions = []
  for (const pair of d.followup ?? []) {
    const relevant = l1(pair, d.finalized, pair.receipt.transactionHash, [start, end]).filter((e) =>
      hashes.has(e.messageHash),
    )
    requireThat(relevant.length, 'Unrelated cancellation')
    actions.push(...relevant)
  }
  const messages = origins.map((m) => {
    const steps = actions.filter((e) => e.messageHash === m.messageHash).sort(compare)
    const events = []
    let previous = m,
      cancellation = 'NO_EVIDENCE'
    for (const step of steps) {
      requireThat(
        compare(previous, step) < 0 && previous.kind !== end && previous.tx !== step.tx,
        'Contradictory cancellation sequence',
      )
      previous = step
      cancellation = step.kind === end ? 'CANCELED' : 'CANCEL_STARTED'
      events.push({ kind: cancellation, tx: step.tx, block: Number(step.at[0]) })
    }
    const report = {
      logIndex: Number(m.at[2]),
      messageHash: m.messageHash,
      nonce: hex(m.nonce),
      sender: hex(m.sender),
      destination: hex(m.destination),
      outcome: 'UNVERIFIED',
      cancellation,
      events,
    }
    const canceled =
      cancellation === 'CANCELED' && d.followup.find((p) => p.receipt.transactionHash === previous.tx)
    report.realms = realms(m, d.origin, canceled)
    const hits = d.handlers
      .filter((h) => handlerMatches(m, h, d.statuses))
      .filter((h) => {
        const key = h.transaction.transaction_hash
        return (
          d.handlers.filter((other) => {
            try {
              return eq(key, other.transaction.transaction_hash)
            } catch {
              return false
            }
          }).length === 1
        )
      })
    if (hits.length !== 1)
      return { ...report, reason: 'A unique, consistent L1-finalized handler was not established.' }
    const r = hits[0].receipt
    if (r.execution_status === 'SUCCEEDED' && events.length)
      throw new Error('Success conflicts with cancellation evidence')
    return {
      ...report,
      outcome: 'HANDLER_' + r.execution_status,
      starknetTx: r.transaction_hash,
      starknetBlock: r.block_number,
      finality: r.finality_status,
      l1Gas: r.execution_resources?.l1_gas,
      reason: r.execution_status === 'REVERTED' ? r.revert_reason : undefined,
    }
  })
  return {
    ethereumTx: requested,
    ethereumBlock: Number(uint(d.origin.block.number)),
    finalizedHeight: Number(uint(d.finalized.number)),
    messages,
  }
}

export const coreAddress = CORE
export function findEvent(logs, messageHash, completed) {
  const kind = completed ? end : start
  return logs.find(
    (l) =>
      l.address.toLowerCase() === CORE &&
      l.topics[0].toLowerCase() === kind &&
      decode(l).messageHash === messageHash,
  )?.transactionHash
}
export const cancellationTopics = [start, end]
