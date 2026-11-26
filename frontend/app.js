// OTC Swap frontend — BSC testnet (chain 97).
// Static page, no build step. Talks to SwapEscrow via window.ethereum
// (MetaMask / Rabby / Binance Wallet) and a public RPC for reads.
(function () {
  'use strict';

  var CONTRACT_ADDRESS = '0xF61dA271eA53b1d2802a0Ac28fc65b730d6B4d4A';
  var CHAIN_ID = 97;
  var RPC_URL = 'https://data-seed-prebsc-1-s1.binance.org:8545';
  var BSCSCAN = 'https://testnet.bscscan.com/address/' + CONTRACT_ADDRESS;
  var BSC_TESTNET_PARAMS = {
    chainId: '0x61',
    chainName: 'BNB Smart Chain Testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: [RPC_URL],
    blockExplorerUrls: ['https://testnet.bscscan.com']
  };

  var ERC721_ABI = [
    'function approve(address to, uint256 tokenId)',
    'function getApproved(uint256 tokenId) view returns (address)',
    'function ownerOf(uint256 tokenId) view returns (address)',
    'function tokenURI(uint256 tokenId) view returns (string)'
  ];
  var ERC20_ABI = [
    'function approve(address spender, uint256 amount)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function balanceOf(address owner) view returns (uint256)',
    'function name() view returns (string)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)'
  ];

  // 0 = BNB, 1 = ERC721, 2 = ERC20 — matches SwapEscrow.AssetType.
  var TYPE_BNB = 0, TYPE_NFT = 1, TYPE_ERC20 = 2;
  var STATUS = ['Open', 'Completed', 'Cancelled', 'Expired'];

  var abi = null;
  var readProvider = null;
  var readContract = null;
  var signer = null;
  var signerAddress = null;
  var writeContract = null;
  var currentFilter = 'open';
  var offersCache = [];
  var metaCache = {}; // "token:id" -> {name, image}
  var erc20Cache = {}; // token -> {name, symbol, decimals}

  function $(id) { return document.getElementById(id); }
  function short(addr) { return addr ? addr.slice(0, 6) + '…' + addr.slice(-4) : ''; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function setStatus(msg, kind) {
    var el = $('status');
    el.textContent = msg || '';
    el.className = kind || '';
  }
  function ipfsToHttp(u) {
    if (!u) return '';
    if (u.indexOf('ipfs://') === 0) return 'https://ipfs.io/ipfs/' + u.slice(7);
    return u;
  }

  async function loadAbi() {
    var res = await fetch('abi.json');
    abi = await res.json();
  }

  function initRead() {
    readProvider = new ethers.JsonRpcProvider(RPC_URL);
    readContract = new ethers.Contract(CONTRACT_ADDRESS, abi, readProvider);
  }

  // ---------- asset helpers ----------

  function readSide(prefix) {
    var type = Number($(prefix + 'Type').value);
    if (type === TYPE_NFT) {
      return {
        assetType: TYPE_NFT,
        token: $(prefix + 'Token').value.trim(),
        tokenId: $(prefix + 'TokenId').value.trim(),
        amount: '0'
      };
    }
    if (type === TYPE_BNB) {
      return { assetType: TYPE_BNB, token: ethers.ZeroAddress, tokenId: '0', amount: $(prefix + 'Amount').value.trim() };
    }
    return {
      assetType: TYPE_ERC20,
      token: $(prefix + 'Erc20Token').value.trim(),
      tokenId: '0',
      amount: $(prefix + 'Erc20Amount').value.trim()
    };
  }

  function validateAsset(a, side) {
    if (a.assetType === TYPE_NFT) {
      if (!ethers.isAddress(a.token)) throw new Error(side + ': NFT contract address is not valid.');
      if (!/^\d+$/.test(a.tokenId)) throw new Error(side + ': token ID must be a whole number.');
    } else if (a.assetType === TYPE_BNB) {
      if (!a.amount || isNaN(Number(a.amount)) || Number(a.amount) <= 0) throw new Error(side + ': BNB amount must be greater than 0.');
    } else {
      if (!ethers.isAddress(a.token)) throw new Error(side + ': token contract address is not valid.');
      if (!a.amount || isNaN(Number(a.amount)) || Number(a.amount) <= 0) throw new Error(side + ': token amount must be greater than 0.');
    }
  }

  function assetsIdentical(a, b) {
    if (a.assetType !== b.assetType) return false;
    if (a.token.toLowerCase() !== b.token.toLowerCase()) return false;
    if (a.assetType === TYPE_NFT) return a.tokenId === b.tokenId;
    return true;
  }

  async function erc20Meta(token) {
    var key = token.toLowerCase();
    if (erc20Cache[key]) return erc20Cache[key];
    var meta = { name: '', symbol: '', decimals: 18 };
    try {
      var c = new ethers.Contract(token, ERC20_ABI, readProvider);
      var results = await Promise.allSettled([c.name(), c.symbol(), c.decimals()]);
      if (results[0].status === 'fulfilled') meta.name = results[0].value;
      if (results[1].status === 'fulfilled') meta.symbol = results[1].value;
      if (results[2].status === 'fulfilled') meta.decimals = Number(results[2].value);
    } catch (e) { /* fall back to defaults */ }
    erc20Cache[key] = meta;
    return meta;
  }

  async function nftMeta(token, tokenId) {
    var key = token.toLowerCase() + ':' + tokenId;
    if (metaCache[key]) return metaCache[key];
    var meta = { name: '', image: '' };
    try {
      var c = new ethers.Contract(token, ERC721_ABI, readProvider);
      var uri = await c.tokenURI(tokenId);
      var url = ipfsToHttp(uri);
      if (url) {
        var ctrl = new AbortController();
        var timer = setTimeout(function () { ctrl.abort(); }, 5000);
        var res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);
        var json = await res.json();
        meta.name = json.name || '';
        meta.image = ipfsToHttp(json.image || '');
      }
    } catch (e) { /* no metadata — show contract + id instead */ }
    metaCache[key] = meta;
    return meta;
  }

  function assetToTuple(a) {
    // [assetType, token, tokenId, amount] — amount already in base units.
    return [a.assetType, a.token, a.tokenId, a.amount];
  }

  async function describeAsset(a) {
    if (a.assetType === TYPE_BNB) {
      return { text: ethers.formatEther(a.amount) + ' BNB', image: '' };
    }
    if (a.assetType === TYPE_NFT) {
      var meta = await nftMeta(a.token, a.tokenId.toString());
      var label = meta.name ? meta.name + ' (#' + a.tokenId + ')' : 'NFT #' + a.tokenId;
      return { text: label + ' · ' + short(a.token), image: meta.image };
    }
    var m = await erc20Meta(a.token);
    var sym = m.symbol || short(a.token);
    return { text: ethers.formatUnits(a.amount, m.decimals) + ' ' + sym, image: '' };
  }

  // ---------- wallet ----------

  async function connect() {
    if (typeof window.ethereum === 'undefined') {
      setStatus('No wallet found in this browser. Install MetaMask, Rabby or Binance Wallet, then try again.', 'err');
      return;
    }
    try {
      var bp = new ethers.BrowserProvider(window.ethereum);
      var network = await bp.getNetwork();
      if (Number(network.chainId) !== CHAIN_ID) {
        try {
          await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BSC_TESTNET_PARAMS.chainId }] });
        } catch (switchErr) {
          if (switchErr && switchErr.code === 4902) {
            await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [BSC_TESTNET_PARAMS] });
          } else { throw switchErr; }
        }
        bp = new ethers.BrowserProvider(window.ethereum);
      }
      signer = await bp.getSigner();
      signerAddress = await signer.getAddress();
      writeContract = new ethers.Contract(CONTRACT_ADDRESS, abi, signer);
      $('connectBtn').textContent = short(signerAddress);
      $('netBadge').textContent = 'BSC testnet · ' + short(signerAddress);
      $('netBadge').className = 'badge open';
      setStatus('Connected as ' + signerAddress, 'ok');
      loadBoard();
    } catch (e) {
      setStatus('Connect failed: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  function requireSigner() {
    if (!signer || !writeContract) throw new Error('Connect your wallet first.');
    return writeContract;
  }

  async function ensureNftApproval(nft, tokenId, owner) {
    var c = new ethers.Contract(nft, ERC721_ABI, signer);
    var approved = await c.getApproved(tokenId);
    if (approved.toLowerCase() === CONTRACT_ADDRESS.toLowerCase()) return;
    setStatus('Approving this one NFT for the escrow contract (per-token only)…');
    var tx = await c.approve(CONTRACT_ADDRESS, tokenId);
    await tx.wait();
  }

  async function ensureErc20Approval(token, amount, owner) {
    var c = new ethers.Contract(token, ERC20_ABI, signer);
    var allowed = await c.allowance(owner, CONTRACT_ADDRESS);
    if (allowed >= amount) return;
    setStatus('Approving exactly this token amount for the escrow contract…');
    var tx = await c.approve(CONTRACT_ADDRESS, amount);
    await tx.wait();
  }

  // ---------- create offer ----------

  async function createOffer() {
    var btn = $('createBtn');
    try {
      var contract = requireSigner();
      var offerRaw = readSide('offer');
      var wantRaw = readSide('want');
      validateAsset(offerRaw, 'Offer');
      validateAsset(wantRaw, 'Want');

      // Convert amounts to base units.
      var offer = { assetType: offerRaw.assetType, token: offerRaw.token, tokenId: offerRaw.tokenId, amount: 0n };
      var want = { assetType: wantRaw.assetType, token: wantRaw.token, tokenId: wantRaw.tokenId, amount: 0n };
      if (offerRaw.assetType === TYPE_BNB) offer.amount = ethers.parseEther(offerRaw.amount);
      else if (offerRaw.assetType === TYPE_ERC20) offer.amount = ethers.parseUnits(offerRaw.amount, (await erc20Meta(offerRaw.token)).decimals);
      else offer.tokenId = BigInt(offerRaw.tokenId);
      if (wantRaw.assetType === TYPE_BNB) want.amount = ethers.parseEther(wantRaw.amount);
      else if (wantRaw.assetType === TYPE_ERC20) want.amount = ethers.parseUnits(wantRaw.amount, (await erc20Meta(wantRaw.token)).decimals);
      else want.tokenId = BigInt(wantRaw.tokenId);
      if (offerRaw.assetType === TYPE_NFT) offer.tokenId = BigInt(offerRaw.tokenId);
      if (wantRaw.assetType === TYPE_NFT) want.tokenId = BigInt(wantRaw.tokenId);
      if (assetsIdentical(
        { assetType: offer.assetType, token: offer.token, tokenId: offer.tokenId.toString() },
        { assetType: want.assetType, token: want.token, tokenId: want.tokenId.toString() }
      )) throw new Error('Offer and want are the same asset — a swap needs two different sides.');

      btn.disabled = true;
      // Approve the offer side first (per-token / exact amount only).
      if (offer.assetType === TYPE_NFT) {
        var nft = new ethers.Contract(offer.token, ERC721_ABI, readProvider);
        var owner = await nft.ownerOf(offer.tokenId);
        if (owner.toLowerCase() !== signerAddress.toLowerCase()) throw new Error('You do not own that NFT (owner is ' + short(owner) + ').');
        await ensureNftApproval(offer.token, offer.tokenId, signerAddress);
      } else if (offer.assetType === TYPE_ERC20) {
        var tok = new ethers.Contract(offer.token, ERC20_ABI, readProvider);
        var bal = await tok.balanceOf(signerAddress);
        if (bal < offer.amount) throw new Error('You do not hold enough of that token.');
        await ensureErc20Approval(offer.token, offer.amount, signerAddress);
      }

      var value = offer.assetType === TYPE_BNB ? offer.amount : 0n;
      setStatus('Creating the offer — confirm in your wallet…');
      var tx = await contract.createOffer(assetToTuple(offer), assetToTuple(want), { value: value });
      setStatus('Offer sent, waiting for confirmation…');
      var receipt = await tx.wait();
      var offerId = null;
      for (var i = 0; i < receipt.logs.length; i++) {
        try {
          var parsed = contract.interface.parseLog(receipt.logs[i]);
          if (parsed && parsed.name === 'OfferCreated') { offerId = parsed.args.offerId.toString(); break; }
        } catch (e) { /* not our event */ }
      }
      if (offerId === null) offerId = (Number(await readContract.offerCount()) - 1).toString();
      var link = location.origin + location.pathname + '?offer=' + offerId;
      var box = $('createdLink');
      box.classList.remove('hidden');
      box.innerHTML = 'Offer #' + esc(offerId) + ' created. Private link: <a class="mono" href="' + esc(link) + '">' + esc(link) + '</a> ' +
        '<button class="ghost" id="copyLinkBtn">Copy link</button>';
      $('copyLinkBtn').onclick = function () {
        if (navigator.clipboard) navigator.clipboard.writeText(link);
        setStatus('Link copied.', 'ok');
      };
      setStatus('Offer #' + offerId + ' created and locked in escrow. It expires in 24h.', 'ok');
      loadBoard();
    } catch (e) {
      setStatus('Create failed: ' + (e && e.message ? e.message : e), 'err');
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- board ----------

  function expiryText(expiresAt) {
    var now = Math.floor(Date.now() / 1000);
    var diff = Number(expiresAt) - now;
    if (diff <= 0) return 'expired';
    var h = Math.floor(diff / 3600), m = Math.floor((diff % 3600) / 60);
    return h > 0 ? ('expires in ' + h + 'h ' + m + 'm') : ('expires in ' + m + 'm');
  }

  async function loadBoard() {
    var board = $('board');
    try {
      var count = Number(await readContract.offerCount());
      var offers = [];
      for (var i = 0; i < count; i++) {
        var o = await readContract.getOffer(i);
        offers.push({
          id: i,
          maker: o.maker,
          offerAsset: { assetType: Number(o.offerAsset.assetType), token: o.offerAsset.token, tokenId: o.offerAsset.tokenId, amount: o.offerAsset.amount },
          wantAsset: { assetType: Number(o.wantAsset.assetType), token: o.wantAsset.token, tokenId: o.wantAsset.tokenId, amount: o.wantAsset.amount },
          expiresAt: o.expiresAt,
          status: Number(o.status)
        });
      }
      offers.reverse(); // newest first
      offersCache = offers;
      renderBoard();
    } catch (e) {
      board.innerHTML = '<p class="muted">Could not load offers: ' + esc(e && e.message ? e.message : e) + '</p>';
    }
  }

  function renderBoard() {
    var board = $('board');
    var params = new URLSearchParams(location.search);
    var focusId = params.get('offer');
    var list = offersCache.filter(function (o) {
      if (focusId !== null && String(o.id) !== focusId) return false;
      if (currentFilter === 'open') return o.status === 0 && Number(o.expiresAt) > Math.floor(Date.now() / 1000);
      if (currentFilter === 'mine') return signerAddress && o.maker.toLowerCase() === signerAddress.toLowerCase();
      return true;
    });
    if (list.length === 0) {
      board.innerHTML = '<p class="muted">No offers match this view yet. Create the first one above.</p>';
      return;
    }
    board.innerHTML = '';
    list.forEach(function (o) {
      var card = document.createElement('div');
      card.className = 'card';
      card.id = 'offer-' + o.id;
      var badge = o.status === 0
        ? (Number(o.expiresAt) > Math.floor(Date.now() / 1000) ? '<span class="badge open">Open</span>' : '<span class="badge expired">Expired</span>')
        : '<span class="badge done">' + STATUS[o.status] + '</span>';
      card.innerHTML =
        '<div class="row" style="justify-content:space-between"><span class="mono">Offer #' + o.id + '</span>' + badge + '</div>' +
        '<div class="swap" style="margin:8px 0"><span class="asset" data-asset="offer"></span><span class="arrow">→</span><span class="asset" data-asset="want"></span></div>' +
        '<div class="muted">Maker: <span class="mono">' + esc(short(o.maker)) + '</span> · ' + esc(expiryText(o.expiresAt)) +
        ' · <a href="' + BSCSCAN + '" target="_blank" rel="noopener">contract</a>' +
        ' · <a href="' + esc(location.origin + location.pathname + '?offer=' + o.id) + '">link</a></div>' +
        '<div class="row" style="margin-top:10px" data-actions></div>';
      board.appendChild(card);
      fillAsset(card.querySelector('[data-asset="offer"]'), o.offerAsset);
      fillAsset(card.querySelector('[data-asset="want"]'), o.wantAsset);
      var actions = card.querySelector('[data-actions]');
      var expired = Number(o.expiresAt) <= Math.floor(Date.now() / 1000);
      if (o.status === 0 && !expired) {
        var acceptBtn = document.createElement('button');
        acceptBtn.textContent = 'Accept swap';
        acceptBtn.onclick = function () { acceptOffer(o.id); };
        actions.appendChild(acceptBtn);
      }
      if (o.status === 0 && signerAddress && o.maker.toLowerCase() === signerAddress.toLowerCase()) {
        var cancelBtn = document.createElement('button');
        cancelBtn.textContent = 'Cancel';
        cancelBtn.className = 'danger';
        cancelBtn.onclick = function () { cancelOffer(o.id); };
        actions.appendChild(cancelBtn);
      }
      if (o.status === 0 && expired) {
        var expireBtn = document.createElement('button');
        expireBtn.textContent = 'Close expired offer (refund maker)';
        expireBtn.className = 'ghost';
        expireBtn.onclick = function () { expireOffer(o.id); };
        actions.appendChild(expireBtn);
      }
    });
    if (focusId !== null) {
      var el = document.getElementById('offer-' + focusId);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  async function fillAsset(el, a) {
    try {
      var d = await describeAsset(a);
      el.innerHTML = (d.image ? '<img class="thumb" src="' + esc(d.image) + '" alt="">' : '') + '<span>' + esc(d.text) + '</span>';
    } catch (e) {
      el.textContent = a.assetType === 0 ? ethers.formatEther(a.amount) + ' BNB' : short(a.token);
    }
  }

  async function acceptOffer(offerId) {
    try {
      var contract = requireSigner();
      var o = offersCache.find(function (x) { return x.id === offerId; }) || await readContract.getOffer(offerId).then(function (r) {
        return { id: offerId, maker: r.maker, offerAsset: r.offerAsset, wantAsset: { assetType: Number(r.wantAsset.assetType), token: r.wantAsset.token, tokenId: r.wantAsset.tokenId, amount: r.wantAsset.amount }, expiresAt: r.expiresAt, status: Number(r.status) };
      });
      var want = o.wantAsset;
      if (want.assetType === TYPE_NFT) {
        var nft = new ethers.Contract(want.token, ERC721_ABI, readProvider);
        var owner = await nft.ownerOf(want.tokenId);
        if (owner.toLowerCase() !== signerAddress.toLowerCase()) throw new Error('You do not own the NFT this offer wants (owner is ' + short(owner) + ').');
        await ensureNftApproval(want.token, want.tokenId, signerAddress);
      } else if (want.assetType === TYPE_ERC20) {
        var tok = new ethers.Contract(want.token, ERC20_ABI, readProvider);
        var bal = await tok.balanceOf(signerAddress);
        if (bal < want.amount) throw new Error('You do not hold enough of the token this offer wants.');
        await ensureErc20Approval(want.token, want.amount, signerAddress);
      }
      var value = want.assetType === TYPE_BNB ? want.amount : 0n;
      setStatus('Accepting offer #' + offerId + ' — confirm in your wallet…');
      var tx = await contract.acceptOffer(offerId, { value: value });
      await tx.wait();
      setStatus('Swap complete — offer #' + offerId + ' accepted.', 'ok');
      loadBoard();
    } catch (e) {
      setStatus('Accept failed: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  async function cancelOffer(offerId) {
    try {
      var contract = requireSigner();
      setStatus('Cancelling offer #' + offerId + '…');
      var tx = await contract.cancelOffer(offerId);
      await tx.wait();
      setStatus('Offer #' + offerId + ' cancelled, your asset was refunded.', 'ok');
      loadBoard();
    } catch (e) {
      setStatus('Cancel failed: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  async function expireOffer(offerId) {
    try {
      var contract = requireSigner();
      setStatus('Closing expired offer #' + offerId + '…');
      var tx = await contract.expireOffer(offerId);
      await tx.wait();
      setStatus('Offer #' + offerId + ' closed, maker refunded.', 'ok');
      loadBoard();
    } catch (e) {
      setStatus('Expire failed: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  // ---------- form wiring ----------

  function toggleSide(prefix) {
    var type = Number($(prefix + 'Type').value);
    $(prefix + 'NftFields').classList.toggle('hidden', type !== TYPE_NFT);
    $(prefix + 'BnbFields').classList.toggle('hidden', type !== TYPE_BNB);
    $(prefix + 'Erc20Fields').classList.toggle('hidden', type !== TYPE_ERC20);
  }

  function bindErc20Meta(prefix) {
    var input = $(prefix + 'Erc20Token');
    var metaEl = $(prefix + 'Erc20Meta');
    input.addEventListener('change', async function () {
      var token = input.value.trim();
      if (!ethers.isAddress(token)) { metaEl.textContent = ''; return; }
      var m = await erc20Meta(token);
      metaEl.textContent = m.symbol ? (m.name ? m.name + ' (' + m.symbol + ')' : m.symbol) + ' · ' + m.decimals + ' decimals' : 'Token found, ' + m.decimals + ' decimals assumed';
    });
  }

  async function boot() {
    $('contractLink').textContent = short(CONTRACT_ADDRESS);
    $('contractLink').href = BSCSCAN;
    if (typeof ethers === 'undefined') {
      $('board').innerHTML = '<p class="muted">Could not load the ethers library (CDN). Check your connection and reload.</p>';
      return;
    }
    try {
      await loadAbi();
      initRead();
    } catch (e) {
      $('board').innerHTML = '<p class="muted">Could not load the contract ABI: ' + esc(e.message) + '</p>';
      return;
    }
    $('connectBtn').addEventListener('click', connect);
    $('createBtn').addEventListener('click', createOffer);
    $('refreshBtn').addEventListener('click', loadBoard);
    $('offerType').addEventListener('change', function () { toggleSide('offer'); });
    $('wantType').addEventListener('change', function () { toggleSide('want'); });
    bindErc20Meta('offer');
    bindErc20Meta('want');
    document.querySelectorAll('.tabs button[data-filter]').forEach(function (b) {
      b.addEventListener('click', function () {
        currentFilter = b.getAttribute('data-filter');
        document.querySelectorAll('.tabs button[data-filter]').forEach(function (x) { x.classList.remove('active'); });
        b.classList.add('active');
        renderBoard();
      });
    });
    if (window.ethereum) {
      window.ethereum.on('accountsChanged', function () { location.reload(); });
      window.ethereum.on('chainChanged', function () { location.reload(); });
      // If already connected, pick up the account silently.
      try {
        var bp = new ethers.BrowserProvider(window.ethereum);
        var accounts = await bp.listAccounts();
        if (accounts.length > 0) await connect();
      } catch (e) { /* stay disconnected */ }
    }
    toggleSide('offer');
    toggleSide('want');
    loadBoard();
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
