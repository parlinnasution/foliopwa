#!/usr/bin/env python3
"""
FolioPWA v2 — FastAPI + SQLite + Real Prices + SSE
Real prices: Yahoo Finance (stocks/ETF) + CoinGecko (crypto)
Deep insights: news sentiment + macro + portfolio-aware consultant logic
"""

import asyncio, json, sqlite3, time, re, os
from contextlib import asynccontextmanager
from typing import AsyncGenerator, Optional
from datetime import datetime, timezone

import aiohttp
from fastapi import FastAPI, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

# ─── Database ─────────────────────────────────────────────────────────────────

DB_PATH = "data.db"

def get_db():
    db = sqlite3.connect(DB_PATH, check_same_thread=False)
    db.row_factory = sqlite3.Row
    return db

def init_db():
    db = get_db()
    db.executescript("""
    CREATE TABLE IF NOT EXISTS holdings (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol    TEXT NOT NULL,
        name      TEXT NOT NULL,
        type      TEXT NOT NULL DEFAULT 'stock',
        qty       REAL NOT NULL,
        avg_buy   REAL NOT NULL,
        color     TEXT NOT NULL DEFAULT '#38bdf8',
        icon      TEXT NOT NULL DEFAULT '',
        created_at INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE TABLE IF NOT EXISTS sells (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        holding_id INTEGER,
        symbol     TEXT NOT NULL,
        name       TEXT NOT NULL,
        qty_sold   REAL NOT NULL,
        sell_price REAL NOT NULL,
        avg_buy    REAL NOT NULL,
        realized_pnl REAL NOT NULL,
        sold_at    INTEGER DEFAULT (strftime('%s','now'))
    );
    """)
    if db.execute("SELECT COUNT(*) FROM holdings").fetchone()[0] == 0:
        demo = [
            ("BTC",  "Bitcoin",    "crypto", 0.42, 38200, "#f7931a", "₿"),
            ("ETH",  "Ethereum",   "crypto", 3.5,  2100,  "#627eea", "Ξ"),
            ("AAPL", "Apple Inc.", "stock",  15,   162.5, "#555555", ""),
            ("NVDA", "NVIDIA",     "stock",  8,    480,   "#76b900", "N"),
            ("SPY",  "S&P 500 ETF","etf",    10,   420,   "#0077cc", "S"),
        ]
        db.executemany(
            "INSERT INTO holdings (symbol,name,type,qty,avg_buy,color,icon) VALUES (?,?,?,?,?,?,?)",
            demo
        )
        db.commit()
    db.close()

init_db()

# ─── Price cache ───────────────────────────────────────────────────────────────

_price_cache: dict[str, float] = {}
_price_updated: float = 0.0
_subscribers: list[asyncio.Queue] = []

CRYPTO_IDS = {
    "BTC": "bitcoin", "ETH": "ethereum", "BNB": "binancecoin",
    "SOL": "solana", "XRP": "ripple", "ADA": "cardano",
    "DOGE": "dogecoin", "DOT": "polkadot", "AVAX": "avalanche-2",
    "MATIC": "matic-network", "LINK": "chainlink", "UNI": "uniswap",
    "LTC": "litecoin", "BCH": "bitcoin-cash", "ATOM": "cosmos",
    "NEAR": "near", "OP": "optimism", "ARB": "arbitrum",
}

async def fetch_prices_for_symbols(symbols: list[str]) -> dict[str, float]:
    prices: dict[str, float] = {}
    crypto_syms = [s for s in symbols if s.upper() in CRYPTO_IDS]
    stock_syms  = [s for s in symbols if s.upper() not in CRYPTO_IDS]

    async with aiohttp.ClientSession(
        timeout=aiohttp.ClientTimeout(total=10),
        headers={"User-Agent": "Mozilla/5.0 FolioPWA/2.0"}
    ) as session:
        if crypto_syms:
            ids = ",".join(CRYPTO_IDS[s.upper()] for s in crypto_syms if s.upper() in CRYPTO_IDS)
            try:
                url = f"https://api.coingecko.com/api/v3/simple/price?ids={ids}&vs_currencies=usd"
                async with session.get(url) as r:
                    if r.status == 200:
                        data = await r.json()
                        for sym in crypto_syms:
                            cg_id = CRYPTO_IDS.get(sym.upper())
                            if cg_id and cg_id in data:
                                prices[sym.upper()] = float(data[cg_id]["usd"])
            except Exception as e:
                print(f"[CoinGecko error] {e}")

        for sym in stock_syms:
            try:
                url = f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?interval=1d&range=1d"
                async with session.get(url) as r:
                    if r.status == 200:
                        data = await r.json()
                        meta = data.get("chart", {}).get("result", [{}])[0].get("meta", {})
                        price = meta.get("regularMarketPrice") or meta.get("previousClose")
                        if price:
                            prices[sym.upper()] = float(price)
            except Exception as e:
                print(f"[Yahoo error] {sym}: {e}")

    return prices


async def refresh_prices():
    global _price_cache, _price_updated
    db = get_db()
    symbols = [r[0] for r in db.execute("SELECT DISTINCT symbol FROM holdings").fetchall()]
    db.close()
    if not symbols:
        return
    fresh = await fetch_prices_for_symbols(symbols)
    if fresh:
        _price_cache.update(fresh)
        _price_updated = time.time()
        print(f"[prices] updated {len(fresh)}/{len(symbols)} symbols: {fresh}")


# ─── Exchange Rate ──────────────────────────────────────────────────────────────

_fx_cache: dict = {"rate": 16250.0, "updated": 0.0}  # fallback IDR rate

async def fetch_usd_idr() -> float:
    """Fetch live USD→IDR rate. Falls back to cached/default if unavailable."""
    global _fx_cache
    # Only refresh if older than 1 hour
    if time.time() - _fx_cache["updated"] < 3600 and _fx_cache["updated"] > 0:
        return _fx_cache["rate"]
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8)) as session:
            # Try exchangerate-api (free tier, no key needed for some endpoints)
            url = "https://open.er-api.com/v6/latest/USD"
            async with session.get(url) as r:
                if r.status == 200:
                    data = await r.json()
                    rate = data.get("rates", {}).get("IDR")
                    if rate:
                        _fx_cache = {"rate": float(rate), "updated": time.time()}
                        print(f"[FX] USD/IDR = {rate}")
                        return float(rate)
    except Exception as e:
        print(f"[FX error] {e}")
    # fallback: use last known
    return _fx_cache["rate"]


# ─── News fetcher ──────────────────────────────────────────────────────────────

_news_cache: dict[str, dict] = {}  # symbol -> {headlines: [], updated: float}

MACRO_CONTEXT = {
    "fed": "Fed holding rates steady in 2026, market pricing cuts in H2. Dollar (DXY) trending lower.",
    "btc_cycle": "Bitcoin post-halving cycle (halved April 2024). Historically 12–18 months of bull run follows. Spot ETF inflows from BlackRock/Fidelity accelerating.",
    "ai_theme": "AI infrastructure buildout driving hyperscaler capex — bullish for semiconductor names (NVDA, AMD). Long-term secular trend intact.",
    "macro_risk": "Geopolitical tensions + US debt ceiling uncertainty create occasional risk-off episodes. Crypto correlates with Nasdaq in risk-off.",
    "emerging": "Indonesian Rupiah (IDR) at ~16,200–16,500/USD range; BI holding rates to support currency.",
}

async def fetch_news_headlines(symbol: str, asset_type: str) -> list[str]:
    """Fetch recent headlines for a symbol from Yahoo Finance RSS."""
    global _news_cache
    cached = _news_cache.get(symbol, {})
    if time.time() - cached.get("updated", 0) < 300:  # 5 min cache
        return cached.get("headlines", [])

    headlines = []
    try:
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=8),
            headers={"User-Agent": "Mozilla/5.0 FolioPWA/2.0"}
        ) as session:
            if asset_type == "crypto":
                # For crypto, use CoinGecko news or Yahoo Finance
                url = f"https://feeds.finance.yahoo.com/rss/2.0/headline?s={symbol}-USD&region=US&lang=en-US"
            else:
                url = f"https://feeds.finance.yahoo.com/rss/2.0/headline?s={symbol}&region=US&lang=en-US"

            async with session.get(url) as r:
                if r.status == 200:
                    text = await r.text()
                    # Parse titles from RSS
                    titles = re.findall(r"<title><!\[CDATA\[(.*?)\]\]></title>", text)
                    if not titles:
                        titles = re.findall(r"<title>(.*?)</title>", text)
                    # Skip the feed title (first item)
                    headlines = [t.strip() for t in titles[1:8] if t.strip() and len(t) > 10]
    except Exception as e:
        print(f"[News error] {symbol}: {e}")

    _news_cache[symbol] = {"headlines": headlines, "updated": time.time()}
    return headlines


# ─── Deep Consultant Insight Engine ──────────────────────────────────────────

def analyze_sentiment(headlines: list[str]) -> tuple[str, list[str]]:
    """Scan headlines for bullish/bearish signals. Returns (sentiment, key_points)."""
    bull_words = ["surge", "soar", "rally", "beat", "record", "upgrade", "buy", "bull",
                  "growth", "profit", "gain", "breakout", "milestone", "strong", "positive",
                  "inflow", "adoption", "demand", "outperform", "raise", "target", "boost"]
    bear_words = ["drop", "fall", "crash", "miss", "downgrade", "sell", "bear", "loss",
                  "decline", "risk", "concern", "weak", "negative", "outflow", "cut",
                  "layoff", "lawsuit", "regulation", "ban", "underperform", "lower"]

    bull_score = 0
    bear_score = 0
    key_points = []

    for h in headlines[:6]:
        hl = h.lower()
        b = sum(1 for w in bull_words if w in hl)
        bx = sum(1 for w in bear_words if w in hl)
        bull_score += b
        bear_score += bx
        if b > bx and b > 0:
            key_points.append(f"↑ {h[:80]}")
        elif bx > b and bx > 0:
            key_points.append(f"↓ {h[:80]}")

    if bull_score > bear_score + 1:
        return "bullish", key_points[:3]
    elif bear_score > bull_score + 1:
        return "bearish", key_points[:3]
    return "mixed", key_points[:2]


def get_portfolio_weight(value: float, total_value: float) -> str:
    if total_value <= 0:
        return "unknown weight"
    pct = value / total_value * 100
    if pct > 50:
        return f"dominant position ({pct:.0f}% of portfolio — highly concentrated)"
    if pct > 25:
        return f"large position ({pct:.0f}% of portfolio)"
    if pct > 10:
        return f"mid-sized position ({pct:.0f}% of portfolio)"
    return f"small position ({pct:.0f}% of portfolio)"


def get_redeployment_hint(symbol: str, all_holdings: list[dict], pnl_pct: float) -> str:
    """Suggest where profits could go based on cross-portfolio analysis."""
    # Find underweight / underperforming holdings that might be worth adding
    candidates = []
    for h in all_holdings:
        if h["symbol"] == symbol:
            continue
        h_pnl = h.get("pnl_pct", 0)
        h_weight = h.get("weight_pct", 0)
        # Flag as redeployment candidate if: small position + not in big loss + bullish asset type
        if h_weight < 15 and h_pnl > -20:
            candidates.append(h)

    if not candidates:
        return ""

    # Prioritize: stock/ETF in AI/tech theme, or crypto with positive momentum
    for c in candidates:
        sym = c["symbol"]
        if sym in ("NVDA", "AMD", "MSFT", "GOOGL") and c.get("pnl_pct", 0) < 30:
            return f"Profits could be redeployed into {sym} — AI cycle still early, your current {sym} position is undersized relative to the opportunity."
        if sym == "SPY" and c.get("pnl_pct", 0) < 20:
            return f"Partial profits into {sym} adds broad market exposure and reduces single-asset risk."
        if sym in ("BTC", "ETH") and c.get("pnl_pct", 0) < 50:
            return f"{sym} remains a core holding for this portfolio stage — consider building that position with freed capital."

    if candidates:
        sym = candidates[0]["symbol"]
        return f"Consider redeploying into {sym} to better balance your portfolio."
    return ""


async def get_deep_insight(
    symbol: str,
    asset_type: str,
    pnl_pct: float,
    qty: float,
    avg_buy: float,
    current_price: float,
    value: float,
    all_holdings: list[dict],
    total_value: float,
    total_cost: float,
) -> dict:
    """
    Portfolio-aware, news-backed consultant insight.
    Returns {level, msg, full_analysis, headlines_used}.
    """
    headlines = await fetch_news_headlines(symbol, asset_type)
    sentiment, key_points = analyze_sentiment(headlines)
    weight_desc = get_portfolio_weight(value, total_value)
    redeploy = get_redeployment_hint(symbol, all_holdings, pnl_pct)

    # ── Macro context for this asset type ──
    macro_notes = []
    if asset_type == "crypto":
        macro_notes.append(MACRO_CONTEXT["btc_cycle"] if symbol == "BTC" else
                           "Crypto broadly tracking BTC post-halving cycle. ETH benefits from staking demand and DeFi activity.")
        macro_notes.append(MACRO_CONTEXT["macro_risk"])
    elif asset_type in ("stock", "etf"):
        if symbol in ("NVDA", "AMD", "MSFT", "GOOGL", "META"):
            macro_notes.append(MACRO_CONTEXT["ai_theme"])
        macro_notes.append(MACRO_CONTEXT["fed"])
    macro_str = " ".join(macro_notes[:2])

    # ── Portfolio stage context ──
    portfolio_stage = "early-stage, small portfolio"
    goal_context = ("Your goal is mid-to-long term compounding — take tactical small profits for "
                    "personal use, redeploy the rest into stronger opportunities.")

    # ── Determine level ──
    if pnl_pct >= 50:
        level = "good"
    elif pnl_pct >= 5:
        level = "good"
    elif pnl_pct >= -5:
        level = "neutral"
    elif pnl_pct >= -20:
        level = "warn"
    else:
        level = "danger"

    # Override level based on sentiment + macro
    if sentiment == "bearish" and level == "good" and pnl_pct < 30:
        level = "neutral"  # good P&L but bad news — stay cautious

    # ── Build short badge message ──
    sentiment_emoji = "📈" if sentiment == "bullish" else ("📉" if sentiment == "bearish" else "↔️")
    action_map = {
        "good":    "Consider partial profit-taking" if pnl_pct >= 50 else "Hold & trail stop",
        "neutral": "Hold — wait for clearer signal",
        "warn":    "Review thesis — consider DCA or cut if thesis broken",
        "danger":  "High risk — set exit level now",
    }
    action = action_map[level]

    pnl_sign = f"+{pnl_pct:.1f}%" if pnl_pct >= 0 else f"{pnl_pct:.1f}%"
    msg = f"{pnl_sign} {sentiment_emoji} {action}."

    # ── Build full analysis (multi-paragraph) ──
    sections = []

    # 1. Signal summary
    if headlines:
        headline_summary = f"Recent news is {sentiment}."
        if key_points:
            headline_summary += " Key: " + " | ".join(key_points[:2])
    else:
        headline_summary = f"No fresh headlines found — acting on price action and macro context."
    sections.append(f"**Signal:** {headline_summary}")

    # 2. Macro / sector context
    if macro_str:
        sections.append(f"**Macro:** {macro_str}")

    # 3. Portfolio context — size, concentration, what it means for YOU
    position_usd = qty * current_price
    cost_basis   = qty * avg_buy
    unrealized   = position_usd - cost_basis
    portfolio_weight_pct = (value / total_value * 100) if total_value > 0 else 0

    if portfolio_weight_pct > 40:
        concentration_note = (
            f"At {portfolio_weight_pct:.0f}% of your total book, {symbol} is heavily concentrated. "
            f"For a {portfolio_stage}, this level of single-asset exposure amplifies both upside AND downside. "
            f"Reducing to 30–40% would give you capital to diversify without killing your position."
        )
    elif portfolio_weight_pct > 20:
        concentration_note = (
            f"{symbol} is {portfolio_weight_pct:.0f}% of your book — meaningful but not overexposed. "
            f"Good balance for this stage."
        )
    else:
        concentration_note = (
            f"{symbol} is {portfolio_weight_pct:.0f}% of your portfolio — relatively small. "
            f"If conviction is high, there's room to size up when conditions are right."
        )
    sections.append(f"**Portfolio Context:** {concentration_note}")

    # 4. Tactical action
    if pnl_pct >= 100:
        tactical = (
            f"You've doubled your money on {symbol}. Strong signal to take 20–30% off the table — "
            f"lock in real profit (not paper). Keep a core position running for further upside. "
            f"Set a trailing stop at 15–20% below current price to protect remaining gains."
        )
    elif pnl_pct >= 50:
        take_pct = 15
        take_usd = round(unrealized * take_pct / 100, 0)
        tactical = (
            f"{pnl_sign} is a strong gain for a {portfolio_stage}. Consider selling {take_pct}% of your {symbol} "
            f"position (≈${take_usd:,.0f} in profit). Hold the rest — upside likely not over. "
            f"Set a mental stop at your entry price to never let this turn into a loss."
        )
    elif pnl_pct >= 20:
        tactical = (
            f"Healthy gain. No urgent action — but set a trailing stop 15% below current "
            f"price (≈${current_price * 0.85:,.2f}) to protect gains if momentum reverses."
        )
    elif pnl_pct >= 5:
        tactical = (
            f"In the green and trending. Hold unless the macro or news turns materially negative. "
            f"If {symbol} breaks below your avg buy of ${avg_buy:,.2f}, reassess."
        )
    elif pnl_pct >= -5:
        if sentiment == "bullish":
            tactical = f"Near break-even but news is positive. Hold and give it room — {symbol} may recover."
        elif sentiment == "bearish":
            tactical = f"Flat P&L + bearish news is a warning. Set a hard stop 5% below your cost basis (${avg_buy * 0.95:,.2f})."
        else:
            tactical = f"Near break-even. Wait for a clearer directional signal before adding or exiting."
    elif pnl_pct >= -20:
        tactical = (
            f"Down {abs(pnl_pct):.1f}% but not fatal for a long-term hold. "
            f"Key question: is your original thesis still intact? If yes, this is a DCA opportunity — "
            f"buying more here lowers your avg cost. If the thesis is broken, cut now before it gets worse."
        )
    else:
        tactical = (
            f"Significant drawdown. You need an exit plan NOW — hope is not a strategy. "
            f"Decide your absolute floor (e.g., -30% from here) and stick to it. "
            f"Meanwhile, check if {symbol} fundamentals have permanently changed or if this is a temporary dip."
        )
    sections.append(f"**Tactical Action:** {tactical}")

    # 5. Redeployment note
    if redeploy and pnl_pct >= 20:
        sections.append(f"**Redeployment:** {redeploy} {goal_context}")
    elif pnl_pct >= 50:
        sections.append(f"**Redeployment:** {goal_context}")

    full_analysis = "\n\n".join(sections)

    return {
        "level": level,
        "msg": msg,
        "full_analysis": full_analysis,
        "sentiment": sentiment,
        "headlines": headlines[:5],
    }


# ─── Portfolio builder ─────────────────────────────────────────────────────────

async def build_portfolio_async() -> dict:
    """Async version of build_portfolio that fetches deep insights."""
    db = get_db()
    holdings = [dict(r) for r in db.execute("SELECT * FROM holdings ORDER BY created_at").fetchall()]
    sells    = [dict(r) for r in db.execute("SELECT * FROM sells ORDER BY sold_at DESC").fetchall()]
    db.close()

    # First pass: compute values
    rows_raw = []
    total_value = total_cost = 0.0
    for h in holdings:
        sym   = h["symbol"].upper()
        price = _price_cache.get(sym, h["avg_buy"])
        qty   = h["qty"]
        cost  = h["avg_buy"] * qty
        value = price * qty
        pnl   = value - cost
        pnl_pct = (pnl / cost * 100) if cost else 0
        total_value += value
        total_cost  += cost
        rows_raw.append({
            "id": h["id"], "symbol": sym, "name": h["name"], "type": h["type"],
            "qty": qty, "avg_buy": h["avg_buy"], "price": round(price, 4),
            "value": round(value, 2), "pnl": round(pnl, 2), "pnl_pct": round(pnl_pct, 2),
            "color": h["color"], "icon": h["icon"], "live": sym in _price_cache,
            "weight_pct": 0,  # filled below
        })

    # Compute weights
    for r in rows_raw:
        r["weight_pct"] = round((r["value"] / total_value * 100) if total_value > 0 else 0, 1)

    # Second pass: fetch insights concurrently
    insight_tasks = [
        get_deep_insight(
            r["symbol"], r["type"], r["pnl_pct"], r["qty"], r["avg_buy"],
            r["price"], r["value"], rows_raw, total_value, total_cost
        )
        for r in rows_raw
    ]
    insights = await asyncio.gather(*insight_tasks)

    rows = []
    for r, insight in zip(rows_raw, insights):
        r["insight"] = insight
        rows.append(r)

    rows.sort(key=lambda r: r["value"], reverse=True)

    total_realized = sum(s["realized_pnl"] for s in sells)
    total_unrealized = round(total_value - total_cost, 2)

    recent_sells = []
    for s in sells[:20]:
        recent_sells.append({
            "id": s["id"], "symbol": s["symbol"], "name": s["name"],
            "qty_sold": s["qty_sold"], "sell_price": s["sell_price"],
            "avg_buy": s["avg_buy"], "realized_pnl": round(s["realized_pnl"], 2),
            "sold_at": s["sold_at"],
        })

    return {
        "holdings":        rows,
        "total_value":     round(total_value, 2),
        "total_cost":      round(total_cost, 2),
        "total_unrealized":total_unrealized,
        "total_realized":  round(total_realized, 2),
        "total_pnl_all":   round(total_unrealized + total_realized, 2),
        "total_pnl_pct":   round((total_unrealized / total_cost * 100) if total_cost else 0, 2),
        "recent_sells":    recent_sells,
        "last_updated":    int(_price_updated * 1000) if _price_updated else int(time.time() * 1000),
        "price_live":      bool(_price_cache),
    }


def build_portfolio() -> dict:
    """Sync wrapper — returns portfolio with simple rule-based insights (used for SSR)."""
    db = get_db()
    holdings = [dict(r) for r in db.execute("SELECT * FROM holdings ORDER BY created_at").fetchall()]
    sells    = [dict(r) for r in db.execute("SELECT * FROM sells ORDER BY sold_at DESC").fetchall()]
    db.close()

    rows = []
    total_value = total_cost = 0.0

    for h in holdings:
        sym   = h["symbol"].upper()
        price = _price_cache.get(sym, h["avg_buy"])
        qty   = h["qty"]
        cost  = h["avg_buy"] * qty
        value = price * qty
        pnl   = value - cost
        pnl_pct = (pnl / cost * 100) if cost else 0
        total_value += value
        total_cost  += cost
        rows.append({
            "id": h["id"], "symbol": sym, "name": h["name"], "type": h["type"],
            "qty": qty, "avg_buy": h["avg_buy"], "price": round(price, 4),
            "value": round(value, 2), "pnl": round(pnl, 2), "pnl_pct": round(pnl_pct, 2),
            "color": h["color"], "icon": h["icon"], "live": sym in _price_cache,
            "weight_pct": 0,
            "insight": {
                "level": "neutral",
                "msg": "Loading analysis…",
                "full_analysis": "",
                "sentiment": "mixed",
                "headlines": [],
            },
        })

    for r in rows:
        r["weight_pct"] = round((r["value"] / total_value * 100) if total_value > 0 else 0, 1)

    rows.sort(key=lambda r: r["value"], reverse=True)
    total_realized = sum(s["realized_pnl"] for s in sells)
    total_unrealized = round(total_value - total_cost, 2)

    recent_sells = []
    for s in sells[:20]:
        recent_sells.append({
            "id": s["id"], "symbol": s["symbol"], "name": s["name"],
            "qty_sold": s["qty_sold"], "sell_price": s["sell_price"],
            "avg_buy": s["avg_buy"], "realized_pnl": round(s["realized_pnl"], 2),
            "sold_at": s["sold_at"],
        })

    return {
        "holdings":        rows,
        "total_value":     round(total_value, 2),
        "total_cost":      round(total_cost, 2),
        "total_unrealized":total_unrealized,
        "total_realized":  round(total_realized, 2),
        "total_pnl_all":   round(total_unrealized + total_realized, 2),
        "total_pnl_pct":   round((total_unrealized / total_cost * 100) if total_cost else 0, 2),
        "recent_sells":    recent_sells,
        "last_updated":    int(_price_updated * 1000) if _price_updated else int(time.time() * 1000),
        "price_live":      bool(_price_cache),
    }


# ─── Background price loop ─────────────────────────────────────────────────────

async def price_loop():
    await refresh_prices()
    await fetch_usd_idr()  # pre-warm FX
    while True:
        await asyncio.sleep(60)
        await refresh_prices()
        payload = await build_portfolio_async()
        dead = []
        for q in list(_subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                dead.append(q)
        for q in dead:
            if q in _subscribers:
                _subscribers.remove(q)


# ─── App ───────────────────────────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(price_loop())
    yield
    task.cancel()

app = FastAPI(title="FolioPWA v2", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
app.mount("/static", StaticFiles(directory="static"), name="static")
templates = Jinja2Templates(directory="templates")


# ─── Pages ────────────────────────────────────────────────────────────────────

@app.get("/")
async def index(request: Request):
    import os, hashlib
    forwarded_prefix = request.headers.get("x-forwarded-prefix", "").rstrip("/")
    if not forwarded_prefix:
        host = request.headers.get("host", "")
        is_local = "localhost" in host or "127.0.0.1" in host or host == ""
        pplx_port = os.environ.get("PPLX_PORT", "")
        on_render = os.environ.get("RENDER", "")
        if on_render:
            # On Render — app is served directly at root, no prefix needed
            forwarded_prefix = ""
        elif not is_local or pplx_port:
            forwarded_prefix = f"/port/{pplx_port}" if pplx_port else "/port/5000"
    api_base = forwarded_prefix
    # Cache-bust static assets by hashing file contents
    def file_hash(path: str) -> str:
        try:
            return hashlib.md5(open(path, 'rb').read()).hexdigest()[:8]
        except Exception:
            return '1'
    js_v  = file_hash('static/js/app.js')
    css_v = file_hash('static/css/style.css')
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={"portfolio": build_portfolio(), "api_base": api_base,
                 "js_v": js_v, "css_v": css_v}
    )


# ─── API: Exchange Rate ────────────────────────────────────────────────────────

@app.get("/api/fx")
async def api_fx():
    rate = await fetch_usd_idr()
    return {"usd_idr": rate, "updated": int(_fx_cache["updated"] * 1000)}


# ─── API: Portfolio ────────────────────────────────────────────────────────────

@app.get("/api/portfolio")
async def api_portfolio():
    return await build_portfolio_async()

@app.get("/api/stream")
async def api_stream(request: Request):
    q: asyncio.Queue = asyncio.Queue(maxsize=10)
    _subscribers.append(q)

    async def gen() -> AsyncGenerator[str, None]:
        initial = await build_portfolio_async()
        yield f"data: {json.dumps(initial)}\n\n"
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    data = await asyncio.wait_for(q.get(), timeout=30)
                    yield f"data: {json.dumps(data)}\n\n"
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"
        finally:
            if q in _subscribers:
                _subscribers.remove(q)

    return StreamingResponse(gen(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ─── API: Holdings CRUD ────────────────────────────────────────────────────────

class HoldingIn(BaseModel):
    symbol: str
    name:   str
    type:   str = "stock"
    qty:    float
    avg_buy: float
    color:  str = "#38bdf8"
    icon:   str = ""

@app.get("/api/holdings")
async def list_holdings():
    db = get_db()
    rows = [dict(r) for r in db.execute("SELECT * FROM holdings ORDER BY created_at").fetchall()]
    db.close()
    return rows

@app.post("/api/holdings", status_code=201)
async def add_holding(h: HoldingIn):
    sym = h.symbol.strip().upper()
    db  = get_db()
    cur = db.execute(
        "INSERT INTO holdings (symbol,name,type,qty,avg_buy,color,icon) VALUES (?,?,?,?,?,?,?)",
        (sym, h.name.strip(), h.type, h.qty, h.avg_buy, h.color, h.icon)
    )
    db.commit()
    hid = cur.lastrowid
    db.close()
    asyncio.create_task(fetch_and_cache(sym))
    return {"id": hid, "symbol": sym}

@app.put("/api/holdings/{hid}")
async def update_holding(hid: int, h: HoldingIn):
    sym = h.symbol.strip().upper()
    db  = get_db()
    db.execute(
        "UPDATE holdings SET symbol=?,name=?,type=?,qty=?,avg_buy=?,color=?,icon=? WHERE id=?",
        (sym, h.name.strip(), h.type, h.qty, h.avg_buy, h.color, h.icon, hid)
    )
    db.commit()
    db.close()
    asyncio.create_task(fetch_and_cache(sym))
    return {"updated": hid}

@app.delete("/api/holdings/{hid}")
async def delete_holding(hid: int):
    db = get_db()
    db.execute("DELETE FROM holdings WHERE id=?", (hid,))
    db.commit()
    db.close()
    return {"deleted": hid}

async def fetch_and_cache(symbol: str):
    prices = await fetch_prices_for_symbols([symbol])
    _price_cache.update(prices)


# ─── API: Sell ─────────────────────────────────────────────────────────────────

class SellIn(BaseModel):
    qty_sold:   float
    sell_price: float

@app.post("/api/holdings/{hid}/sell")
async def sell_holding(hid: int, s: SellIn):
    db = get_db()
    row = db.execute("SELECT * FROM holdings WHERE id=?", (hid,)).fetchone()
    if not row:
        db.close()
        raise HTTPException(404, "Holding not found")
    h = dict(row)
    if s.qty_sold > h["qty"]:
        db.close()
        raise HTTPException(400, "Cannot sell more than you hold")
    realized = (s.sell_price - h["avg_buy"]) * s.qty_sold
    db.execute(
        "INSERT INTO sells (holding_id,symbol,name,qty_sold,sell_price,avg_buy,realized_pnl) VALUES (?,?,?,?,?,?,?)",
        (hid, h["symbol"], h["name"], s.qty_sold, s.sell_price, h["avg_buy"], realized)
    )
    remaining = round(h["qty"] - s.qty_sold, 8)
    if remaining <= 1e-8:
        db.execute("DELETE FROM holdings WHERE id=?", (hid,))
    else:
        db.execute("UPDATE holdings SET qty=? WHERE id=?", (remaining, hid))
    db.commit()
    db.close()
    return {"realized_pnl": round(realized, 2), "remaining_qty": max(0, remaining)}

@app.delete("/api/sells/{sid}")
async def delete_sell(sid: int):
    db = get_db()
    db.execute("DELETE FROM sells WHERE id=?", (sid,))
    db.commit()
    db.close()
    return {"deleted": sid}

@app.get("/api/sells")
async def list_sells():
    db = get_db()
    rows = [dict(r) for r in db.execute("SELECT * FROM sells ORDER BY sold_at DESC").fetchall()]
    db.close()
    return rows


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", 5000))
    uvicorn.run("main:app", host="0.0.0.0", port=port, reload=False)
