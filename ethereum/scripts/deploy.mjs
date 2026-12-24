#!/usr/bin/env node
// Optional command-line deploy for ethereum/UrlTracker.sol.
//
// This script only deploys the already-compiled contract; it does not compile
// Solidity and never stores or prints a private key. Use the Remix route in
// ../README.md if you do not want to use a local compiler.
//
// Usage (from the repository root, after `npm ci`):
//   RPC_URL="https://..." DEPLOYER_PRIVATE_KEY="0x..." \
//     ARTIFACT="ethereum/artifacts/UrlTracker.json" \
//     node ethereum/scripts/deploy.mjs
//
// ARTIFACT may be a Hardhat artifact (abi + bytecode), a Foundry artifact
// (abi + bytecode.object) or any JSON with those shapes. Keep the private key
// in an environment variable / secret manager, never in a file in this repo.
// For mainnet prefer a hardware wallet or Remix; a hot env-var key is only as
// safe as the machine that holds it.

import { readFile } from 'node:fs/promises';
import { ContractFactory, JsonRpcProvider, Wallet } from 'ethers';

const RPC_URL = process.env.RPC_URL?.trim();
const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY?.trim();
const ARTIFACT = process.env.ARTIFACT?.trim() || 'ethereum/artifacts/UrlTracker.json';

function fail(message) {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

if (!RPC_URL || !DEPLOYER_PRIVATE_KEY) {
  fail('set RPC_URL and DEPLOYER_PRIVATE_KEY (use a dedicated deployer key; never commit it)');
}

let artifact;
try {
  artifact = JSON.parse(await readFile(ARTIFACT, 'utf8'));
} catch (error) {
  fail(`cannot read artifact ${ARTIFACT}: ${error instanceof Error ? error.message : String(error)}`);
}

const abi = artifact.abi;
const bytecode =
  typeof artifact.bytecode === 'string'
    ? artifact.bytecode
    : (artifact.bytecode?.object ?? artifact.evm?.bytecode?.object);
if (!Array.isArray(abi) || typeof bytecode !== 'string' || !/^0x[0-9a-fA-F]+$/.test(bytecode)) {
  fail(`artifact ${ARTIFACT} has no deployable abi/bytecode (compile UrlTracker.sol with Hardhat or Foundry first)`);
}

let provider;
let wallet;
try {
  provider = new JsonRpcProvider(RPC_URL);
  wallet = new Wallet(DEPLOYER_PRIVATE_KEY, provider);
} catch (error) {
  fail(`invalid RPC URL or deployer private key: ${error instanceof Error ? error.message : String(error)}`);
}

try {
  const network = await provider.getNetwork();
  console.log(`Deploying UrlTracker from ${wallet.address} on chainId ${network.chainId} ...`);
  const factory = new ContractFactory(abi, bytecode, wallet);
  // UrlTracker has no constructor arguments.
  const contract = await factory.deploy();
  console.log(`Deploy transaction: ${contract.deploymentTransaction()?.hash}`);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log('');
  console.log(`UrlTracker deployed at: ${address}`);
  console.log(`Chain ID: ${network.chainId}`);
  console.log('');
  console.log('Next: paste this contract address into the node Settings > Ethereum URL tracker,');
  console.log('then publish the node URLs from the admin panel. Keep the deployer key safe.');
} catch (error) {
  fail(`deployment failed: ${error instanceof Error ? error.message : String(error)}`);
}
