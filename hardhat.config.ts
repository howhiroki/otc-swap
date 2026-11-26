import hardhatToolboxMochaEthers from "@nomicfoundation/hardhat-toolbox-mocha-ethers";
import { defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    profiles: {
      default: {
        version: "0.8.28",
      },
      production: {
        version: "0.8.28",
        settings: {
          optimizer: {
            enabled: true,
            runs: 200,
          },
        },
      },
    },
  },
  networks: {
    // Local dev network (Hardhat EDR, in-process). Used by `npx hardhat test`.
    hardhatMainnet: {
      type: "edr-simulated",
      chainType: "l1",
    },
    // BNB Smart Chain testnet. Deploy with:
    //   DEPLOYER_PRIVATE_KEY=0x... npx hardhat run scripts/deploy.ts --network bscTestnet
    // The key must be a TESTNET-ONLY key. Never use a mainnet key or one holding real funds.
    bscTestnet: {
      type: "http",
      chainType: "l1",
      url:
        process.env.BSC_TESTNET_RPC_URL ??
        "https://data-seed-prebsc-1-s1.binance.org:8545",
      accounts: process.env.DEPLOYER_PRIVATE_KEY
        ? [process.env.DEPLOYER_PRIVATE_KEY]
        : [],
    },
  },
  verify: {
    blockscout: {
      enabled: true,
      // BscScan testnet verification via the blockscout-compatible API.
      // Set BSCSCAN_API_KEY in env to verify after deploy.
    },
  },
});
