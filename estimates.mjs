import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

// Match account-portal's public L1 bridge payload layout with a fixed synthetic salt.
function message(t, count) {
  const [from_address, , , owner, recipient, , ...ids] = t.calldata
  const tokens = ids.slice(0, count * 2)
  const values = [1798441500000n, BigInt(recipient)]
  for (let i = 0; i < tokens.length; i += 2)
    values.push(BigInt(tokens[i]) + (BigInt(tokens[i + 1]) << 128n))
  const packed = values.map((v) => v.toString(16).padStart(64, '0')).join('')
  const requestId = BigInt('0x' + bytesToHex(keccak_256(hexToBytes(packed))))
  const hex = (x) => '0x' + x.toString(16)
  return {
    from_address,
    to_address: t.contract_address,
    entry_point_selector: t.entry_point_selector,
    payload: [
      hex(requestId % (1n << 128n)),
      hex(requestId >> 128n),
      owner,
      recipient,
      hex(count),
      ...tokens,
    ],
  }
}

export async function estimate(request = fetch) {
  const {
    handlers: [{ transaction: t, receipt: r }],
  } = JSON.parse(readFileSync(new URL('./fixtures/reverted.json', import.meta.url)))
  const block_number = r.block_number - 1
  const reports = []
  for (const count of [1, 7, 8, 10]) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: count,
      method: 'starknet_estimateMessageFee',
      params: [message(t, count), { block_number }],
    })
    const response = await request(process.env.STARKNET_RPC || 'https://starknet-rpc.publicnode.com', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(20000),
      redirect: 'error',
    })
    if (!response.ok) throw Error('Provider HTTP ' + response.status)
    const v = await response.json()
    if (v.id !== count || v.jsonrpc !== '2.0') throw Error('Unexpected RPC response')
    const amount = v.result?.l1_gas_consumed
    const failure = String(v.error?.data?.revert_error).match(
      /^Insufficient max L1Gas: max amount: (\d+), actual used: (\d+)\.?$/,
    )
    if (!v.error && /^0x[0-9a-f]{1,12}$/i.test(amount))
      reports.push({ block_number, count, estimate: 'OK', l1Gas: Number(amount) })
    else if (v.error?.code === 40 && failure)
      reports.push({
        block_number,
        count,
        estimate: 'LIMIT_EXCEEDED',
        limit: Number(failure[1]),
        l1Gas: Number(failure[2]),
      })
    else throw Error('No comparable historical estimate for ' + count + ' Realms')
  }
  return reports
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await estimate(), null, 2))
  } catch (e) {
    console.error(e.message)
    process.exitCode = 1
  }
}
