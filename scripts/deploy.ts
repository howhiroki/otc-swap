import { network } from "hardhat";

/**
 * Deploy SwapEscrow to BNB Smart Chain testnet.
 *
 *   DEPLOYER_PRIVATE_KEY=0x... npx hardhat run scripts/deploy.ts --network bscTestnet
 *
 * The deployer key MUST be a testnet-only key (fresh account, funded from
 * the BSC testnet faucet). Never use a mainnet key or a key holding real
 * funds. The script refuses to run if the key is missing.
 *
 * After deploy, verify on BscScan testnet with:
 *   npx hardhat verify --network bscTestnet <address>
 * (needs BSCSCAN_API_KEY in env — see .env.example)
 */
const { ethers } = await network.create({
  network: "bscTestnet",
  chainType: "l1",
});

const [deployer] = await ethers.getSigners();
if (!deployer) {
  throw new Error(
    "No deployer account. Set DEPLOYER_PRIVATE_KEY to a TESTNET-ONLY key first.",
  );
}

console.log("Deploying SwapEscrow from:", deployer.address);
console.log("Deployer balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "tBNB");

const escrow = await ethers.deployContract("SwapEscrow");
await escrow.waitForDeployment();
const address = await escrow.getAddress();

console.log("SwapEscrow deployed to:", address);
console.log("Offer TTL (seconds):", (await escrow.OFFER_TTL()).toString());
console.log("BscScan testnet:", `https://testnet.bscscan.com/address/${address}`);
console.log("Verify with: npx hardhat verify --network bscTestnet", address);
