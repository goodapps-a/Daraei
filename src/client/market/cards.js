// @module market/cards — Ticker items, market/featured cards, featured grid rendering, and progressive featured asset picker
function ticker(a, iconOpts){
  const t = assetTitles(a);
  return `<article class="ticker" style="--ticker:${safeColor(a.color)}" data-detail="${escapeHtml(a.id)}"><div class="ticker-top">${assetIcon(a, iconOpts && typeof iconOpts === 'object' ? iconOpts : { loading: 'eager' })}<div style="text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}"><div class="ticker-name" style="text-align:right;${t.isCrypto ? 'direction:ltr;font-weight:900' : 'direction:rtl'}">${escapeHtml(t.title)}</div><div class="ticker-symbol" style="text-align:right;${t.isCrypto ? 'direction:ltr;font-size:10px;color:var(--muted)' : 'direction:rtl'}">${escapeHtml(t.sub)}</div></div></div><div class="ticker-price">${quote(a)}</div><div class="ticker-foot"><span class="change ${a.change>=0?'up':'down'}">${fmtPctSign(a.change)}</span><span class="spark">${spark(a)}</span></div></article>`;
}
function marketCard(a, iconOpts){
  const t = assetTitles(a);
  const srcHtml = isAdminUser() ? `<div class="source">${escapeHtml(srcLabel(a))}</div>` : '';
  return `<article class="market-card" data-detail="${escapeHtml(a.id)}" style="--ticker:${safeColor(a.color)}"><div class="card-top">${assetIcon(a, iconOpts && typeof iconOpts === 'object' ? iconOpts : { loading: 'lazy' })}<div style="min-width:0;flex:1;text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}"><div class="asset-name" style="text-align:right;${t.isCrypto ? 'direction:ltr;font-weight:900' : 'direction:rtl'}">${escapeHtml(t.title)}</div><div class="asset-symbol" style="text-align:right;${t.isCrypto ? 'direction:ltr;font-size:10.5px;color:var(--muted)' : 'direction:rtl'}">${escapeHtml(t.sub)}</div></div></div><div class="price">${quote(a)}</div><div class="card-bottom"><span class="change ${a.change>=0?'up':'down'}">${fmtPctSign(a.change)}</span><span class="spark">${spark(a)}</span></div>${srcHtml}</article>`;
}
const srcLabel=a=>quality(a);

function featCard(a, iconOpts){
  const up=a.change>=0;
  const t = assetTitles(a);
  const srcHtml = isAdminUser() ? `<div class="source">${escapeHtml(srcLabel(a))}</div>` : '';
  return `<article class="market-card" data-detail="${escapeHtml(a.id)}" style="--ticker:${safeColor(a.color)}"><div class="card-top">${assetIcon(a, iconOpts && typeof iconOpts === 'object' ? iconOpts : { loading: 'eager' })}<div style="min-width:0;flex:1;text-align:right;${t.isCrypto ? 'direction:ltr' : 'direction:rtl'}"><div class="asset-name" style="text-align:right;${t.isCrypto ? 'direction:ltr;font-weight:900' : 'direction:rtl'}">${escapeHtml(t.title)}</div><div class="asset-symbol" style="text-align:right;${t.isCrypto ? 'direction:ltr;font-size:10.5px;color:var(--muted)' : 'direction:rtl'}">${escapeHtml(t.sub)}</div></div></div><div class="price">${quote(a)}</div><div class="card-bottom"><span class="change ${up?'up':'down'}">${fmtPctSign(a.change)}</span><span class="spark">${spark(a)}</span></div>${srcHtml}</article>`;
}
function renderFeatured(){
  if(fd)return;
  const grid=$('#featuredGrid');
  if(!grid)return;
  const items=state.featured.map(id=>assets.find(a=>a.id===id)).filter(Boolean);
  if(state.homeView==='list'){
    grid.className='market-list-mode';
    grid.innerHTML=items.map((a,i)=>marketListRow(a,{loading:i<12?'eager':'lazy'})).join('');
  }else{
    grid.className='market-grid';
    grid.innerHTML=items.map((a,i)=>featCard(a,{loading:i<12?'eager':'lazy'})).join('');
  }
}
const PICKER_BATCH_SIZE=60;
function pickerSearchKey(a){
  return normFa(a.name+' '+a.symbol+' '+(a.en||'')+' '+(a.cat==='crypto'?getCryptoFullName(a):'')+' '+a.id);
}
function renderFeaturedPickerRow(a,isChecked){
  const t=assetTitles(a);
  return `<button type="button" class="asset-option" role="checkbox" aria-checked="${isChecked}" data-feat="${escapeHtml(a.id)}">${assetIcon(a,{loading:'lazy'})}<span class="option-copy" style="text-align:right;${t.isCrypto?'direction:ltr':'direction:rtl'}"><strong style="text-align:right;${t.isCrypto?'direction:ltr;font-weight:900':'direction:rtl'}">${escapeHtml(t.title)}</strong><small style="text-align:right;${t.isCrypto?'direction:ltr':'direction:rtl'}">${escapeHtml(t.sub)}</small></span><span class="check-box"></span></button>`;
}
function featuredPicker(){
  const okId=id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id);
  let sel=[...new Set((Array.isArray(state.featured)?state.featured:DEFAULT_FEATURED).filter(okId))];
  let selView=state.homeView==='list'?'list':'grid';
  let currentCat='all';
  const sorted=sortAssetsStandard(assets);
  const searchEntries=sorted.map(a=>({a,s:pickerSearchKey(a)}));
  let filtered=sorted;
  let renderedCount=0;
  openModal('مدیریت واچ‌لیست',`<p class="muted" style="font-size:11.5px;margin:0 0 10px">هر ارزی را خواستی تیک بزن تا در واچ‌لیست داشبورد نمایش داده شود (بدون محدودیت). انتخاب‌شده: <b id="featCount"></b></p><div class="asset-picker feat-picker-tall"><input id="featSearch" class="asset-picker-search" type="search" placeholder="جست‌وجوی ارز، طلا یا رمزارز…" autocomplete="off" aria-label="جست‌وجوی دارایی" style="margin-bottom:8px;height:40px"><div class="filter-row picker-cat-row" id="featCats" style="justify-content:flex-start"><button type="button" class="filter active" data-feat-cat="all">همه</button><button type="button" class="filter" data-feat-cat="currency">ارز</button><button type="button" class="filter" data-feat-cat="crypto">ارز دیجیتال</button><button type="button" class="filter" data-feat-cat="gold_coin">طلا و سکه</button><button type="button" class="filter" data-feat-cat="metal">فلز</button><button type="button" class="filter" data-feat-cat="energy">انرژی</button><button type="button" class="filter" data-feat-cat="index">شاخص</button><button type="button" class="filter" data-feat-cat="other">متفرقه</button></div><div class="asset-picker-list" id="featList"></div></div><div class="feat-view-row"><span class="feat-view-label">حالت نمایش داشبورد</span><div class="feat-view-toggle" id="featViewToggle" role="group" aria-label="حالت نمایش داشبورد"><button type="button" data-home-view="grid" class="${selView==='grid'?'active':''}" aria-pressed="${selView==='grid'}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>گرید</button><button type="button" data-home-view="list" class="${selView==='list'?'active':''}" aria-pressed="${selView==='list'}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1.2" fill="currentColor"/><circle cx="4" cy="12" r="1.2" fill="currentColor"/><circle cx="4" cy="18" r="1.2" fill="currentColor"/></svg>لیست</button></div></div><div class="form-actions" style="margin-top:14px"><button class="btn btn-dark" type="button" id="featSave">ذخیره</button><button class="btn btn-soft" type="button" id="featCancel">انصراف</button></div>`);
  const listEl=$('#featList');
  const appendBatch=()=>{
    if(!listEl||renderedCount>=filtered.length)return;
    const next=filtered.slice(renderedCount,renderedCount+PICKER_BATCH_SIZE);
    renderedCount+=next.length;
    if(!next.length)return;
    const html=next.map(a=>renderFeaturedPickerRow(a,sel.includes(a.id))).join('');
    listEl.insertAdjacentHTML('beforeend',html);
  };
  const matchCat=(a)=>{
    if(currentCat==='all')return true;
    const c=String(a.cat||'').toLowerCase();
    if(currentCat==='gold_coin')return c==='gold_coin'||c==='gold'||c==='coin';
    return c===currentCat;
  };
  const resetList=(qRaw)=>{
    if(!listEl)return;
    const q=normFa(String(qRaw||'').trim());
    const words=q.split(/\s+/).filter(Boolean);
    filtered=(words.length||currentCat!=='all')
      ?searchEntries.filter(e=>(words.length?words.every(w=>e.s.includes(w)):true)&&matchCat(e.a)).map(e=>e.a)
      :sorted;
    renderedCount=0;
    listEl.innerHTML='';
    listEl.scrollTop=0;
    if(!filtered.length){
      listEl.innerHTML='<div class="muted" style="font-size:11.5px;padding:12px;text-align:center">موردی یافت نشد</div>';
      return;
    }
    appendBatch();
  };
  resetList('');
  const count=()=>{const cEl=$('#featCount');if(cEl)cEl.textContent=fmt.format(sel.length)+' ارز'};
  count();
  listEl.addEventListener('scroll',()=>{
    if(renderedCount<filtered.length&&listEl.scrollTop+listEl.clientHeight>=listEl.scrollHeight-180)appendBatch();
  },{passive:true});
  listEl.onclick=e=>{
    const b=e.target.closest('[data-feat]');
    if(!b)return;
    e.preventDefault();
    e.stopPropagation();
    const id=b.dataset.feat;
    if(!okId(id))return;
    if(sel.includes(id))sel=sel.filter(x=>x!==id);
    else sel.push(id);
    b.setAttribute('aria-checked',String(sel.includes(id)));
    count();
  };
  $('#featCats')?.addEventListener('click',e=>{
    const b=e.target.closest('[data-feat-cat]');
    if(!b)return;
    $$('#featCats .filter').forEach(x=>x.classList.remove('active'));
    b.classList.add('active');
    currentCat=b.dataset.featCat||'all';
    resetList($('#featSearch')?.value||'');
  });
  $('#featViewToggle')?.addEventListener('click',e=>{
    const btn=e.target.closest('[data-home-view]');
    if(!btn)return;
    e.preventDefault();
    e.stopPropagation();
    selView=btn.dataset.homeView==='list'?'list':'grid';
    $$('#featViewToggle button').forEach(b=>{
      const on=b.dataset.homeView===selView;
      b.classList.toggle('active',on);
      b.setAttribute('aria-pressed',String(on));
    });
  });
  $('#featSearch').oninput=e=>resetList(e.target.value);
  $('#featCancel').onclick=closeModal;
  $('#featSave').onclick=e=>{
    if(e){e.preventDefault();e.stopPropagation();}
    if(!sel.length){toast('حداقل یک ارز انتخاب کن');return}
    const nextList=[...new Set(sel.filter(okId))];
    state.featured=nextList;
    state.watch=nextList.slice();
    state.homeView=selView==='list'?'list':'grid';
    state.featuredCustomized=true;
    sanitizeState();
    persist();
    if(state.user&&state.user.remote&&!syncBlocked&&!syncConflict&&navigator.onLine!==false){
      clearTimeout(syncTimer);
      pushRemote();
    }
    renderFeatured();
    if(state.filter==='watch')renderMarket();
    queueMicrotask(hydrateSparks);
    closeModal();
    toast('واچ‌لیست و تنظیمات داشبورد ذخیره شد');
  };
}
