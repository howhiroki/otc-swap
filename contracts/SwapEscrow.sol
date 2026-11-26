// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title SwapEscrow — atomic OTC NFT swaps (Agent ID Hackathon v1)
/// @author Muse (built for Swan / howhiroki.ai)
/// @notice Gas-only escrow swaps on BNB Smart Chain. No fees, no allowlist,
///         no reputation/strike logic on-chain. Any ERC-721 works by pasting
///         its contract address + token ID; the contract reads ownership
///         on-chain. Completed swaps are visible from events only.
/// @dev Safety rules:
///       - Per-token approvals only. The contract NEVER asks for
///         setApprovalForAll over a collection; makers approve one tokenId
///         (ERC721.approve) or one amount (ERC20.approve).
///       - All state-changing functions are nonReentrant and follow
///         checks-effects-interactions: status is updated BEFORE any
///         external call (token transfer / BNB send).
///       - The contract must hold the maker's asset in escrow before an
///         offer exists, so an accept can never fail on the maker side.
contract SwapEscrow is IERC721Receiver, ReentrancyGuard {
    /// @notice Kind of asset on either side of a swap.
    enum AssetType {
        BNB, // native BNB (token == address(0))
        ERC721, // one NFT, identified by token + tokenId
        ERC20 // fungible tokens, identified by token + amount
    }

    /// @notice Lifecycle of an offer. Expired is set by expireOffer(); an
    ///         offer past expiresAt is also un-acceptable even before that.
    enum OfferStatus {
        Open,
        Completed,
        Cancelled,
        Expired
    }

    /// @notice One side of a swap.
    /// @param assetType BNB / ERC721 / ERC20.
    /// @param token ERC721 or ERC20 contract address; address(0) for BNB.
    /// @param tokenId ERC721 token id (ignored for BNB / ERC20).
    /// @param amount BNB value in wei, or ERC20 amount in base units
    ///        (ignored for ERC721).
    struct Asset {
        AssetType assetType;
        address token;
        uint256 tokenId;
        uint256 amount;
    }

    /// @notice A single swap offer.
    struct Offer {
        address maker;
        Asset offerAsset; // locked in escrow on creation
        Asset wantAsset; // what the taker must bring
        uint256 expiresAt; // block.timestamp + OFFER_TTL at creation
        OfferStatus status;
    }

    /// @notice How long an offer stays open. After this the offer is dead:
    ///         it can no longer be accepted, and the maker (or anyone) can
    ///         call expireOffer() to refund the escrowed asset. Expiry
    ///         carries NO penalty — an unaccepted offer just closes.
    ///         Change this constant before deploy if the window should differ.
    uint256 public constant OFFER_TTL = 1 days;

    uint256 private _nextOfferId;
    mapping(uint256 => Offer) private _offers;

    event OfferCreated(
        uint256 indexed offerId,
        address indexed maker,
        AssetType offerType,
        address offerToken,
        uint256 offerTokenId,
        uint256 offerAmount,
        AssetType wantType,
        address wantToken,
        uint256 wantTokenId,
        uint256 wantAmount,
        uint256 expiresAt
    );
    event OfferAccepted(uint256 indexed offerId, address indexed taker);
    event OfferCancelled(uint256 indexed offerId);
    event OfferExpired(uint256 indexed offerId);

    error InvalidAsset(string reason);
    error IdenticalAssets();
    error WrongBnbAmount(uint256 expected, uint256 received);
    error OfferNotFound(uint256 offerId);
    error OfferNotOpen(uint256 offerId);
    error OfferPastExpiry(uint256 offerId);
    error OfferNotExpired(uint256 offerId);
    error NotMaker(address caller);
    error SelfAccept();
    error BnbTransferFailed(address to, uint256 amount);

    /// @notice Create an offer, locking the maker's asset in escrow.
    /// @dev For an ERC721 offer the maker must first call
    ///      approve(address(this), tokenId) on the NFT contract.
    ///      For an ERC20 offer the maker must first call
    ///      approve(address(this), amount) on the token contract.
    ///      For a BNB offer the maker sends the BNB as msg.value.
    /// @param offerAsset The asset the maker puts up (moved into escrow).
    /// @param wantAsset The asset the taker must bring to accept.
    /// @return offerId The new offer's id.
    function createOffer(Asset calldata offerAsset, Asset calldata wantAsset)
        external
        payable
        nonReentrant
        returns (uint256 offerId)
    {
        _validateAsset(offerAsset);
        _validateAsset(wantAsset);
        if (_assetsIdentical(offerAsset, wantAsset)) revert IdenticalAssets();

        // BNB leg of the maker's side arrives as msg.value; every other
        // leg must arrive with exactly 0 BNB attached.
        uint256 expectedValue = offerAsset.assetType == AssetType.BNB
            ? offerAsset.amount
            : 0;
        if (msg.value != expectedValue) {
            revert WrongBnbAmount(expectedValue, msg.value);
        }

        // Pull the maker's asset into escrow BEFORE the offer exists,
        // so an accept can never fail on the maker side.
        _pullAsset(offerAsset, msg.sender);

        offerId = _nextOfferId++;
        _offers[offerId] = Offer({
            maker: msg.sender,
            offerAsset: offerAsset,
            wantAsset: wantAsset,
            expiresAt: block.timestamp + OFFER_TTL,
            status: OfferStatus.Open
        });

        emit OfferCreated(
            offerId,
            msg.sender,
            offerAsset.assetType,
            offerAsset.token,
            offerAsset.tokenId,
            offerAsset.amount,
            wantAsset.assetType,
            wantAsset.token,
            wantAsset.tokenId,
            wantAsset.amount,
            block.timestamp + OFFER_TTL
        );
    }

    /// @notice Accept an open offer. The swap executes atomically: the
    ///         taker's asset goes to the maker and the escrowed asset goes
    ///         to the taker. Either leg failing reverts the whole swap.
    /// @dev For an ERC721 want the taker must first call
    ///      approve(address(this), tokenId); for an ERC20 want,
    ///      approve(address(this), amount); for a BNB want, send msg.value.
    function acceptOffer(uint256 offerId) external payable nonReentrant {
        Offer storage offer = _offers[offerId];
        if (offer.maker == address(0)) revert OfferNotFound(offerId);
        if (offer.status != OfferStatus.Open) revert OfferNotOpen(offerId);
        if (block.timestamp > offer.expiresAt) revert OfferPastExpiry(offerId);
        if (msg.sender == offer.maker) revert SelfAccept();

        Asset memory want = offer.wantAsset;
        uint256 expectedValue = want.assetType == AssetType.BNB
            ? want.amount
            : 0;
        if (msg.value != expectedValue) {
            revert WrongBnbAmount(expectedValue, msg.value);
        }

        // Effects first: the offer is spent before any external call,
        // so a reentrant second accept (or any reentrant call) reverts.
        offer.status = OfferStatus.Completed;

        // Taker's side -> maker.
        _pullAssetFrom(want, msg.sender, offer.maker);
        // Escrowed maker side -> taker.
        _pushAsset(offer.offerAsset, msg.sender);

        emit OfferAccepted(offerId, msg.sender);
    }

    /// @notice Cancel an open offer. Only the maker can cancel, and only
    ///         before it is accepted. The escrowed asset is refunded.
    function cancelOffer(uint256 offerId) external nonReentrant {
        Offer storage offer = _offers[offerId];
        if (offer.maker == address(0)) revert OfferNotFound(offerId);
        if (offer.status != OfferStatus.Open) revert OfferNotOpen(offerId);
        if (msg.sender != offer.maker) revert NotMaker(msg.sender);

        offer.status = OfferStatus.Cancelled;
        _pushAsset(offer.offerAsset, offer.maker);

        emit OfferCancelled(offerId);
    }

    /// @notice Close an offer that passed its expiry and refund the maker.
    ///         Anyone may call it (the refund always goes to the maker).
    ///         No penalty: expiry just closes the offer.
    function expireOffer(uint256 offerId) external nonReentrant {
        Offer storage offer = _offers[offerId];
        if (offer.maker == address(0)) revert OfferNotFound(offerId);
        if (offer.status != OfferStatus.Open) revert OfferNotOpen(offerId);
        if (block.timestamp <= offer.expiresAt) revert OfferNotExpired(offerId);

        offer.status = OfferStatus.Expired;
        _pushAsset(offer.offerAsset, offer.maker);

        emit OfferExpired(offerId);
    }

    /// @notice Read one offer. Reverts for ids that were never created.
    function getOffer(uint256 offerId) external view returns (Offer memory) {
        if (_offers[offerId].maker == address(0)) revert OfferNotFound(offerId);
        return _offers[offerId];
    }

    /// @notice Number of offers ever created (also the next offer id).
    function offerCount() external view returns (uint256) {
        return _nextOfferId;
    }

    /// @notice Required so the contract can receive NFTs via safeTransferFrom.
    /// @dev Returns the selector only; no state change, no external call.
    function onERC721Received(address, address, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC721Receiver.onERC721Received.selector;
    }

    // ---- internal helpers ----

    /// @dev Shape-check one asset leg. Reverts on zero addresses, zero
    ///      amounts where an amount is required, or a token address on a
    ///      BNB leg.
    function _validateAsset(Asset calldata asset) internal pure {
        if (asset.assetType == AssetType.BNB) {
            if (asset.token != address(0)) {
                revert InvalidAsset("BNB leg must use address(0)");
            }
            if (asset.amount == 0) revert InvalidAsset("BNB amount is 0");
        } else if (asset.assetType == AssetType.ERC721) {
            if (asset.token == address(0)) {
                revert InvalidAsset("ERC721 token is address(0)");
            }
            if (asset.amount != 0) {
                revert InvalidAsset("ERC721 leg must have amount 0");
            }
        } else {
            if (asset.token == address(0)) {
                revert InvalidAsset("ERC20 token is address(0)");
            }
            if (asset.amount == 0) revert InvalidAsset("ERC20 amount is 0");
        }
    }

    /// @dev True when both legs describe the exact same asset — a swap
    ///      with yourself for the same thing. Same collection but a
    ///      different tokenId is a real trade and is allowed.
    function _assetsIdentical(Asset calldata a, Asset calldata b)
        internal
        pure
        returns (bool)
    {
        if (a.assetType != b.assetType) return false;
        if (a.token != b.token) return false;
        if (a.assetType == AssetType.ERC721) return a.tokenId == b.tokenId;
        return true;
    }

    /// @dev Move an asset from `from` into escrow (this contract).
    ///      BNB arrives as msg.value, so a BNB leg is a no-op here —
    ///      the caller already checked msg.value matches.
    function _pullAsset(Asset memory asset, address from) internal {
        if (asset.assetType == AssetType.ERC721) {
            IERC721(asset.token).safeTransferFrom(from, address(this), asset.tokenId);
        } else if (asset.assetType == AssetType.ERC20) {
            _safeErc20TransferFrom(asset.token, from, address(this), asset.amount);
        }
        // BNB: already received as msg.value.
    }

    /// @dev Move an asset from `from` straight to `to` (used for the
    ///      taker's leg on accept: taker -> maker, no escrow hop).
    ///      For a BNB leg the taker sent the value as msg.value, so the
    ///      contract forwards it to `to` from its own balance.
    function _pullAssetFrom(Asset memory asset, address from, address to) internal {
        if (asset.assetType == AssetType.ERC721) {
            IERC721(asset.token).safeTransferFrom(from, to, asset.tokenId);
        } else if (asset.assetType == AssetType.ERC20) {
            _safeErc20TransferFrom(asset.token, from, to, asset.amount);
        } else {
            _sendBnb(to, asset.amount);
        }
    }

    /// @dev Move an asset the contract holds out to `to`. For a BNB leg
    ///      this sends contract balance (escrowed BNB on create, or the
    ///      taker's msg.value on accept).
    function _pushAsset(Asset memory asset, address to) internal {
        if (asset.assetType == AssetType.ERC721) {
            IERC721(asset.token).safeTransferFrom(address(this), to, asset.tokenId);
        } else if (asset.assetType == AssetType.ERC20) {
            _safeErc20Transfer(asset.token, to, asset.amount);
        } else {
            _sendBnb(to, asset.amount);
        }
    }

    /// @dev ERC20 transferFrom that also accepts tokens which return
    ///      nothing (no return value) instead of a bool.
    function _safeErc20TransferFrom(address token, address from, address to, uint256 amount)
        internal
    {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transferFrom.selector, from, to, amount)
        );
        if (!ok) revert InvalidAsset("ERC20 transferFrom failed");
        if (data.length > 0 && !abi.decode(data, (bool))) {
            revert InvalidAsset("ERC20 transferFrom returned false");
        }
    }

    /// @dev ERC20 transfer that also accepts tokens which return nothing.
    function _safeErc20Transfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!ok) revert InvalidAsset("ERC20 transfer failed");
        if (data.length > 0 && !abi.decode(data, (bool))) {
            revert InvalidAsset("ERC20 transfer returned false");
        }
    }

    /// @dev Send BNB with a low-level call (transfer/send have fixed gas
    ///      and break on smart-contract recipients). Reverts on failure.
    function _sendBnb(address to, uint256 amount) internal {
        (bool ok, ) = payable(to).call{value: amount}("");
        if (!ok) revert BnbTransferFailed(to, amount);
    }
}
