// @module auth/sync — Auth token storage, guest/account data merging, conflict resolution, remote sync, session checks
const AUTH_TOKEN_KEY='darayi-auth-token';
function getStoredAuthToken(){try{return localStorage.getItem(AUTH_TOKEN_KEY)||''}catch{return ''}}
function setStoredAuthToken(tok){try{if(tok)localStorage.setItem(AUTH_TOKEN_KEY,String(tok));else localStorage.removeItem(AUTH_TOKEN_KEY)}catch{}}
const api=async(path,opt={})=>{
  const tok=getStoredAuthToken();
  const timeoutMs=Number(opt.timeoutMs)>0?Number(opt.timeoutMs):15000;
  const ctrl=(typeof AbortController!=='undefined'&&!opt.signal)?new AbortController():null;
  const tid=ctrl?setTimeout(()=>ctrl.abort(),timeoutMs):0;
  try{
    const {timeoutMs:_tm,...fetchOpt}=opt;
    const r=await fetch(path,{credentials:'same-origin',...fetchOpt,...(ctrl?{signal:ctrl.signal}:{}),headers:{'x-requested-with':'XMLHttpRequest',...(tok?{'authorization':'Bearer '+tok}:{}),...(opt.body?{'content-type':'application/json'}:{}),...(opt.headers||{})}});
    if(!(r.headers.get('content-type')||'').includes('json'))throw new Error('no_api');
    const j=await r.json();
    if(!r.ok){const e=new Error(j.error||'خطا');e.status=r.status;e.data=j;throw e}
    return j;
  }finally{
    if(tid)clearTimeout(tid);
  }
};
const ACCOUNT_POLL_INTERVAL_MS=240000;
const ACCOUNT_RESUME_MIN_GAP_MS=60000;
let applying=false,syncTimer=0,afterLoginTimer=0,accountPollTimer=0,syncDirty=!!state.dirty,syncWarned=false,remoteRevision=Number(state.remoteRevision)||0,syncVersion=0,syncJob=null,syncConflict=false,syncBlocked=false,lastPollAt=0,syncRetryAttempt=0,needsAfterLoginRetry=false;
function shouldPollRemoteOnResume({nowMs=Date.now(),lastPollAtMs=lastPollAt,isLoggedIn=Boolean(state.user?.remote),dirty=syncDirty,inFlight=Boolean(syncJob),blocked=syncBlocked,conflict=syncConflict}={}){
  if(!isLoggedIn||dirty||inFlight||blocked||conflict)return false;
  if(!(lastPollAtMs>0))return true;
  return (nowMs-lastPollAtMs)>=ACCOUNT_RESUME_MIN_GAP_MS;
}
function clearAccountPollTimer(){
  if(accountPollTimer){clearTimeout(accountPollTimer);accountPollTimer=0;}
}
function scheduleNextAccountPoll(delayMs=null){
  clearAccountPollTimer();
  if(!state.user?.remote)return 0;
  if((typeof document!=='undefined'&&document.hidden)||(typeof navigator!=='undefined'&&navigator.onLine===false))return 0;
  const nowMs=Date.now();
  let waitMs=Number(delayMs);
  if(!Number.isFinite(waitMs)||waitMs<=0){
    const elapsed=lastPollAt>0?Math.max(0,nowMs-lastPollAt):0;
    waitMs=lastPollAt>0?Math.max(15000,ACCOUNT_POLL_INTERVAL_MS-elapsed):ACCOUNT_POLL_INTERVAL_MS;
  }
  waitMs=Math.min(ACCOUNT_POLL_INTERVAL_MS,Math.max(15000,Math.round(waitMs)));
  accountPollTimer=setTimeout(()=>{
    accountPollTimer=0;
    if((typeof document!=='undefined'&&document.hidden)||(typeof navigator!=='undefined'&&navigator.onLine===false))return;
    pollRemote();
  },waitMs);
  return waitMs;
}
function normalizeFeaturedForSig(d){
  const raw=Array.isArray(d?.featured)?[...new Set(d.featured.filter(id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id)))]:[];
  if(!raw.length)return DEFAULT_FEATURED.join(',');
  return raw.join(',');
}
function normalizeSyncFilter(f){
  const k=String(f||'').trim().toLowerCase();
  if(k==='gold')return 'gold_coin';
  if(k==='global')return 'index';
  return ['all','currency','crypto','gold_coin','metal','energy','index','other','watch'].includes(k)?k:'all';
}
function dataSig(d){
  if(!d)return '';
  const h=(Array.isArray(d.holdings)?d.holdings:[])
    .map(x=>`${x.id||''}:${x.assetId||''}:${x.side||'buy'}:${Number(x.qty)||0}:${Number(x.buyPrice)||0}:${Number(x.fee)||0}:${x.wallet||''}:${x.toWallet||''}:${x.date||''}:${String(x.note||'')}`)
    .sort()
    .join('|');
  const w=[...new Set(Array.isArray(d.watch)?d.watch:[])].sort().join(',');
  const f=normalizeFeaturedForSig(d);
  const a=(Array.isArray(d.alerts)?d.alerts:[])
    .map(x=>`${x.id||''}:${x.assetId||''}:${x.direction||'above'}:${Number(x.price)||0}:${x.currency||'IRT'}`)
    .sort()
    .join('|');
  const st=(d.settings&&typeof d.settings==='object')?d.settings:d;
  const pUnit=PORTFOLIO_UNIT_IDS.includes(st.portfolioUnit)?st.portfolioUnit:'toman';
  const hView=st.homeView==='list'?'list':'grid';
  const sg=`${st.theme==='light'?'light':'dark'}:${st.unit==='rial'?'rial':'toman'}:${pUnit}:${hView}:${st.privacy?1:0}:${normalizeSyncFilter(st.filter)}`;
  return `${h}#${w}#${f}#${a}#${sg}`;
}
function hasMeaningfulData(d){
  if(!d)return false;
  const hasHoldings=Array.isArray(d.holdings)&&d.holdings.length>0;
  const defFeat=DEFAULT_FEATURED.join(',');
  const watchArr=Array.isArray(d.watch)?[...new Set(d.watch.filter(id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id)))]:[];
  const hasWatch=watchArr.length>0&&watchArr.join(',')!==defFeat;
  const hasAlerts=Array.isArray(d.alerts)&&d.alerts.length>0;
  const featArr=Array.isArray(d.featured)?[...new Set(d.featured.filter(id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id)))]:[];
  const hasCustomFeatured=(d.featuredCustomized===true&&featArr.length>0)||(featArr.length>0&&featArr.join(',')!==defFeat);
  const st=(d.settings&&typeof d.settings==='object')?d.settings:d;
  const hasNonDefaultSettings=Boolean(st&&(st.theme==='light'||st.unit==='rial'||st.privacy===true||st.homeView==='list'||(st.filter&&st.filter!=='all')||(st.portfolioUnit&&st.portfolioUnit!=='toman')));
  return Boolean(hasHoldings||hasWatch||hasAlerts||hasCustomFeatured||hasNonDefaultSettings);
}
function readStoredAccount(email){
  try{const raw=localStorage.getItem(acctStateKey(email));if(!raw)return null;const p=JSON.parse(raw);return(p&&typeof p==='object')?p:null;}catch{return null;}
}
function mergeSnapshots(baseList,extraList){
  const map=new Map();
  for(const arr of [baseList,extraList]){
    if(!Array.isArray(arr))continue;
    for(const pt of arr){
      if(Array.isArray(pt)&&pt.length===2&&Number.isFinite(pt[0])&&Number.isFinite(pt[1])){
        map.set(pt[0],pt[1]);
      }
    }
  }
  return [...map.entries()].sort((a,b)=>a[0]-b[0]).slice(-5000);
}
function clearGuestBackup(emailLower){
  try{
    localStorage.removeItem(GUEST_STATE_KEY);
    localStorage.removeItem(GUEST_SNAP_KEY);
    if(emailLower)localStorage.removeItem(acctGuestDismissKey(emailLower));
  }catch{}
}
function applyLocalDataToState(localData){
  if(!localData||localData===state)return;
  state.holdings=Array.isArray(localData.holdings)?localData.holdings.map(h=>({...h})):[];
  state.watch=Array.isArray(localData.watch)?[...new Set(localData.watch)]:[];
  state.alerts=Array.isArray(localData.alerts)?localData.alerts.map(a=>({...a})):[];
  const featArr=Array.isArray(localData.featured)?[...new Set(localData.featured.filter(id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id)))]:[];
  if(featArr.length){
    state.featured=featArr;
    state.featuredCustomized=localData.featuredCustomized===true||featArr.join(',')!==DEFAULT_FEATURED.join(',');
  }
  const ls=(localData.settings&&typeof localData.settings==='object')?localData.settings:localData;
  if(ls.theme==='dark'||ls.theme==='light')state.theme=ls.theme;
  if(ls.unit==='rial'||ls.unit==='toman')state.unit=ls.unit;
  if(PORTFOLIO_UNIT_IDS.includes(ls.portfolioUnit))state.portfolioUnit=ls.portfolioUnit;
  if(ls.homeView==='list'||ls.homeView==='grid')state.homeView=ls.homeView;
  if(ls.privacy!==undefined)state.privacy=!!ls.privacy;
  if(ls.filter!==undefined)state.filter=normalizeSyncFilter(ls.filter);
  sanitizeState();
}
function mergeAccountData(serverData,localData){
  const srv=serverData||{};
  const loc=localData||{};
  const txFp=h=>`${h.assetId||''}|${h.side||'buy'}|${Number(h.qty)||0}|${Number(h.buyPrice)||0}|${Number(h.fee)||0}|${String(h.wallet||'').trim()}|${String(h.toWallet||'').trim()}|${String(h.date||'').trim()}|${String(h.note||'').trim()}`;
  const seenIds=new Set();
  const seenFps=new Set();
  const mergedHoldings=[];
  const addHoldings=(list,isLocal)=>{
    if(!Array.isArray(list))return;
    for(const raw of list){
      if(!raw||typeof raw!=='object')continue;
      const h={...raw};
      const fp=txFp(h);
      if(seenFps.has(fp))continue;
      if(h.id&&seenIds.has(h.id)){
        if(!isLocal)continue;
        h.id=uid();
      }
      if(!h.id||!/^[A-Za-z0-9_-]{1,40}$/.test(h.id))h.id=uid();
      seenIds.add(h.id);
      seenFps.add(fp);
      mergedHoldings.push(h);
    }
  };
  addHoldings(srv.holdings,false);
  addHoldings(loc.holdings,true);
  const sideRank=s=>s==='buy'?0:s==='transfer'?1:2;
  mergedHoldings.sort((a,b)=>String(a.date||'').localeCompare(String(b.date||''))||(sideRank(a.side||'buy')-sideRank(b.side||'buy'))||((Number(a.createdAt)||0)-(Number(b.createdAt)||0)));

  const mergedWatch=[...new Set([...(Array.isArray(srv.watch)?srv.watch:[]),...(Array.isArray(loc.watch)?loc.watch:[])])];

  const okId=id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id);
  const srvFeat=(Array.isArray(srv.featured)?srv.featured:[]).filter(okId);
  const locFeat=(Array.isArray(loc.featured)?loc.featured:[]).filter(okId);
  const defStr=DEFAULT_FEATURED.join(',');
  const srvFeatCustom=srvFeat.length>0&&srvFeat.join(',')!==defStr;
  const locFeatCustom=(loc.featuredCustomized===true&&locFeat.length>0)||(locFeat.length>0&&locFeat.join(',')!==defStr);
  let mergedFeatured=DEFAULT_FEATURED.slice();
  if(srvFeatCustom&&locFeatCustom)mergedFeatured=[...new Set([...locFeat,...srvFeat])];
  else if(locFeatCustom)mergedFeatured=[...new Set(locFeat)];
  else if(srvFeat.length)mergedFeatured=[...new Set(srvFeat)];

  const alertIds=new Set();
  const alertFps=new Set();
  const mergedAlerts=[];
  const addAlerts=(list,isLocal)=>{
    if(!Array.isArray(list))return;
    for(const raw of list){
      if(!raw||typeof raw!=='object')continue;
      const a={...raw};
      const fp=`${a.assetId||''}|${a.direction||'above'}|${Number(a.price)||0}|${a.currency||'IRT'}`;
      if(alertFps.has(fp))continue;
      if(a.id&&alertIds.has(a.id)){
        if(!isLocal)continue;
        a.id=uid();
      }
      if(!a.id||!/^[A-Za-z0-9_-]{1,40}$/.test(a.id))a.id=uid();
      alertIds.add(a.id);
      alertFps.add(fp);
      mergedAlerts.push(a);
    }
  };
  addAlerts(srv.alerts,false);
  addAlerts(loc.alerts,true);

  const ss=(srv.settings&&typeof srv.settings==='object')?srv.settings:srv;
  const ls=(loc.settings&&typeof loc.settings==='object')?loc.settings:loc;
  const mergedSettings={
    theme:(ls.theme==='light'||ss.theme==='light')?'light':'dark',
    unit:(ls.unit==='rial'||ss.unit==='rial')?'rial':'toman',
    portfolioUnit:(PORTFOLIO_UNIT_IDS.includes(ls.portfolioUnit)&&ls.portfolioUnit!=='toman')?ls.portfolioUnit:(PORTFOLIO_UNIT_IDS.includes(ss.portfolioUnit)?ss.portfolioUnit:'toman'),
    homeView:(ls.homeView==='list'||ss.homeView==='list')?'list':'grid',
    privacy:Boolean(ls.privacy||ss.privacy),
    filter:(normalizeSyncFilter(ls.filter)!=='all')?normalizeSyncFilter(ls.filter):normalizeSyncFilter(ss.filter)
  };
  return {
    holdings:mergedHoldings.slice(0,500),
    watch:mergedWatch,
    featured:mergedFeatured,
    featuredCustomized:Boolean(srvFeatCustom||locFeatCustom),
    alerts:mergedAlerts.slice(0,50),
    settings:mergedSettings
  };
}
function buildCleanUserState(u,prevPrefs={}){
  const isAdm=!!u.isAdmin;
  return {
    ownerEmail:String(u.email).toLowerCase(),
    featuredCustomized:false,
    pendingGuestCleanup:false,
    dirty:false,
    remoteRevision:0,
    syncedSig:'',
    holdings:[],
    watch:[],
    alerts:[],
    featured:DEFAULT_FEATURED.slice(),
    homeView:prevPrefs.homeView==='list'?'list':'grid',
    theme:prevPrefs.theme==='light'?'light':'dark',
    unit:prevPrefs.unit==='rial'?'rial':'toman',
    portfolioUnit:PORTFOLIO_UNIT_IDS.includes(prevPrefs.portfolioUnit)?prevPrefs.portfolioUnit:'toman',
    privacy:!!prevPrefs.privacy,
    filter:'all',
    query:'',
    lastSync:null,
    user:{name:u.name||u.email.split('@')[0],email:u.email,role:u.role||(isAdm?'admin':'user'),isAdmin:isAdm,isPrimaryAdmin:!!u.isPrimaryAdmin,adminTier:u.adminTier||(isAdm?'secondary':null),remote:true}
  };
}
function switchAccountContext(u){
  if(!u||!u.email)return;
  const newEmail=String(u.email).toLowerCase();
  const prevOwner=(state.ownerEmail||(state.user?.remote?state.user.email:'')||'').toLowerCase()||null;
  const isAdm=!!u.isAdmin;
  const normalizedUser={name:u.name||u.email.split('@')[0],email:u.email,role:u.role||(isAdm?'admin':'user'),isAdmin:isAdm,isPrimaryAdmin:!!u.isPrimaryAdmin,adminTier:u.adminTier||(isAdm?'secondary':null),remote:true};
  if(prevOwner===newEmail){
    state.user=normalizedUser;
    state.ownerEmail=newEmail;
    saveLocalOnly();
    return;
  }
  clearTimeout(syncTimer);
  clearTimeout(afterLoginTimer);
  clearAccountPollTimer();
  syncConflict=false;
  syncBlocked=false;
  needsAfterLoginRetry=false;
  syncRetryAttempt=0;
  // ذخیره وضعیت حساب یا مهمان قبلی در فضای مجزای خودش قبل از تعویض نشست
  if(prevOwner){
    saveLocalOnly();
    saveSnapshotsFor(prevOwner,snapshots);
  }else if(hasMeaningfulData(state)||(Array.isArray(snapshots)&&snapshots.length>0)){
    try{localStorage.setItem(GUEST_STATE_KEY,JSON.stringify({...state,user:null,ownerEmail:null}));}catch{}
    saveSnapshotsFor(null,snapshots);
  }
  const savedTarget=readStoredAccount(newEmail);
  applying=true;
  if(savedTarget&&String(savedTarget.ownerEmail||savedTarget.user?.email||'').toLowerCase()===newEmail){
    state={...buildCleanUserState(u,state),...savedTarget,ownerEmail:newEmail,user:normalizedUser};
    if(Array.isArray(savedTarget.featured))state.featuredCustomized=(savedTarget.featuredCustomized===undefined?true:!!savedTarget.featuredCustomized);
  }else{
    state=buildCleanUserState(u,state);
  }
  sanitizeState();
  remoteRevision=Number(state.remoteRevision)||0;
  syncDirty=!!state.dirty;
  snapshots=loadSnapshotsFor(newEmail);
  saveLocalOnly();
  applying=false;
}
const payload=()=>({baseRevision:remoteRevision,holdings:state.holdings,watch:state.watch,featured:state.featured,alerts:state.alerts.map(({id,assetId,direction,price,currency,triggeredAt})=>({id,assetId,direction,price,currency,triggeredAt:triggeredAt||null})),settings:{theme:state.theme,unit:state.unit,portfolioUnit:state.portfolioUnit,homeView:state.homeView,privacy:state.privacy,filter:state.filter}});
function scheduleSync(){if(!(state.user&&state.user.remote)||applying||syncBlocked||syncConflict)return;syncDirty=true;syncVersion++;clearTimeout(syncTimer);syncTimer=setTimeout(pushRemote,700)}
function promptSyncChoice({title,message,localData,serverResp,isGuestImport=false,guestEmail=null,onDone=null}){
  syncConflict=true;
  clearTimeout(syncTimer);
  const srvHold=serverResp?.data?.holdings?.length||0;
  const locHold=localData?.holdings?.length||0;
  const srvWatch=(Array.isArray(serverResp?.data?.featured)&&serverResp.data.featured.length)?serverResp.data.featured.length:(serverResp?.data?.watch?.length||0);
  const locWatch=(Array.isArray(localData?.featured)&&localData.featured.length)?localData.featured.length:(localData?.watch?.length||0);
  const srvAlert=serverResp?.data?.alerts?.length||0;
  const locAlert=localData?.alerts?.length||0;
  const srvExists=Boolean(serverResp?.exists??(serverResp?.data&&(Number(serverResp?.updatedAt)>0||hasMeaningfulData(serverResp.data))));
  const canMerge=Boolean(srvExists&&hasMeaningfulData(serverResp?.data)&&hasMeaningfulData(localData));
  let resolved=false;
  openModal(title,`
    <div style="display:flex;flex-direction:column;gap:12px">
      <p style="margin:0;line-height:1.8;font-size:12.5px">${escapeHtml(message)}</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <div style="padding:10px;border-radius:12px;background:var(--bg);border:1px solid var(--line);font-size:11px">
          <strong style="display:block;margin-bottom:4px">اطلاعات حساب ابری</strong>
          <div class="muted">معاملات: ${fmt.format(srvHold)} | واچ‌لیست: ${fmt.format(srvWatch)} | هشدارها: ${fmt.format(srvAlert)}</div>
        </div>
        <div style="padding:10px;border-radius:12px;background:var(--bg);border:1px solid var(--line);font-size:11px">
          <strong style="display:block;margin-bottom:4px">اطلاعات این دستگاه</strong>
          <div class="muted">معاملات: ${fmt.format(locHold)} | واچ‌لیست: ${fmt.format(locWatch)} | هشدارها: ${fmt.format(locAlert)}</div>
        </div>
      </div>
      <div class="form-actions" style="flex-direction:column;gap:8px;margin-top:4px">
        ${canMerge?`<button class="btn btn-lime" type="button" id="syncMerge">ادغام هر دو نسخه بدون حذف معاملات (پیشنهادی)</button>`:''}
        <button class="btn btn-dark" type="button" id="syncUseServer">${srvExists?'استفاده از اطلاعات حساب ابری':'شروع با حساب خالی'}</button>
        <button class="btn btn-soft" type="button" id="syncUseLocal">${srvExists?'جایگزینی حساب با اطلاعات این دستگاه':'انتقال اطلاعات این دستگاه به حساب'}</button>
      </div>
    </div>
  `,()=>{
    if(!resolved){
      needsAfterLoginRetry=true;
    }
  });
  if($('#syncMerge')){
    $('#syncMerge').onclick=async()=>{
      resolved=true;
      syncConflict=false;
      closeModal();
      const merged=mergeAccountData(serverResp?.data,localData);
      applying=true;
      applyLocalDataToState(merged);
      if(isGuestImport){
        const guestSnaps=loadSnapshotsFor(null);
        if(guestSnaps.length){
          snapshots=mergeSnapshots(snapshots,guestSnaps);
          saveSnapshotsFor(state.ownerEmail,snapshots);
        }
        state.pendingGuestCleanup=true;
      }
      const baseRev=Number(serverResp?.updatedAt);
      remoteRevision=Number.isFinite(baseRev)?baseRev:0;
      state.remoteRevision=remoteRevision;
      state.dirty=true;
      syncDirty=true;
      syncVersion++;
      syncBlocked=false;
      saveLocalOnly();
      applying=false;
      renderAll();
      const pushed=await pushRemote();
      if(pushed&&isGuestImport){
        clearGuestBackup(guestEmail||state.ownerEmail);
        state.pendingGuestCleanup=false;
        saveLocalOnly();
        toast('اطلاعات مهمان و حساب با موفقیت ادغام و ذخیره شدند.');
      }
      if(typeof onDone==='function')onDone();
    };
  }
  $('#syncUseServer').onclick=()=>{
    resolved=true;
    syncConflict=false;
    if(isGuestImport&&guestEmail){try{localStorage.setItem(acctGuestDismissKey(guestEmail),dataSig(localData)||'1')}catch{}}
    closeModal();
    if(srvExists){
      applyRemote(serverResp.data,serverResp.updatedAt);
    }else{
      applying=true;
      remoteRevision=0;
      state.remoteRevision=0;
      state.holdings=[];state.watch=[];state.alerts=[];
      state.featured=DEFAULT_FEATURED.slice();state.featuredCustomized=false;
      state.pendingGuestCleanup=false;
      state.dirty=false;syncDirty=false;syncBlocked=false;
      state.syncedSig=dataSig(state);
      saveLocalOnly();
      applying=false;
      renderAll();
    }
    if(typeof onDone==='function')onDone();
  };
  $('#syncUseLocal').onclick=async()=>{
    resolved=true;
    syncConflict=false;
    closeModal();
    applying=true;
    applyLocalDataToState(localData);
    if(isGuestImport){
      const guestSnaps=loadSnapshotsFor(null);
      if(guestSnaps.length){
        snapshots=mergeSnapshots(snapshots,guestSnaps);
        saveSnapshotsFor(state.ownerEmail,snapshots);
      }
      state.pendingGuestCleanup=true;
    }
    const baseRev=Number(serverResp?.updatedAt);
    remoteRevision=Number.isFinite(baseRev)?baseRev:0;
    state.remoteRevision=remoteRevision;
    state.dirty=true;
    syncDirty=true;
    syncVersion++;
    syncBlocked=false;
    saveLocalOnly();
    applying=false;
    renderAll();
    const pushed=await pushRemote();
    if(pushed&&isGuestImport){
      clearGuestBackup(guestEmail||state.ownerEmail);
      state.pendingGuestCleanup=false;
      saveLocalOnly();
      toast('اطلاعات این دستگاه با موفقیت به حساب منتقل شد.');
    }
    if(typeof onDone==='function')onDone();
  };
}
async function pushRemote(){
  if(!state.user?.remote||!syncDirty||syncJob||syncBlocked||syncConflict)return false;
  clearTimeout(syncTimer);
  const version=syncVersion,body=JSON.stringify(payload());
  syncJob=true;
  try{
    const j=await api('/api/me/data',{method:'PUT',body});
    remoteRevision=(j.updatedAt!==undefined&&j.updatedAt!==null)?Number(j.updatedAt):remoteRevision;
    state.remoteRevision=remoteRevision;
    state.syncedSig=dataSig(state);
    syncDirty=syncVersion!==version;
    state.dirty=syncDirty;
    if(state.pendingGuestCleanup){
      clearGuestBackup(state.ownerEmail);
      state.pendingGuestCleanup=false;
    }
    saveLocalOnly();
    syncWarned=false;
    syncConflict=false;
    syncRetryAttempt=0;
    if(j.data?.alerts)mergeTriggered(j.data.alerts);
    lastPollAt=Date.now();
    scheduleNextAccountPoll(ACCOUNT_POLL_INTERVAL_MS);
    if(syncDirty)syncTimer=setTimeout(pushRemote,700);
    return true;
  }catch(e){
    if(e.status===401){
      syncDirty=true;
      state.dirty=true;
      syncBlocked=true;
      saveLocalOnly();
      syncJob=null;
      checkSession(false);
      return false;
    }
    if(e.status===409){
      syncDirty=false;
      state.dirty=true;
      syncConflict=true;
      syncRetryAttempt=0;
      saveLocalOnly();
      try{
        const j=(e.data&&e.data.data)?e.data:await api('/api/me/data?fresh=1');
        if(j&&j.ok!==false&&j.data){
          if(dataSig(j.data)===dataSig(state)){applyRemote(j.data,j.updatedAt)}
          else{promptSyncChoice({title:'تضاد در همگام‌سازی',message:'اطلاعات این حساب در دستگاه دیگری تغییر کرده است. کدام نسخه حفظ شود؟',localData:state,serverResp:j})}
        }else{toast('خطا در دریافت آخرین نسخه از سرور.')}
      }catch{toast('خطا در بررسی نسخه جدید حساب.')}
      return false;
    }
    syncDirty=true;
    state.dirty=true;
    saveLocalOnly();
    syncRetryAttempt=Math.min(syncRetryAttempt+1,5);
    const waitMs=Math.min(120000,5000*Math.pow(2,syncRetryAttempt-1));
    if(!syncWarned){
      syncWarned=true;
      toast(e.status===503?'سرور موقتاً در دسترس نیست؛ همگام‌سازی دوباره تلاش می‌شود.':'همگام‌سازی انجام نشد؛ اطلاعات روی دستگاه حفظ شد.');
    }
    if((typeof navigator==='undefined'||navigator.onLine!==false)&&(typeof document==='undefined'||!document.hidden)){
      syncTimer=setTimeout(pushRemote,waitMs);
    }
    return false;
  }finally{
    syncJob=null;
    updateTrust();
  }
}
function showConflict(j){syncConflict=false;syncDirty=false;if(j?.data)applyRemote(j.data,j.updatedAt);closeModal()}
async function pollRemote(){
  if(!state.user?.remote||syncDirty||syncJob||syncBlocked||syncConflict)return;
  lastPollAt=Date.now();
  try{
    const j=await api('/api/me/data?rev='+encodeURIComponent(remoteRevision));
    if(!j||j.ok===false)return;
    if(j.unchanged)return;
    const srvRev=Number(j.updatedAt)||0;
    if(j.exists&&srvRev!==remoteRevision){
      applyRemote(j.data,srvRev);
    }else if(!j.exists&&remoteRevision>0){
      if(hasMeaningfulData(state)){
        promptSyncChoice({title:'تضاد در وضعیت حساب',message:'داده‌های ابری این حساب در دسترس نیست یا در دستگاه دیگری پاک شده است، اما اطلاعاتی روی این دستگاه وجود دارد. کدام وضعیت حفظ شود؟',localData:state,serverResp:j});
      }else{
        applying=true;
        remoteRevision=0;
        state.remoteRevision=0;
        state.holdings=[];state.watch=[];state.alerts=[];
        state.featured=DEFAULT_FEATURED.slice();state.featuredCustomized=false;
        state.dirty=false;syncDirty=false;syncConflict=false;
        state.syncedSig=dataSig(state);
        saveLocalOnly();
        applying=false;
        renderAll();
      }
    }else if(j.data?.alerts){
      mergeTriggered(j.data.alerts);
    }
  }catch{}finally{
    if(state.user?.remote)scheduleNextAccountPoll(ACCOUNT_POLL_INTERVAL_MS);
  }
}
function mergeTriggered(list){if(!Array.isArray(list))return;let ch=false;for(const a of state.alerts){const r=list.find(x=>x.id===a.id);if(r&&((r.triggeredAt||null)!==a.triggeredAt||(r.attempts||0)!==(a.attempts||0))){a.triggeredAt=r.triggeredAt||a.triggeredAt||null;a.attempts=r.attempts||0;ch=true}}if(ch){applying=true;saveLocalOnly();applying=false;renderAlertsPreview()}}
function applyRemote(d,rev){applying=true;if(rev!==undefined&&rev!==null&&Number.isFinite(Number(rev))){remoteRevision=Number(rev);state.remoteRevision=remoteRevision}state.holdings=Array.isArray(d?.holdings)?d.holdings:[];state.watch=Array.isArray(d?.watch)?d.watch:[];const remoteFeat=Array.isArray(d?.featured)?d.featured.filter(id=>typeof id==='string'&&/^[a-z0-9_]{1,64}$/.test(id)):[];if(remoteFeat.length){state.featured=remoteFeat;state.featuredCustomized=true;}else{state.featured=DEFAULT_FEATURED.slice();state.featuredCustomized=false;}state.alerts=Array.isArray(d?.alerts)?d.alerts:[];if(d&&d.settings&&typeof d.settings==='object'){const s=d.settings;state.theme=s.theme==='light'?'light':'dark';state.unit=s.unit==='rial'?'rial':'toman';if(PORTFOLIO_UNIT_IDS.includes(s.portfolioUnit))state.portfolioUnit=s.portfolioUnit;if(s.homeView==='list'||s.homeView==='grid')state.homeView=s.homeView;state.privacy=!!s.privacy;state.filter=normalizeSyncFilter(s.filter);}sanitizeState();syncDirty=false;syncBlocked=false;syncConflict=false;needsAfterLoginRetry=false;syncRetryAttempt=0;state.dirty=false;state.pendingGuestCleanup=false;state.remoteRevision=remoteRevision;state.syncedSig=dataSig(state);saveLocalOnly();applying=false;lastPollAt=Date.now();scheduleNextAccountPoll(ACCOUNT_POLL_INTERVAL_MS);renderAll()}
async function afterLogin(){
  if(!state.user?.remote)return;
  const emailLower=String(state.user.email||'').toLowerCase();
  clearTimeout(afterLoginTimer);
  try{
    const j=await api('/api/me/data?fresh=1');
    if(!j||j.ok===false||!j.data)throw new Error('invalid_server_data');
    syncBlocked=false;
    needsAfterLoginRetry=false;
    const srvRev=Number(j.updatedAt)||0;
    const srvExists=!!j.exists;
    const srvHasData=srvExists&&hasMeaningfulData(j.data);
    const srvSig=dataSig(j.data);
    const sameAcctDirty=Boolean(state.dirty&&state.ownerEmail===emailLower&&(hasMeaningfulData(state)||state.pendingGuestCleanup)&&dataSig(state)!==srvSig);
    const guestRecRaw=readStoredAccount(null);
    const guestSnaps=loadSnapshotsFor(null);
    const guestHasData=Boolean(guestRecRaw&&(hasMeaningfulData(guestRecRaw)||guestSnaps.length>0));
    const guestSig=guestRecRaw?dataSig(guestRecRaw):'';
    const dismissedSig=(()=>{try{return localStorage.getItem(acctGuestDismissKey(emailLower))||''}catch{return ''}})();
    const guestDismissed=Boolean(dismissedSig&&guestSig&&dismissedSig===guestSig);
    const guestRec=(!guestDismissed&&guestHasData)?guestRecRaw:null;
    const guestDiff=Boolean(!sameAcctDirty&&guestRec&&(guestSig!==srvSig||guestSnaps.length>0));
    if(!srvHasData){
      remoteRevision=srvExists?srvRev:0;
      state.remoteRevision=remoteRevision;
      if(sameAcctDirty){
        syncDirty=true;
        syncVersion++;
        syncConflict=false;
        saveLocalOnly();
        renderAll();
        const pushed=await pushRemote();
        if(pushed&&state.pendingGuestCleanup){
          clearGuestBackup(emailLower);
          state.pendingGuestCleanup=false;
          saveLocalOnly();
        }
        return;
      }
      if(guestRec){
        applying=true;
        applyLocalDataToState(guestRec);
        if(guestSnaps.length){
          snapshots=mergeSnapshots(snapshots,guestSnaps);
          saveSnapshotsFor(emailLower,snapshots);
        }
        remoteRevision=srvExists?srvRev:0;
        state.remoteRevision=remoteRevision;
        state.dirty=true;
        state.pendingGuestCleanup=true;
        syncDirty=true;
        syncVersion++;
        syncConflict=false;
        syncBlocked=false;
        saveLocalOnly();
        applying=false;
        renderAll();
        const pushed=await pushRemote();
        if(pushed){
          clearGuestBackup(emailLower);
          state.pendingGuestCleanup=false;
          saveLocalOnly();
          toast('اطلاعات مهمان با موفقیت به حساب شما منتقل شد.');
        }
        return;
      }
      applying=true;state.dirty=false;state.pendingGuestCleanup=false;syncDirty=false;state.syncedSig=dataSig(state);saveLocalOnly();applying=false;
      lastPollAt=Date.now();
      scheduleNextAccountPoll(ACCOUNT_POLL_INTERVAL_MS);
      renderAll();
      return;
    }
    if(sameAcctDirty){
      promptSyncChoice({title:'تضاد اطلاعات آفلاین و سرور',message:'بین اطلاعات ذخیره نشده روی این دستگاه و اطلاعات حساب در سرور تفاوت وجود دارد. کدام نسخه حفظ شود؟',localData:state,serverResp:j});
      renderAll();
      return;
    }
    if(guestDiff){
      promptSyncChoice({title:'اطلاعات مهمان روی دستگاه',message:'این حساب از قبل اطلاعات ذخیره شده دارد و هم‌زمان داده‌های مهمان هم روی دستگاه موجود است. کدام نسخه استفاده شود؟',localData:guestRec,serverResp:j,isGuestImport:true,guestEmail:emailLower});
      renderAll();
      return;
    }
    applyRemote(j.data,srvRev);
  }catch{
    syncBlocked=true;
    needsAfterLoginRetry=true;
    clearTimeout(syncTimer);
    syncDirty=!!state.dirty;
    clearTimeout(afterLoginTimer);
    if((typeof navigator==='undefined'||navigator.onLine!==false)&&(typeof document==='undefined'||!document.hidden)){
      afterLoginTimer=setTimeout(()=>{if(state.user?.remote&&needsAfterLoginRetry&&(typeof navigator==='undefined'||navigator.onLine!==false)&&(typeof document==='undefined'||!document.hidden))afterLogin();},15000);
    }
    toast('خطا در دریافت اطلاعات حساب از سرور؛ تلاش مجدد به‌صورت خودکار انجام می‌شود.');
    renderAll();
  }
}
async function checkSession(welcome){const q=new URLSearchParams(location.search),hq=new URLSearchParams(String(location.hash||'').replace(/^#/,'')),ae=q.get('auth_error'),lc=hq.get('login_code'),hasLegacyLt=hq.has('login_token')||q.has('login_token');if(ae||lc||hasLegacyLt||q.has('login_code'))history.replaceState(null,'',location.pathname);
if(lc){try{const ex=await api('/api/auth/web/exchange',{method:'POST',body:JSON.stringify({code:lc})});if(ex&&ex.ok&&ex.token)setStoredAuthToken(ex.token);else toast('لینک ورود نامعتبر یا منقضی شده است؛ دوباره تلاش کن.');}catch{toast('لینک ورود نامعتبر یا منقضی شده است؛ دوباره تلاش کن.');}}
if(ae)toast(({denied:'ورود با گوگل لغو شد.',state:'ورود منقضی شد؛ دوباره تلاش کن.',token:'ورود با گوگل ناموفق بود.',claims:'حساب گوگل تأیید نشد.',invalid:'درخواست ورود نامعتبر بود.'})[ae]||'ورود ناموفق بود.');
try{const j=await api('/api/me');if(j.user&&j.user.email){switchAccountContext(j.user);renderAll();await afterLogin();if(welcome)toast('خوش آمدی '+state.user.name)}else if(state.user&&state.user.remote){clearAccountPollTimer();setStoredAuthToken('');state.user=null;state.ownerEmail=null;applying=true;state.holdings=[];state.watch=[];state.alerts=[];state.featured=DEFAULT_FEATURED.slice();state.featuredCustomized=false;state.remoteRevision=0;state.dirty=false;state.pendingGuestCleanup=false;state.syncedSig='';syncDirty=false;syncBlocked=false;syncConflict=false;snapshots=loadSnapshotsFor(null);try{localStorage.setItem('darayi-v5',JSON.stringify(state));}catch{}applying=false;renderAll();}}catch{if(state.user&&state.user.remote)renderAll();}}
