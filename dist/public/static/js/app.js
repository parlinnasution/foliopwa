'use strict';
/* FolioPWA v2 — client JS: SSE, CRUD modals, Sell flow, theme, A2HS, IDR toggle, Deep Insights */

// API base — injected by FastAPI via Jinja2 template using the Host header.
const API = (window.__API_BASE__ || '');

// ── Utils ─────────────────────────────────────────────────────────────────────
const $  = (s,r=document)=>r.querySelector(s);
const $$ = (s,r=document)=>[...r.querySelectorAll(s)];
const fmtUSD   = n => '$' + Math.abs(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const fmtPrice = n => '$' + Math.abs(n).toLocaleString('en-US',{minimumFractionDigits:n<1?4:2,maximumFractionDigits:n<1?6:2});
const fmtPct   = n => (n>=0?'+':'')+n.toFixed(2)+'%';
const fmtSign  = n => (n>=0?'+$':'-$')+Math.abs(n).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const timeAgo  = ms => { const s=Math.floor((Date.now()-ms)/1000); if(s<10) return 'just now'; if(s<60) return s+'s ago'; return Math.floor(s/60)+'m ago'; };
function round2(n){ return Math.round(n*100)/100; }
let toastTimer;
function toast(msg,type='success'){
  const el=$('#toast');
  el.textContent=msg; el.className='toast '+type;
  void el.offsetWidth; el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>el.classList.remove('show'),3000);
}

// ── Currency ──────────────────────────────────────────────────────────────────
let currency = 'USD';
let usdIdr   = 16250; // fallback, will be refreshed from API

function fmtCurrency(usdVal, isPrice=false){
  if(currency === 'IDR'){
    const idr = usdVal * usdIdr;
    if(Math.abs(idr) >= 1e9)
      return 'Rp ' + (Math.abs(idr)/1e9).toLocaleString('id-ID',{minimumFractionDigits:1,maximumFractionDigits:2}) + 'M';
    if(Math.abs(idr) >= 1e6)
      return 'Rp ' + (Math.abs(idr)/1e6).toLocaleString('id-ID',{minimumFractionDigits:1,maximumFractionDigits:2}) + 'jt';
    return 'Rp ' + Math.abs(idr).toLocaleString('id-ID',{minimumFractionDigits:0,maximumFractionDigits:0});
  }
  return isPrice ? fmtPrice(usdVal) : fmtUSD(usdVal);
}
function fmtCurrencySign(usdVal){
  if(currency === 'IDR'){
    const idr = usdVal * usdIdr;
    const prefix = idr >= 0 ? '+Rp ' : '-Rp ';
    const abs = Math.abs(idr);
    if(abs >= 1e9) return prefix + (abs/1e9).toLocaleString('id-ID',{minimumFractionDigits:1,maximumFractionDigits:2}) + 'M';
    if(abs >= 1e6) return prefix + (abs/1e6).toLocaleString('id-ID',{minimumFractionDigits:1,maximumFractionDigits:2}) + 'jt';
    return prefix + abs.toLocaleString('id-ID',{minimumFractionDigits:0,maximumFractionDigits:0});
  }
  return fmtSign(usdVal);
}

async function loadFxRate(){
  try{
    const r = await fetch(API+'/api/fx');
    if(r.ok){
      const d = await r.json();
      usdIdr = d.usd_idr || usdIdr;
      updateFxBar();
    }
  }catch(e){ console.warn('[FX]',e); }
}

function updateFxBar(){
  const bar = $('#fx-bar'), lbl = $('#fx-rate-label');
  if(currency === 'IDR'){
    if(bar) bar.style.display = '';
    if(lbl) lbl.textContent = '1 USD = Rp ' + usdIdr.toLocaleString('id-ID',{minimumFractionDigits:0,maximumFractionDigits:0});
  } else {
    if(bar) bar.style.display = 'none';
  }
}

function applyAllCurrencies(){
  // Summary cards — simple textContent (no child spans)
  const summaryIds = ['s-total-value','s-total-cost','s-unrealized','s-realized'];
  summaryIds.forEach(id => {
    const el = document.getElementById(id);
    if(!el) return;
    const usd = parseFloat(el.dataset.usd);
    if(isNaN(usd)) return;
    const isSign = id.includes('unrealized') || id.includes('realized');
    el.textContent = isSign ? fmtCurrencySign(usd) : fmtCurrency(usd);
  });
  // Per-card price + value fields (have data-usd, no child spans)
  $$('[data-field="price"],[data-field="value"]').forEach(el => {
    const usd = parseFloat(el.dataset.usd);
    if(isNaN(usd)) return;
    el.textContent = el.dataset.field === 'price' ? fmtCurrency(usd, true) : fmtCurrency(usd);
  });
  // Per-card pnl fields (have child pnl-pct span — use innerHTML)
  $$('[data-field="pnl"]').forEach(el => {
    const usd = parseFloat(el.dataset.usd);
    if(isNaN(usd)) return;
    const pct = el.querySelector('.pnl-pct');
    const pctText = pct ? pct.outerHTML : '';
    el.innerHTML = fmtCurrencySign(usd) + ' ' + pctText;
    el.className = 'asset-pnl mono ' + (usd >= 0 ? 'positive' : 'negative');
  });
  updateFxBar();
}

// Currency toggle button
function initCurrencyToggle(){
  const btn = document.getElementById('currency-toggle');
  const lbl = document.getElementById('currency-label');
  if(!btn){ setTimeout(initCurrencyToggle, 200); return; }
  // Prevent duplicate listeners
  if(btn._currencyListenerAdded) return;
  btn._currencyListenerAdded = true;
  btn.addEventListener('click', async () => {
    currency = currency === 'USD' ? 'IDR' : 'USD';
    if(lbl) lbl.textContent = currency;
    btn.classList.toggle('active', currency === 'IDR');
    // Always fetch FX rate when switching to IDR
    if(currency === 'IDR'){
      await loadFxRate();
    }
    // If we have live data, rebuild cards so buildCardHTML uses new currency
    if(lastPortfolioData){
      rebuildCardList(lastPortfolioData);
    }
    // Apply currency to all data-usd elements (incl SSR-rendered ones)
    applyAllCurrencies();
    // Update realized label
    if(lastPortfolioData){
      setText('#s-realized-sells','Total realized: '+fmtCurrencySign(lastPortfolioData.total_realized));
    }
    // Visual feedback
    toast(currency === 'IDR' ? 'Switched to IDR (Rp)' : 'Switched to USD ($)');
  });
}
// Init after DOM ready
if(document.readyState === 'loading'){
  document.addEventListener('DOMContentLoaded', initCurrencyToggle);
} else {
  initCurrencyToggle();
}

loadFxRate(); // pre-warm silently

// ── Theme ─────────────────────────────────────────────────────────────────────
(function(){
  const html=document.documentElement, btn=$('[data-theme-toggle]');
  let t=matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light';
  html.setAttribute('data-theme',t);
  const moon=`<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
  const sun=`<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>`;
  const upd=()=>{ if(!btn) return; btn.innerHTML=t==='dark'?moon:sun; btn.setAttribute('aria-label','Switch to '+(t==='dark'?'light':'dark')+' mode'); };
  upd();
  btn&&btn.addEventListener('click',()=>{ t=t==='dark'?'light':'dark'; html.setAttribute('data-theme',t); upd(); });
})();

// ── A2HS ──────────────────────────────────────────────────────────────────────
(function(){
  const banner=$('#a2hs-banner'), dismiss=$('#a2hs-dismiss'), installBtn=$('#a2hs-install-btn'), info=$('#a2hs-instructions');
  const isIOS=/iPad|iPhone|iPod/.test(navigator.userAgent)&&!window.MSStream;
  const isAndroid=/Android/.test(navigator.userAgent);
  const isStandalone=matchMedia('(display-mode:standalone)').matches||navigator.standalone===true;
  if(isStandalone){banner&&(banner.style.display='none');return;}
  if(isIOS&&info) info.innerHTML='Tap the <em>Share</em> button (□↑), then <em>Add to Home Screen</em>.';
  else if(isAndroid&&info) info.innerHTML='Tap the browser menu (⋮) → <em>Add to Home Screen</em>.';
  let dp=null;
  window.addEventListener('beforeinstallprompt',e=>{
    e.preventDefault(); dp=e;
    if(installBtn) installBtn.style.display='inline-flex';
    if(info) info.textContent='Install FolioPWA as a native app.';
  });
  installBtn&&installBtn.addEventListener('click',async()=>{ if(!dp) return; dp.prompt(); const{outcome}=await dp.userChoice; dp=null; if(outcome==='accepted') hide(); });
  dismiss&&dismiss.addEventListener('click',hide);
  function hide(){ if(!banner) return; banner.classList.add('hidden'); setTimeout(()=>banner.remove(),400); }
  setTimeout(hide,15000);
})();

// ── View switcher ─────────────────────────────────────────────────────────────
let currentView='holdings';
const viewHoldings=$('#view-holdings'), viewSells=$('#view-sells');
const sellsToggle=$('#sells-toggle');
sellsToggle&&sellsToggle.addEventListener('click',()=>{
  currentView=currentView==='holdings'?'sells':'holdings';
  viewHoldings.style.display=currentView==='holdings'?'':'none';
  viewSells.style.display=currentView==='sells'?'':'none';
  sellsToggle.classList.toggle('active',currentView==='sells');
});

// ── Insight store ─────────────────────────────────────────────────────────────
// Stores full analysis data per holding id for the analysis drawer
const insightStore = {};
let lastPortfolioData = null;

// ── SSE ───────────────────────────────────────────────────────────────────────
let lastMs=Date.now(), sseRetry=0;
function connectSSE(){
  const es=new EventSource(API+'/api/stream');
  es.onopen=()=>{ sseRetry=0; $('#live-badge')?.classList.remove('stale'); };
  es.onmessage=e=>{ try{ updateDOM(JSON.parse(e.data)); }catch(err){ console.warn('[SSE]',err); } };
  es.onerror=()=>{ es.close(); $('#live-badge')?.classList.add('stale'); setTimeout(connectSSE,Math.min(2000*2**sseRetry++,30000)); };
}
connectSSE();
setInterval(()=>{ const el=$('#last-updated'); if(el) el.textContent='Updated '+timeAgo(lastMs); }, 5000);

// ── DOM update from SSE ───────────────────────────────────────────────────────
function updateDOM(data){
  lastMs=data.last_updated||Date.now();
  lastPortfolioData=data;

  // Store insights — always use string key to match card.dataset.id
  for(const h of data.holdings){
    if(h.insight) insightStore[String(h.id)]=h.insight;
  }

  // Summary — update data-usd attrs then re-apply currency
  const tvEl=$('#s-total-value');     if(tvEl){ tvEl.dataset.usd=data.total_value; }
  const tcEl=$('#s-total-cost');      if(tcEl){ tcEl.dataset.usd=data.total_cost; }
  const urEl=$('#s-unrealized');      if(urEl){ urEl.dataset.usd=data.total_unrealized; }
  const rlEl=$('#s-realized');        if(rlEl){ rlEl.dataset.usd=data.total_realized; }
  const pctEl=$('#s-unrealized-pct'); if(pctEl) pctEl.textContent=fmtPct(data.total_pnl_pct);
  setText('#s-realized-sells','Total realized: '+fmtCurrencySign(data.total_realized));

  applyAllCurrencies();

  const uc=$('#s-unrealized-card');
  if(uc){ uc.className='summary-card pnl-card '+(data.total_unrealized>=0?'positive':'negative'); }
  const rc=$('#s-realized-card');
  if(rc){ rc.className='summary-card pnl-card '+(data.total_realized>0?'positive':data.total_realized<0?'negative':''); }

  // Asset cards
  for(const h of data.holdings){
    const card=$(`[data-id="${h.id}"]`);
    if(!card) continue;
    const oldPriceText=$('[data-field="price"]',card)?.textContent?.replace(/[^0-9.]/g,'')||'0';
    const oldPrice=parseFloat(oldPriceText)||0;
    const up=h.price>oldPrice;

    const priceEl=$('[data-field="price"]',card);
    if(priceEl){ priceEl.dataset.usd=h.price; priceEl.textContent=fmtCurrency(h.price,true); }

    const valEl=$('[data-field="value"]',card);
    if(valEl){ valEl.dataset.usd=h.value; valEl.textContent=fmtCurrency(h.value); }

    const pnlEl=$('[data-field="pnl"]',card);
    if(pnlEl){
      pnlEl.dataset.usd=h.pnl;
      pnlEl.innerHTML=fmtCurrencySign(h.pnl)+` <span class="pnl-pct">(${fmtPct(h.pnl_pct)})</span>`;
      pnlEl.className='asset-pnl mono '+(h.pnl>=0?'positive':'negative');
    }

    const ins=$('[data-field="insight"]',card);
    if(ins && h.insight){
      ins.className='insight insight--'+h.insight.level;
      const msg=$('.insight-msg',ins);
      if(msg) msg.textContent=h.insight.msg;
    }

    const sellBtn=$(`.act-sell[data-id="${h.id}"]`,card);
    if(sellBtn) sellBtn.dataset.price=h.price;

    if(oldPrice&&h.price!==oldPrice){ card.classList.remove('flash-up','flash-dn'); void card.offsetWidth; card.classList.add(up?'flash-up':'flash-dn'); }
  }

  rebuildAlloc(data);
  $('#last-updated')&&($('#last-updated').textContent='Updated just now');
}

function setText(sel,txt,root=document){ const el=$(sel,root); if(el) el.textContent=txt; }

function rebuildAlloc(data){
  const bar=$('#alloc-bar'), leg=$('#alloc-legend');
  if(!bar||!leg) return;
  bar.innerHTML=''; leg.innerHTML='';
  for(const h of data.holdings){
    const pct=(h.value/data.total_value*100).toFixed(2);
    const seg=document.createElement('div');
    seg.className='alloc-segment'; seg.style.width=pct+'%'; seg.style.background=h.color;
    seg.title=h.symbol+': '+pct+'%'; bar.appendChild(seg);
    const li=document.createElement('span');
    li.className='legend-item';
    li.innerHTML=`<span class="legend-dot" style="background:${h.color}"></span>${h.symbol} ${parseFloat(pct).toFixed(1)}%`;
    leg.appendChild(li);
  }
}

// ── Analysis Drawer ───────────────────────────────────────────────────────────
// modalAnalysis is looked up lazily inside openAnalysisDrawer to avoid null at parse time
document.getElementById('an-close')?.addEventListener('click',()=>document.getElementById('modal-analysis')?.close());

function openAnalysisDrawer(id, symbol){
  const insight = insightStore[String(id)];
  const modalAnalysis = document.getElementById('modal-analysis');
  if(!insight || !modalAnalysis){ toast('Analysis loading — wait a moment and try again.','error'); return; }

  const titleEl=$('#an-title');
  const symEl=$('#an-symbol');
  const sentBadge=$('#an-sentiment-badge');
  const bodyEl=$('#an-body');
  const headlinesEl=$('#an-headlines');

  if(titleEl) titleEl.textContent=symbol+' — Full Analysis';
  if(symEl) symEl.textContent=symbol;

  // Sentiment badge
  const sentMap = {bullish:['Bullish','badge-bull'], bearish:['Bearish','badge-bear'], mixed:['Mixed','badge-mixed']};
  const [sentLabel, sentClass] = sentMap[insight.sentiment]||['—',''];
  if(sentBadge){ sentBadge.textContent=sentLabel; sentBadge.className='sentiment-badge '+sentClass; }

  // Full analysis — convert markdown bold (**text**) to <strong>
  if(bodyEl && insight.full_analysis){
    const html = insight.full_analysis
      .replace(/\*\*(.*?)\*\*/g,'<strong>$1</strong>')
      .split('\n\n')
      .map(p=>`<p>${p}</p>`)
      .join('');
    bodyEl.innerHTML = html;
  } else if(bodyEl){
    bodyEl.innerHTML = '<p>Analysis loading — prices are still initializing.</p>';
  }

  // Recent headlines
  if(headlinesEl){
    if(insight.headlines && insight.headlines.length){
      headlinesEl.innerHTML = `
        <div class="headlines-title">Recent headlines</div>
        <ul class="headlines-list">
          ${insight.headlines.map(h=>`<li>${h}</li>`).join('')}
        </ul>`;
    } else {
      headlinesEl.innerHTML='<p class="no-headlines">No recent headlines found for this symbol.</p>';
    }
  }

  modalAnalysis.showModal();
}

// ── Add / Edit holding modal ──────────────────────────────────────────────────
const modalH=$('#modal-holding');
const fhId=$('#fh-id'), fhSym=$('#fh-symbol'), fhType=$('#fh-type'), fhName=$('#fh-name');
const fhQty=$('#fh-qty'), fhAvg=$('#fh-avg'), fhIcon=$('#fh-icon'), fhColor=$('#fh-color');
const fhNote=$('#fh-price-note');

function openAddModal(){
  $('#modal-holding-title').textContent='Add Holding';
  fhId.value=''; fhSym.value=''; fhType.value='stock'; fhName.value='';
  fhQty.value=''; fhAvg.value=''; fhIcon.value=''; fhColor.value='#38bdf8';
  if(fhNote) fhNote.textContent='';
  $('#fh-submit').textContent='Add Holding';
  modalH.showModal();
  fhSym.focus();
}
function openEditModal(btn){
  $('#modal-holding-title').textContent='Edit Holding';
  fhId.value=btn.dataset.id;
  fhSym.value=btn.dataset.symbol;
  fhType.value=btn.dataset.type;
  fhName.value=btn.dataset.name;
  fhQty.value=btn.dataset.qty;
  fhAvg.value=btn.dataset.avg;
  fhColor.value=btn.dataset.color||'#38bdf8';
  fhIcon.value=btn.dataset.icon||'';
  if(fhNote) fhNote.textContent='';
  $('#fh-submit').textContent='Save Changes';
  modalH.showModal();
  fhSym.focus();
}

$('#btn-add-holding')?.addEventListener('click', openAddModal);
$('#btn-add-empty')?.addEventListener('click', openAddModal);
$('#fh-cancel')?.addEventListener('click',()=>modalH.close());

fhSym?.addEventListener('blur',async()=>{
  const sym=fhSym.value.trim().toUpperCase();
  if(!sym||fhId.value) return;
  if(fhNote) fhNote.textContent='Tip: Enter a valid ticker (e.g. AAPL, BTC) for live prices.';
});

$('#form-holding')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const id=fhId.value;
  const body={symbol:fhSym.value.trim().toUpperCase(),name:fhName.value.trim(),type:fhType.value,qty:parseFloat(fhQty.value),avg_buy:parseFloat(fhAvg.value),color:fhColor.value,icon:fhIcon.value.trim()};
  const url=id?API+`/api/holdings/${id}`:API+'/api/holdings';
  const method=id?'PUT':'POST';
  try{
    const r=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!r.ok) throw new Error(await r.text());
    modalH.close();
    toast(id?`${body.symbol} updated`:`${body.symbol} added`,'success');
    await refreshPage();
  }catch(err){ toast('Error: '+err.message,'error'); }
});

// ── Delete holding ────────────────────────────────────────────────────────────
const modalDel=$('#modal-delete');
$('#md-cancel')?.addEventListener('click',()=>modalDel.close());
$('#md-confirm')?.addEventListener('click',async()=>{
  const id=$('#md-id').value;
  const sym=$('#md-symbol').textContent;
  try{
    const r=await fetch(API+`/api/holdings/${id}`,{method:'DELETE'});
    if(!r.ok) throw new Error(await r.text());
    modalDel.close();
    toast(`${sym} removed`,'success');
    await refreshPage();
  }catch(err){ toast('Error: '+err.message,'error'); }
});

// ── Sell modal ────────────────────────────────────────────────────────────────
const modalSell=$('#modal-sell');
$('#fs-cancel')?.addEventListener('click',()=>modalSell.close());

function openSellModal(btn){
  $('#fs-id').value=btn.dataset.id;
  $('#ms-symbol').textContent=btn.dataset.symbol;
  $('#ms-holding-qty').textContent=btn.dataset.qty+' units';
  $('#ms-avg-buy').textContent='$'+parseFloat(btn.dataset.avg).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  const cur=parseFloat(btn.dataset.price)||parseFloat(btn.dataset.avg);
  $('#ms-cur-price').textContent='$'+cur.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  $('#fs-qty').value='';
  $('#fs-price').value=cur.toFixed(cur<1?4:2);
  updatePnlPreview(btn.dataset.avg, btn.dataset.qty);
  modalSell.showModal();
  $('#fs-qty').focus();
}

function updatePnlPreview(avgBuy,maxQty){
  const qty=parseFloat($('#fs-qty')?.value)||0;
  const price=parseFloat($('#fs-price')?.value)||0;
  const avg=parseFloat(avgBuy)||0;
  const capital=round2(avg*qty);
  const pnl=round2((price-avg)*qty);
  const total=round2(price*qty);
  setText('#pp-capital', fmtUSD(capital));
  const pnlEl=$('#pp-pnl');
  if(pnlEl){ pnlEl.textContent=fmtSign(pnl); pnlEl.className='mono pnl-preview-val '+(pnl>=0?'positive':'negative'); }
  setText('#pp-total', fmtUSD(total));
}

$('#fs-qty')?.addEventListener('input',()=>{
  const btn=document.querySelector('.act-sell[data-id="'+$('#fs-id').value+'"]');
  if(btn) updatePnlPreview(btn.dataset.avg, btn.dataset.qty);
});
$('#fs-price')?.addEventListener('input',()=>{
  const btn=document.querySelector('.act-sell[data-id="'+$('#fs-id').value+'"]');
  if(btn) updatePnlPreview(btn.dataset.avg, btn.dataset.qty);
});

$('#form-sell')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const id=$('#fs-id').value;
  const qty=parseFloat($('#fs-qty').value);
  const price=parseFloat($('#fs-price').value);
  const maxQty=parseFloat(document.querySelector(`.act-sell[data-id="${id}"]`)?.dataset.qty||'0');
  if(qty>maxQty){ toast(`Can't sell more than ${maxQty} units`,'warn'); return; }
  try{
    const r=await fetch(API+`/api/holdings/${id}/sell`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({qty_sold:qty,sell_price:price})});
    if(!r.ok) throw new Error(await r.text());
    const res=await r.json();
    modalSell.close();
    const pnl=res.realized_pnl;
    toast(`Sold! Realized P&L: ${fmtSign(pnl)}`,pnl>=0?'success':'warn');
    await refreshPage();
  }catch(err){ toast('Error: '+err.message,'error'); }
});

// ── Event delegation ──────────────────────────────────────────────────────────
document.addEventListener('click',e=>{
  // Analysis expand
  const expandBtn=e.target.closest('.insight-expand-btn');
  if(expandBtn){
    const card=expandBtn.closest('[data-id]');
    if(card) openAnalysisDrawer(card.dataset.id, card.querySelector('.asset-symbol')?.textContent||'');
    return;
  }
  // Sell
  const sellBtn=e.target.closest('.act-sell');
  if(sellBtn){ openSellModal(sellBtn); return; }
  // Edit
  const editBtn=e.target.closest('.act-edit');
  if(editBtn){ openEditModal(editBtn); return; }
  // Delete holding
  const delBtn=e.target.closest('.act-delete');
  if(delBtn){
    $('#md-id').value=delBtn.dataset.id;
    $('#md-symbol').textContent=delBtn.dataset.symbol;
    modalDel.showModal(); return;
  }
  // Delete sell record
  const delSell=e.target.closest('.act-delete-sell');
  if(delSell){
    const sid=delSell.dataset.sellId;
    if(confirm('Remove this sell record?')) deleteSell(sid);
    return;
  }
});

async function deleteSell(id){
  try{
    await fetch(API+`/api/sells/${id}`,{method:'DELETE'});
    toast('Sell record removed','success');
    await refreshPage();
  }catch(e){ toast('Error','error'); }
}

// ── Refresh page data ─────────────────────────────────────────────────────────
async function refreshPage(){
  try{
    const r=await fetch(API+'/api/portfolio');
    const data=await r.json();
    lastPortfolioData=data;
    for(const h of data.holdings){ if(h.insight) insightStore[String(h.id)]=h.insight; }
    updateDOM(data);
    rebuildCardList(data);
  }catch(e){ console.warn('refresh failed',e); }
}

function buildCardHTML(h){
  const pnlCls=h.pnl>=0?'positive':'negative';
  const staleBadge=h.live?'':'<span class="asset-stale-badge" title="Estimated">est.</span>';
  const insightLevel=h.insight?.level||'neutral';
  const insightMsg=h.insight?.msg||'Loading analysis…';
  const priceStr=fmtCurrency(h.price,true);
  const valueStr=fmtCurrency(h.value);
  const pnlStr=fmtCurrencySign(h.pnl);
  return `
  <article class="asset-card" data-id="${h.id}">
    <div class="asset-card__top">
      <div class="asset-card__left">
        <div class="asset-icon" style="--ac:${h.color}"><span>${h.icon||h.symbol[0]}</span></div>
        <div class="asset-info">
          <div class="asset-row1">
            <span class="asset-symbol">${h.symbol}</span>
            <span class="asset-type-badge">${h.type}</span>
            ${staleBadge}
          </div>
          <div class="asset-name">${h.name}</div>
          <div class="asset-qty mono">${h.qty} units @ $${h.avg_buy.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}</div>
        </div>
      </div>
      <div class="asset-card__right">
        <div class="asset-price mono" data-field="price" data-usd="${h.price}">${priceStr}</div>
        <div class="asset-value mono" data-field="value" data-usd="${h.value}">${valueStr}</div>
        <div class="asset-pnl ${pnlCls} mono" data-field="pnl" data-usd="${h.pnl}">${pnlStr} <span class="pnl-pct">(${fmtPct(h.pnl_pct)})</span></div>
      </div>
    </div>
    <div class="insight insight--${insightLevel}" data-field="insight">
      <span class="insight-dot"></span>
      <span class="insight-msg">${insightMsg}</span>
      <button class="insight-expand-btn" title="Full analysis">Read analysis →</button>
    </div>
    <div class="asset-actions">
      <button class="act-btn act-sell" data-id="${h.id}" data-symbol="${h.symbol}" data-qty="${h.qty}" data-avg="${h.avg_buy}" data-price="${h.price}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 17 9 11 13 15 21 7"/><polyline points="14 7 21 7 21 14"/></svg>Sell
      </button>
      <button class="act-btn act-edit" data-id="${h.id}" data-symbol="${h.symbol}" data-name="${h.name}" data-type="${h.type}" data-qty="${h.qty}" data-avg="${h.avg_buy}" data-color="${h.color}" data-icon="${h.icon||''}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>Edit
      </button>
      <button class="act-btn act-delete" data-id="${h.id}" data-symbol="${h.symbol}">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg>Delete
      </button>
    </div>
  </article>`;
}

function rebuildCardList(data){
  const container=$('#asset-cards');
  if(container){
    container.innerHTML='';
    if(data.holdings.length===0){
      container.innerHTML=`<div class="empty-state"><p>No holdings yet.</p><button class="btn-add-lg" id="btn-add-empty">+ Add Asset</button></div>`;
      $('#btn-add-empty')?.addEventListener('click',openAddModal);
    } else {
      for(const h of data.holdings) container.innerHTML+=buildCardHTML(h);
    }
  }

  const sc=$('#sell-cards');
  if(sc){
    sc.innerHTML='';
    if(data.recent_sells.length===0){
      sc.innerHTML='<div class="empty-state"><p>No closed positions yet.</p></div>';
    } else {
      for(const s of data.recent_sells){
        const cls=s.realized_pnl>=0?'positive':'negative';
        sc.innerHTML+=`
        <div class="sell-card" data-sell-id="${s.id}">
          <div class="sell-card__left">
            <span class="sell-symbol">${s.symbol}</span>
            <span class="sell-name">${s.name}</span>
            <span class="sell-qty mono">${s.qty_sold} units</span>
          </div>
          <div class="sell-card__mid">
            <span class="sell-label">Avg Buy</span><span class="sell-val mono">$${s.avg_buy.toFixed(2)}</span>
            <span class="sell-label">Sell Price</span><span class="sell-val mono">$${s.sell_price.toFixed(2)}</span>
          </div>
          <div class="sell-card__right">
            <span class="sell-pnl ${cls} mono">${fmtSign(s.realized_pnl)}</span>
            <span class="sell-pnl-label">${s.realized_pnl>=0?'Profit':'Loss'}</span>
            <button class="act-btn act-delete-sell" data-sell-id="${s.id}" title="Remove record">✕</button>
          </div>
        </div>`;
      }
    }
  }
}

// ── Service Worker ────────────────────────────────────────────────────────────
if('serviceWorker' in navigator){
  window.addEventListener('load',()=>{
    navigator.serviceWorker.register(API+'/static/sw.js')
      .then(r=>console.log('[SW]',r.scope))
      .catch(e=>console.warn('[SW fail]',e));
  });
}
