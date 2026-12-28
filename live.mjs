import { isTx } from './audit.mjs'

const ETH = ['https://eth.drpc.org', 'https://ethereum.public.blockpi.network/v1/rpc/public']
const SN = ['https://starknet-rpc.publicnode.com']
const allowed = new Set([
  'eth_call',
  'eth_getLogs',
  'eth_chainId',
  'eth_getTransactionReceipt',
  'eth_getBlockByNumber',
  'starknet_chainId',
  'starknet_getMessagesStatus',
  'starknet_getTransactionByHash',
  'starknet_getTransactionReceipt',
  'starknet_getBlockWithTxHashes',
])
export function rpcPool(urls, request = fetch) {
  let id = 0
  return async (method, params = []) => {
    if (!allowed.has(method)) throw Error('Read method not supported')
    const seq = ++id
    const body = JSON.stringify({ jsonrpc: '2.0', method, params, id: seq })
    for (const url of urls) {
      try {
        const res = await request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
        })
        if (!res.ok) continue
        const v = await res.json()
        if (v.jsonrpc === '2.0' && v.id === seq && !v.error && v.result != null) return v.result
      } catch {
        /* a second provider may have historical data */
      }
    }
    throw Error('No usable response for ' + method)
  }
}
export const ethereumReader = () => pool('ETH_RPC', ETH)
function pool(key, defaults) {
  return rpcPool(process.env[key] ? [process.env[key]] : defaults)
}
export async function fetchAudit(
  tx,
  follow = [],
  eth = pool('ETH_RPC', ETH),
  sn = pool('STARKNET_RPC', SN),
) {
  if (
    ![tx, ...follow].every(isTx) ||
    new Set([tx, ...follow].map((x) => x.toLowerCase())).size !== follow.length + 1
  )
    throw Error('Provide distinct 32-byte Ethereum transaction hashes')
  const warnings = []
  const [ethChain, snChain, finalized, origin] = await Promise.all([
    eth('eth_chainId'),
    sn('starknet_chainId'),
    eth('eth_getBlockByNumber', ['finalized', false]),
    ethereum(tx, eth),
  ])
  const followup = []
  for (const hash of follow) followup.push(await ethereum(hash, eth))
  const statuses = await sn('starknet_getMessagesStatus', [tx]).catch(() => {
    warnings.push('Starknet message status unavailable')
    return []
  })
  if (!Array.isArray(statuses)) throw Error('Unexpected message status result')
  const handlers = []
  const blocks = new Map()
  for (const s of statuses) {
    try {
      const key = s.transaction_hash
      if (typeof key !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(key)) throw Error()
      const [transaction, receipt] = await Promise.all([
        sn('starknet_getTransactionByHash', [key]),
        sn('starknet_getTransactionReceipt', [key]),
      ])
      if (
        BigInt(transaction.transaction_hash) !== BigInt(key) ||
        !Number.isSafeInteger(receipt.block_number)
      )
        throw Error()
      const block_number = receipt.block_number
      if (!blocks.has(block_number))
        blocks.set(block_number, await sn('starknet_getBlockWithTxHashes', [{ block_number }]))
      handlers.push({ transaction, receipt, block: blocks.get(block_number) })
    } catch {
      warnings.push('Incomplete Starknet handler or block evidence')
    }
  }
  return { ethChain, snChain, finalized, origin, followup, statuses, handlers, warnings }
}

export async function ethereum(hash, eth) {
  const receipt = await eth('eth_getTransactionReceipt', [hash])
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase())
    throw Error('RPC returned a different transaction')
  const block = await eth('eth_getBlockByNumber', [receipt.blockNumber, false])
  return { receipt, block }
}
