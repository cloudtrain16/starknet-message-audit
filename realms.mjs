// Observed Realms Ethereum bridge payload layout. Unknown layouts do not imply a return.
export const BRIDGE = 0xa425fa1678f7a5dafe775bea3f225c4129cdbd25n
export const DESTINATION = 0x13ae4e41ff29ee8311c84b024ac59a0c13f73fa1ba0cea02fbbf7880ec4835an
const SELECTOR = 0x3593216f3a8b22f4cf375e5486e3d13bfde9d0f26976d20ac6f653c73f7e507n
const COLLECTION = '0x7afe30cb3e53dba6801aa0ea647a0ecea7cbe18d'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

export function transferLogs({ receipt: r }, from, to, ids, after = -1n) {
  const found = new Map(),
    indexes = new Set()
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== COLLECTION || l.topics[0]?.toLowerCase() !== TRANSFER) continue
    if (
      l.topics.length !== 4 ||
      l.data !== '0x' ||
      !l.topics.every((t) => /^0x[0-9a-f]{64}$/i.test(t))
    )
      return false
    const id = BigInt(l.topics[3]).toString()
    if (!ids.has(id)) continue
    if (
      l.removed !== false ||
      l.transactionHash !== r.transactionHash ||
      l.blockHash !== r.blockHash ||
      l.blockNumber !== r.blockNumber ||
      l.transactionIndex !== r.transactionIndex ||
      BigInt(l.topics[1]) !== from ||
      BigInt(l.topics[2]) !== to ||
      found.has(id) ||
      !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(l.logIndex) ||
      !Number.isSafeInteger(Number(l.logIndex)) ||
      BigInt(l.logIndex) <= after ||
      indexes.has(BigInt(l.logIndex))
    )
      return false
    indexes.add(BigInt(l.logIndex))
    found.set(id, Number(l.logIndex))
  }
  if (found.size !== ids.size) return false
  return Array.from(ids, (tokenId) => ({ tokenId, logIndex: found.get(tokenId) }))
}

export function realms(m, origin, canceled) {
  if (m.sender !== BRIDGE || m.destination !== DESTINATION || m.entry !== SELECTOR) return
  const [, , owner, , count, ...words] = m.payload
  if (!owner || owner >= 1n << 160n || !count || count * 2n !== BigInt(words.length)) return
  const ids = new Set()
  for (let i = 0; i < words.length; i += 2) {
    if (words[i] >= 1n << 128n || words[i + 1] >= 1n << 128n) return
    ids.add((words[i] + (words[i + 1] << 128n)).toString())
  }
  if (BigInt(ids.size) !== count) return
  const escrow = Boolean(transferLogs(origin, owner, BRIDGE, ids))
  const returned = escrow && canceled && Boolean(transferLogs(canceled, BRIDGE, owner, ids))
  return {
    collection: COLLECTION,
    tokenIds: [...ids],
    escrowObserved: escrow || null,
    returnedToDepositor: returned || null,
  }
}
