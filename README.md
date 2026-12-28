# Starknet Message Audit

A read-only command-line tool for a bridge support desk. Given an Ethereum deposit transaction, it checks how each L1 → L2 message executed on Starknet. For the Realms bridge it also checks whether a cancellation moved the same NFTs back to the depositing address.

An Ethereum success receipt and Starknet finality can coexist with a reverted handler. Both are present in the first example below.

## Reproduce offline

Use Node.js 22 or later. The only runtime dependency is the pinned Keccak implementation in @noble/hashes. No wallet, RPC key, or transaction signing is involved.

~~~sh
npm ci --ignore-scripts --no-fund --no-audit
npm test
npm run --silent replay
~~~

| Ethereum deposit | Ethereum block | Starknet handler | L1 gas | Cancellation and assets |
| --- | ---: | --- | ---: | --- |
| [10 Realms](https://etherscan.io/tx/0x673008e4613de07d7ca7d9fc8bd3d2c013fa9bfe174707033824a2fc53310e81) | 24,196,727 | [Reverted](https://voyager.online/tx/0x16b59b05f88b6eb7e0cc8633c419cd9fa8397947037e6c5454551d311f6edec) | 47,763 | [10 of 10 sent back](https://etherscan.io/tx/0x56c5fb2fa124831f80098e113f5953a8c8c148e4b8067577092afab1e74bf6ea) |
| [3 Realms](https://etherscan.io/tx/0x7fa43a394ea056acb970d7e0a794dd58a688304f472fe7cac22e1a44baec7de4) | 24,196,729 | [Succeeded](https://voyager.online/tx/0x607643745211f91a45e64f0f88be5c08023fd6edb99fb67f339180012403fb0) | 28,443 | No cancellation evidence supplied |

The fixtures contain public RPC data with unrelated block and receipt fields removed. Offline checks establish consistency within the supplied snapshot. For independent checks use an archive RPC you trust.

## Check a live deposit

~~~sh
TX=0x673008e4613de07d7ca7d9fc8bd3d2c013fa9bfe174707033824a2fc53310e81
node cli.mjs "$TX" --trace
~~~

The default query checks handler outcomes. Add **--trace** to search for the terminal cancellation event or an outstanding request on reverted messages. This makes historical contract reads, roughly logarithmic in the number of intervening Ethereum blocks per reverted message. The tool requires the actual event and its finalized receipt before reporting a cancellation.

To skip historical state searches, supply one or more known transaction hashes. This is also how to show both steps of a completed cancellation.

~~~sh
node cli.mjs "$TX" --follow 0x56c5fb2fa124831f80098e113f5953a8c8c148e4b8067577092afab1e74bf6ea
node cli.mjs --file fixtures/reverted.json
~~~

By default dRPC and BlockPI serve Ethereum requests. PublicNode serves Starknet. Providers receive the requested public identifiers and connection metadata. Override with ETH_RPC and STARKNET_RPC to use other mainnet endpoints. Starknet must support starknet_getMessagesStatus and block transaction lists. Null history and timeouts are not proof of non-execution.

## Reproduce the incident boundary

[Realms issue 402](https://github.com/BibliothecaDAO/account-portal/issues/402) documents the original incidents. Run the following against a Starknet archive endpoint.

~~~sh
node estimates.mjs
~~~

This simulates the [portal payload layout](https://github.com/BibliothecaDAO/account-portal/blob/1fb02b24903b89b25d6346b9d3198e9dcf7b7d03/apps/account-portal/src/hooks/bridge/useWriteDepositRealms.ts#L45-L71) with a fixed test salt and prefixes of the first fixture's token list. The only network method here is starknet_estimateMessageFee. The block is pinned to **5,352,979**, one before the failed handler. A run against current state can return an unrelated result if an NFT has since been minted.

| Tokens | Simulated L1 gas | Historical result |
| ---: | ---: | --- |
| 1 | 22,971 | Estimate returned |
| 7 | 39,737 | Estimate returned |
| 8 | 42,243 | Exceeded 40,000 |
| 10 | 47,763 | Exceeded 40,000 |

These figures are specific to the inputs and historical state. A production sender should estimate each fresh payload and stop on estimation errors. Increasing the fee alone does not fix a handler gas ceiling.

## How to interpret a report

- **Ethereum.** Check the Ethereum mainnet chain ID, receipt status, block hash, height, transaction index, finalized head and [Core contract](https://docs.starknet.io/learn/cheatsheets/chain-info) event identity. The event is decoded using the Solidity ABI.
- **Starknet.** Match the [message hash](https://github.com/starkware-libs/cairo-lang/blob/master/src/starkware/starknet/solidity/StarknetMessaging.sol), nonce, sender, destination, selector and payload. Require consistent L1_HANDLER transaction, receipt, execution status, L1 finality and block membership. Multiple messages are resolved individually, without relying on array order.
- **Outcomes.** HANDLER_SUCCEEDED covers execution only. HANDLER_REVERTED reports execution failure even under ACCEPTED_ON_L1. UNVERIFIED means the required evidence could not be reconciled.
- **Cancellation.** CANCEL_STARTED and CANCELED are separate. NO_EVIDENCE describes the evidence available to this run. The terminal event alone does not establish a token return.
- **Asset evidence.** Only the observed Realms bridge, destination, selector and Ethereum collection are covered. A true returnedToDepositor requires matching ERC-721 Transfer logs in both receipts for every token ID, in opposite directions. A null value is inconclusive. This does not attest to current ownership, fees or other refunds.
- **Limits.** RPC providers are trusted for chain data and canonical block selection. This tool does not verify consensus proofs. Repeated deposits may contain the same token IDs. Use message hashes for incident counts and collection plus token ID for distinct assets.

The CLI emits a JSON array. Exit 0 means a complete handler check, including when the handler reverted. Exit 1 means invalid or unavailable required evidence. Exit 2 means a partial result or warning. Inspect the per-message outcomes before taking any operational action.
