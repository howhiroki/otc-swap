// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {SwapEscrow} from "../SwapEscrow.sol";

/// @notice Attacker contract used only in tests. When it receives an NFT
///         (or BNB) during a swap, it tries to re-enter the escrow:
///         accept the same offer again, and create a fresh offer.
///         Every reentrant call is wrapped in try/catch and recorded, so
///         the test can assert the outer swap still succeeded while all
///         reentrant attempts failed.
contract MaliciousTaker is IERC721Receiver {
    SwapEscrow public immutable escrow;

    uint256 public reenterTargetOffer;
    bool public acceptReentered; // true only if a reentrant accept succeeded
    bool public createReentered; // true only if a reentrant create succeeded
    uint256 public reentryAttempts;

    constructor(address escrowAddress) {
        escrow = SwapEscrow(payable(escrowAddress));
    }

    function setTargetOffer(uint256 offerId) external {
        reenterTargetOffer = offerId;
    }

    /// @notice Approve the escrow for one NFT this contract owns, so it
    ///         can act as taker in a test.
    function approveNft(address nftContract, uint256 tokenId) external {
        IERC721(nftContract).approve(address(escrow), tokenId);
    }

    /// @notice Accept an offer AS this contract (a contract cannot sign,
    ///         so an EOA calls this and the contract forwards the call).
    ///         `bnbValue` is forwarded from this contract's own balance.
    function acceptAsTaker(uint256 offerId, uint256 bnbValue) external {
        escrow.acceptOffer{value: bnbValue}(offerId);
    }

    function onERC721Received(address, address, uint256, bytes calldata)
        external
        override
        returns (bytes4)
    {
        _tryReenter();
        return IERC721Receiver.onERC721Received.selector;
    }

    receive() external payable {
        _tryReenter();
    }

    function _tryReenter() internal {
        reentryAttempts++;
        // Reentrant accept of the same offer. Must fail: the outer call
        // already set status to Completed AND the nonReentrant guard blocks
        // any nested call into the escrow.
        try escrow.acceptOffer(reenterTargetOffer) {
            acceptReentered = true;
        } catch {}
        // Reentrant create. Must fail on the nonReentrant guard before
        // any validation runs.
        try
            escrow.createOffer(
                SwapEscrow.Asset({
                    assetType: SwapEscrow.AssetType.BNB,
                    token: address(0),
                    tokenId: 0,
                    amount: 1
                }),
                SwapEscrow.Asset({
                    assetType: SwapEscrow.AssetType.ERC20,
                    token: address(this),
                    tokenId: 0,
                    amount: 1
                })
            )
        returns (uint256) {
            createReentered = true;
        } catch {}
    }
}
