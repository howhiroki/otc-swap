import { expect } from "chai";
import { network } from "hardhat";
import { ZeroAddress } from "ethers";

const connection = await network.create();
const { ethers } = connection;
const { loadFixture, time } = connection.networkHelpers;

// AssetType enum in SwapEscrow: BNB = 0, ERC721 = 1, ERC20 = 2.
const BNB = 0;
const ERC721 = 1;
const ERC20 = 2;

const ONE_BNB = ethers.parseEther("1");
const HUNDRED_TOKENS = ethers.parseUnits("100", 18);
const DAY = 24 * 3600;

function bnbAsset(amount: bigint) {
  return { assetType: BNB, token: ZeroAddress, tokenId: 0n, amount };
}
function nftAsset(token: string, tokenId: number | bigint) {
  return { assetType: ERC721, token, tokenId: BigInt(tokenId), amount: 0n };
}
function erc20Asset(token: string, amount: bigint) {
  return { assetType: ERC20, token, tokenId: 0n, amount };
}

async function deployFixture() {
  const [maker, taker, other] = await ethers.getSigners();

  const escrow = await ethers.deployContract("SwapEscrow");
  const nft = await ethers.deployContract("MockERC721");
  const token = await ethers.deployContract("MockERC20");
  const attacker = await ethers.deployContract("MaliciousTaker", [
    await escrow.getAddress(),
  ]);

  // Maker: NFTs 1-3 + 1,000 MTK. Taker: NFTs 4-6 + 1,000 MTK.
  for (const id of [1, 2, 3]) await nft.mint(maker.address, id);
  for (const id of [4, 5, 6]) await nft.mint(taker.address, id);
  await token.mint(maker.address, ethers.parseUnits("1000", 18));
  await token.mint(taker.address, ethers.parseUnits("1000", 18));

  return { escrow, nft, token, attacker, maker, taker, other };
}

describe("SwapEscrow", function () {
  describe("offer creation", function () {
    it("locks the maker's NFT in escrow for an NFT<->NFT offer", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();

      await nft.connect(maker).approve(escrowAddr, 1);
      const before = await time.latest();
      const tx = await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));

      await expect(tx).to.emit(escrow, "OfferCreated").withArgs(
        0n,
        maker.address,
        ERC721,
        await nft.getAddress(),
        1n,
        0n,
        ERC721,
        await nft.getAddress(),
        4n,
        0n,
        // expiresAt is set at creation; check it separately below.
        (await escrow.getOffer(0)).expiresAt,
      );

      expect(await nft.ownerOf(1)).to.equal(escrowAddr);
      const offer = await escrow.getOffer(0);
      expect(offer.maker).to.equal(maker.address);
      expect(offer.status).to.equal(0n); // Open
      expect(offer.expiresAt).to.be.gte(BigInt(before + DAY));
      expect(offer.expiresAt).to.be.lte(BigInt(before + DAY + 10));
      expect(await escrow.offerCount()).to.equal(1n);
    });

    it("creates an NFT->BNB offer with no BNB attached", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), bnbAsset(ONE_BNB));
      expect(await nft.ownerOf(1)).to.equal(await escrow.getAddress());
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
    });

    it("creates an NFT->ERC20 offer", async function () {
      const { escrow, nft, token, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 2);
      await escrow
        .connect(maker)
        .createOffer(
          nftAsset(await nft.getAddress(), 2),
          erc20Asset(await token.getAddress(), HUNDRED_TOKENS),
        );
      expect(await nft.ownerOf(2)).to.equal(await escrow.getAddress());
      const offer = await escrow.getOffer(0);
      expect(offer.wantAsset.amount).to.equal(HUNDRED_TOKENS);
    });

    it("creates a BNB->NFT offer holding the BNB in escrow", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await expect(
        escrow
          .connect(maker)
          .createOffer(bnbAsset(ONE_BNB), nftAsset(await nft.getAddress(), 4), {
            value: ONE_BNB,
          }),
      ).to.changeEtherBalance(ethers, escrow, ONE_BNB);
      const offer = await escrow.getOffer(0);
      expect(offer.offerAsset.amount).to.equal(ONE_BNB);
    });

    it("creates an ERC20->NFT offer holding the tokens in escrow", async function () {
      const { escrow, nft, token, maker } = await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();
      await token.connect(maker).approve(escrowAddr, HUNDRED_TOKENS);
      await escrow
        .connect(maker)
        .createOffer(
          erc20Asset(await token.getAddress(), HUNDRED_TOKENS),
          nftAsset(await nft.getAddress(), 4),
        );
      expect(await token.balanceOf(escrowAddr)).to.equal(HUNDRED_TOKENS);
    });

    it("reverts on identical offer and want assets", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await expect(
        escrow
          .connect(maker)
          .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 1)),
      ).to.be.revertedWithCustomError(escrow, "IdenticalAssets");
    });

    it("reverts when the BNB sent does not match a BNB offer", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await expect(
        escrow
          .connect(maker)
          .createOffer(bnbAsset(ONE_BNB), nftAsset(await nft.getAddress(), 4), {
            value: ethers.parseEther("0.5"),
          }),
      ).to.be.revertedWithCustomError(escrow, "WrongBnbAmount");
    });

    it("reverts when BNB is attached to a non-BNB offer", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await expect(
        escrow
          .connect(maker)
          .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4), {
            value: ONE_BNB,
          }),
      ).to.be.revertedWithCustomError(escrow, "WrongBnbAmount");
    });

    it("reverts on a zero-amount ERC20 leg", async function () {
      const { escrow, nft, token, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await expect(
        escrow
          .connect(maker)
          .createOffer(
            nftAsset(await nft.getAddress(), 1),
            erc20Asset(await token.getAddress(), 0n),
          ),
      ).to.be.revertedWithCustomError(escrow, "InvalidAsset");
    });

    it("reverts when the maker never approved the NFT", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await expect(
        escrow
          .connect(maker)
          .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4)),
      ).to.be.revertedWithCustomError(nft, "ERC721InsufficientApproval");
    });
  });

  describe("accept + atomic execution", function () {
    it("swaps NFT<->NFT atomically", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();
      await nft.connect(maker).approve(escrowAddr, 1);
      await nft.connect(taker).approve(escrowAddr, 4);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));

      await expect(escrow.connect(taker).acceptOffer(0))
        .to.emit(escrow, "OfferAccepted")
        .withArgs(0n, taker.address);

      expect(await nft.ownerOf(1)).to.equal(taker.address);
      expect(await nft.ownerOf(4)).to.equal(maker.address);
      expect((await escrow.getOffer(0)).status).to.equal(1n); // Completed
    });

    it("swaps NFT->BNB: taker pays BNB, maker gets it, taker gets the NFT", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), bnbAsset(ONE_BNB));

      await expect(escrow.connect(taker).acceptOffer(0, { value: ONE_BNB }))
        .to.changeEtherBalances(
          ethers,
          [taker, maker, escrow],
          [-ONE_BNB, ONE_BNB, 0n],
        );
      expect(await nft.ownerOf(1)).to.equal(taker.address);
    });

    it("swaps NFT->ERC20: taker pays tokens, maker gets them, taker gets the NFT", async function () {
      const { escrow, nft, token, maker, taker } = await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();
      await nft.connect(maker).approve(escrowAddr, 1);
      await token.connect(taker).approve(escrowAddr, HUNDRED_TOKENS);
      await escrow
        .connect(maker)
        .createOffer(
          nftAsset(await nft.getAddress(), 1),
          erc20Asset(await token.getAddress(), HUNDRED_TOKENS),
        );

      await escrow.connect(taker).acceptOffer(0);
      expect(await nft.ownerOf(1)).to.equal(taker.address);
      expect(await token.balanceOf(maker.address)).to.equal(
        ethers.parseUnits("1000", 18) + HUNDRED_TOKENS,
      );
      expect(await token.balanceOf(escrowAddr)).to.equal(0n);
    });

    it("swaps BNB->NFT: taker gets the escrowed BNB, maker gets the NFT", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(taker).approve(await escrow.getAddress(), 4);
      await escrow
        .connect(maker)
        .createOffer(bnbAsset(ONE_BNB), nftAsset(await nft.getAddress(), 4), {
          value: ONE_BNB,
        });

      await expect(escrow.connect(taker).acceptOffer(0)).to.changeEtherBalances(
        ethers,
        [taker, escrow],
        [ONE_BNB, -ONE_BNB],
      );
      expect(await nft.ownerOf(4)).to.equal(maker.address);
    });

    it("swaps ERC20->NFT: taker gets the escrowed tokens, maker gets the NFT", async function () {
      const { escrow, nft, token, maker, taker } = await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();
      await token.connect(maker).approve(escrowAddr, HUNDRED_TOKENS);
      await nft.connect(taker).approve(escrowAddr, 4);
      await escrow
        .connect(maker)
        .createOffer(
          erc20Asset(await token.getAddress(), HUNDRED_TOKENS),
          nftAsset(await nft.getAddress(), 4),
        );

      await escrow.connect(taker).acceptOffer(0);
      expect(await token.balanceOf(taker.address)).to.equal(
        ethers.parseUnits("1000", 18) + HUNDRED_TOKENS,
      );
      expect(await nft.ownerOf(4)).to.equal(maker.address);
    });

    it("reverts a double-accept", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await nft.connect(taker).approve(await escrow.getAddress(), 4);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await escrow.connect(taker).acceptOffer(0);
      await expect(escrow.connect(taker).acceptOffer(0)).to.be.revertedWithCustomError(
        escrow,
        "OfferNotOpen",
      );
    });

    it("reverts when the maker tries to accept their own offer", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await expect(escrow.connect(maker).acceptOffer(0)).to.be.revertedWithCustomError(
        escrow,
        "SelfAccept",
      );
    });

    it("reverts when the taker sends the wrong BNB amount", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), bnbAsset(ONE_BNB));
      await expect(
        escrow.connect(taker).acceptOffer(0, { value: ethers.parseEther("0.5") }),
      ).to.be.revertedWithCustomError(escrow, "WrongBnbAmount");
    });

    it("reverts when the taker brings the wrong NFT (not theirs / not approved)", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      // Taker owns NFT 4, but the offer wants NFT 5 (owned by taker too,
      // but never approved) — the transfer must fail atomically.
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 5));
      await expect(escrow.connect(taker).acceptOffer(0)).to.be.revertedWithCustomError(
        nft,
        "ERC721InsufficientApproval",
      );
      // Nothing moved: the swap is atomic.
      expect(await nft.ownerOf(1)).to.equal(await escrow.getAddress());
      expect(await nft.ownerOf(5)).to.equal(taker.address);
    });

    it("reverts an accept after expiry", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await nft.connect(taker).approve(await escrow.getAddress(), 4);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await time.increase(DAY + 60);
      await expect(escrow.connect(taker).acceptOffer(0)).to.be.revertedWithCustomError(
        escrow,
        "OfferPastExpiry",
      );
    });
  });

  describe("cancel + expiry", function () {
    it("maker cancel refunds the NFT and closes the offer", async function () {
      const { escrow, nft, maker, taker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await expect(escrow.connect(maker).cancelOffer(0))
        .to.emit(escrow, "OfferCancelled")
        .withArgs(0n);
      expect(await nft.ownerOf(1)).to.equal(maker.address);
      expect((await escrow.getOffer(0)).status).to.equal(2n); // Cancelled
      await expect(escrow.connect(taker).acceptOffer(0)).to.be.revertedWithCustomError(
        escrow,
        "OfferNotOpen",
      );
    });

    it("maker cancel refunds escrowed BNB", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await escrow
        .connect(maker)
        .createOffer(bnbAsset(ONE_BNB), nftAsset(await nft.getAddress(), 4), {
          value: ONE_BNB,
        });
      await expect(escrow.connect(maker).cancelOffer(0)).to.changeEtherBalances(
        ethers,
        [maker, escrow],
        [ONE_BNB, -ONE_BNB],
      );
    });

    it("reverts cancel by anyone but the maker", async function () {
      const { escrow, nft, maker, other } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await expect(escrow.connect(other).cancelOffer(0)).to.be.revertedWithCustomError(
        escrow,
        "NotMaker",
      );
    });

    it("anyone can expire a stale offer and the maker is refunded, no penalty", async function () {
      const { escrow, nft, maker, other } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await time.increase(DAY + 60);
      await expect(escrow.connect(other).expireOffer(0))
        .to.emit(escrow, "OfferExpired")
        .withArgs(0n);
      expect(await nft.ownerOf(1)).to.equal(maker.address);
      expect((await escrow.getOffer(0)).status).to.equal(3n); // Expired
    });

    it("reverts expire before the offer is past expiry", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await expect(escrow.connect(maker).expireOffer(0)).to.be.revertedWithCustomError(
        escrow,
        "OfferNotExpired",
      );
    });

    it("maker can still cancel an offer that is past expiry (refund, no penalty)", async function () {
      const { escrow, nft, maker } = await loadFixture(deployFixture);
      await nft.connect(maker).approve(await escrow.getAddress(), 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), nftAsset(await nft.getAddress(), 4));
      await time.increase(DAY + 60);
      await escrow.connect(maker).cancelOffer(0);
      expect(await nft.ownerOf(1)).to.equal(maker.address);
    });
  });

  describe("reentrancy", function () {
    it("blocks reentry through the NFT callback on accept", async function () {
      const { escrow, nft, token, maker, attacker, other } =
        await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();
      const attackerAddr = await attacker.getAddress();

      // Attacker gets 1 BNB to pay with, and is the target of the reentry.
      await maker.sendTransaction({ to: attackerAddr, value: ONE_BNB });
      await nft.connect(maker).approve(escrowAddr, 1);
      await escrow
        .connect(maker)
        .createOffer(nftAsset(await nft.getAddress(), 1), bnbAsset(ONE_BNB));
      await attacker.setTargetOffer(0);

      // Outer accept must succeed; the reentrant calls inside the
      // onERC721Received callback must all fail.
      await attacker.connect(other).acceptAsTaker(0, ONE_BNB);
      expect(await nft.ownerOf(1)).to.equal(attackerAddr);
      expect(await attacker.reentryAttempts()).to.be.greaterThan(0n);
      expect(await attacker.acceptReentered()).to.equal(false);
      expect(await attacker.createReentered()).to.equal(false);
      expect(await token.balanceOf(maker.address)).to.equal(ethers.parseUnits("1000", 18));
    });

    it("blocks reentry through the BNB receive() on accept", async function () {
      const { escrow, nft, maker, attacker, other } =
        await loadFixture(deployFixture);
      const escrowAddr = await escrow.getAddress();
      const attackerAddr = await attacker.getAddress();

      // Attacker owns NFT 7 and approves it, so it can be the taker.
      await nft.mint(attackerAddr, 7);
      await attacker.approveNft(await nft.getAddress(), 7);

      await escrow
        .connect(maker)
        .createOffer(bnbAsset(ONE_BNB), nftAsset(await nft.getAddress(), 7), {
          value: ONE_BNB,
        });
      await attacker.setTargetOffer(0);

      await attacker.connect(other).acceptAsTaker(0, 0);
      expect(await nft.ownerOf(7)).to.equal(maker.address);
      expect(await ethers.provider.getBalance(attackerAddr)).to.equal(ONE_BNB);
      expect(await attacker.reentryAttempts()).to.be.greaterThan(0n);
      expect(await attacker.acceptReentered()).to.equal(false);
      expect(await attacker.createReentered()).to.equal(false);
    });
  });

  describe("reads", function () {
    it("reverts getOffer for an id that was never created", async function () {
      const { escrow } = await loadFixture(deployFixture);
      await expect(escrow.getOffer(99)).to.be.revertedWithCustomError(escrow, "OfferNotFound");
    });
  });
});
