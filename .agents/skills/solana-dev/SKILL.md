---
name: solana-dev
description: Solana development guidelines and best practices from Solana Foundation for transaction building, fee economics, rent management, SIMD-0385 transaction v1, compute budgets, and RPC handling.
---

# Solana Development & Transaction Guidelines

This skill provides core Solana development references based on the Solana Foundation specifications and the platform's low-latency architecture.

## 1. Solana Rent & Account Economics

- **Rent as a Deposit**: Every account on Solana must be rent-exempt by holding a minimum balance in SOL proportional to its data size.
  - Base account overhead: 128 bytes.
  - Associated Token Account (ATA) size: 165 bytes (data) + 128 bytes = 293 total bytes.
  - Rent exempt minimum for standard ATA: `2,039,280 lamports` (~0.00203928 SOL).
- **Economic Deficit Prevention**:
  - In sponsored / gasless transactions where the platform pays the ATA rent (`createRecipientAta`), the rent must be converted to USD based on live SOL price and added to the user-paid fee (`totalFeeUsd`).
  - Otherwise, paying ~$0.23 rent while collecting $0.09 fee produces a -$0.14 net loss per transaction.
  - When collecting fees in an SPL token for the treasury ATA, verify that the treasury ATA already exists or the fee collected exceeds `2,039,280 lamports` (~$0.23 USD), preventing unrecoverable ATA overhead.

## 2. Compute Budget & Priority Fees

Transactions on Solana should always explicitly set Compute Unit (CU) limits and priority fees to ensure predictable scheduling and avoid overpaying or transaction drop under congestion.

### Guidelines
1. **Set Compute Unit Limit**:
   - Standard SOL transfer: ~5,000–10,000 CUs.
   - Standard SPL transfer (existing ATA): ~20,000–50,000 CUs (cap at 100,000 CUs).
   - SPL transfer with ATA creation: ~100,000–150,000 CUs (cap at 200,000 CUs).
2. **Set Compute Unit Price (Priority Fee)**:
   - Priority fees are specified in micro-lamports per CU (`ComputeBudgetProgram.setComputeUnitPrice({ microLamports })`).
   - Default recommended baseline: 50,000 micro-lamports per CU (~0.000005 SOL per 100k CUs).
   - Compute budget instructions must precede the transfer/call instructions in the transaction.

## 3. Transaction v1 (SIMD-0385 / SIMD-0296)

- **Wire Format**:
  - Legacy transactions have version byte unset.
  - v0 transactions have byte 0 masked with `0x80` (bit 7 set) and version 0 (`0x80`).
  - v1 transactions have byte 0 masked with `0x80` and version 1 (`0x81` or `129`).
  - In v1, signatures are relocated to the end of the wire payload, and the max packet size is raised to 4096 bytes.
- **RPC Parsing**:
  - Whenever querying Solana RPC for transactions or signatures (`getTransaction`, `getBlock`, `getSignaturesForAddress`), ensure `maxSupportedTransactionVersion: 1` is configured.
  - Specifying `maxSupportedTransactionVersion: 0` will cause the RPC to throw error `-32015: Transaction version (1) is not supported by the requesting client`.

## 4. Blockhash Validity & Caching

- Solana blockhashes expire after 150 slots (~60–90 seconds on normal slot times, faster during speedups).
- Caching recent blockhashes on the backend reduces RPC round trips, but cache TTL must not exceed 30 seconds (`MAX_AGE_MS = 30_000`) to guarantee that transactions built by the server remain valid when signed and submitted by client devices.

## 5. Fast Landing & Dual Submission

- For time-sensitive transactions, use parallel submission across multiple endpoints:
  - Standard Solana RPC node cluster with `skipPreflight: true`.
  - Fast-landing / MEV-protected bundles (e.g. Jupiter Fast Landing gateway or Jito tip endpoints when enabled).
- Implement progressive polling for confirmation (e.g. 150ms -> 250ms -> 400ms -> 500ms) rather than fixed 1-2 second delays.
