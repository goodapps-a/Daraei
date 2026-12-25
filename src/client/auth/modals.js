// @module auth/modals — Email/password/OTP/Google OAuth modals, forgot/reset password flows, and profile/account management modal
const faDigits=v=>String(v).replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const emailRe=/^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const eyeSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const eyeOffSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;
const pwField=(id,label,ac,ph='حداقل ۸ کاراکتر')=>`<div class="field"><label for="${id}">${label}</label><div class="pw-wrap"><input id="${id}" type="password" autocomplete="${ac}" placeholder="${ph}"><button type="button" class="pw-toggle" data-pw="${id}" aria-label="نمایش رمز">${eyeSvg}</button></div></div>`;
function authWire(go){
  $$('[data-pw]').forEach(b=>{
    b.onclick=()=>{
      const i=$('#'+b.dataset.pw);
      if(!i)return;
      const show=i.type==='password';
      i.type=show?'text':'password';
      b.innerHTML=show?eyeOffSvg:eyeSvg;
      b.setAttribute('aria-label', show?'پنهان کردن رمز':'نمایش رمز');
    };
  });
  const af=$('#authForm');
  if(af)af.addEventListener('submit',e=>e.preventDefault());
  $$('#modalBody input').forEach(i=>i.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();go()}}));
}
const authErr=(m,t)=>{m.className='auth-msg err';m.textContent=t};
let turnstileLoadPromise=null;
function ensureTurnstileScript(){
  if(typeof window!=='undefined'&&window.turnstile&&typeof window.turnstile.render==='function')return Promise.resolve(window.turnstile);
  if(turnstileLoadPromise)return turnstileLoadPromise;
  turnstileLoadPromise=new Promise((resolve,reject)=>{
    if(typeof document==='undefined')return reject(new Error('no_dom'));
    const existing=document.querySelector('script[data-malet-turnstile="1"]');
    if(existing){
      existing.addEventListener('load',()=>window.turnstile?resolve(window.turnstile):reject(new Error('turnstile_load_failed')),{once:true});
      existing.addEventListener('error',()=>reject(new Error('turnstile_load_failed')),{once:true});
      return;
    }
    const s=document.createElement('script');
    s.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async=true;s.defer=true;s.dataset.maletTurnstile='1';
    s.onload=()=>window.turnstile?resolve(window.turnstile):reject(new Error('turnstile_load_failed'));
    s.onerror=()=>{turnstileLoadPromise=null;reject(new Error('turnstile_load_failed'));};
    document.head.appendChild(s);
  });
  return turnstileLoadPromise;
}
async function authCall(path,body,btn,msg,onError){btn.disabled=true;msg.className='auth-msg';msg.textContent='لطفاً صبر کن…';try{const j=await api(path,{method:'POST',body:JSON.stringify(body)});if(j&&j.token)setStoredAuthToken(j.token);if(j&&j.user&&j.user.email){switchAccountContext(j.user);}msg.textContent='';return j}catch(e){authErr(msg,e.message==='no_api'?'سرور در دسترس نیست؛ ورود فقط در نسخهٔ منتشرشده کار می‌کند.':e.message);if(typeof onError==='function')onError(e);return null}finally{btn.disabled=false}}
const authDone=async(t)=>{
  closeModal();
  await checkSession(true);
  if (state.user?.isAdmin || state.user?.role === 'admin') {
    renderAll();
    goto('admin');
    toast('ورود با دسترسی مدیر کل سیستم');
  } else if (t) {
    toast(t);
  }
};
function authModal(initialOpt = 'email', prefill = {}) {
  let step = 'email';
  let formState = {
    name: prefill.name || '',
    email: prefill.email || '',
    pass: '',
    secret: '',
    hasPassword: true,
    hasGoogle: false,
    turnstileRequired: false,
    turnstileSiteKey: (window.authConfig && window.authConfig.turnstileSiteKey) || '',
    turnstileToken: ''
  };
  let turnstileWidgetId = null;
  if (typeof initialOpt === 'object' && initialOpt !== null) {
    step = initialOpt.step || (initialOpt.email ? 'login' : 'email');
    formState.email = initialOpt.email || formState.email;
    formState.name = initialOpt.name || formState.name;
    formState.hasPassword = initialOpt.hasPassword !== undefined ? !!initialOpt.hasPassword : true;
    formState.hasGoogle = !!initialOpt.hasGoogle;
  } else if (initialOpt === 'login' || initialOpt === 'register' || initialOpt === 'claim_admin') {
    step = (initialOpt === 'claim_admin') ? 'claim_admin' : (prefill.email ? initialOpt : 'email');
  }

  const googleSvg = `<svg width="18" height="18" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>`;

  const renderAuthModal = () => {
    const isEmailStep = step === 'email';
    const isLogin = step === 'login';
    const isClaimAdmin = step === 'claim_admin';

    const title = isEmailStep
      ? 'ورود یا ثبت‌نام'
      : isLogin
        ? 'ورود به حساب کاربری'
        : isClaimAdmin
          ? 'انتخاب مدیر کل سیستم'
          : 'ثبت‌نام جدید';

    let bodyHtml = '';
    if (isEmailStep) {
      const showClaimBtn = Boolean(window.authConfig && window.authConfig.canClaimPrimaryAdmin);
      bodyHtml = `
        <div class="auth-box">
          <form id="authForm" style="display:flex;flex-direction:column;gap:10px">
            <div class="field">
              <label for="aEmail">ایمیل</label>
              <div class="modern-input-wrap">
                <input id="aEmail" type="email" inputmode="email" autocomplete="email" placeholder="name@example.com" value="${escapeHtml(formState.email)}" required>
              </div>
            </div>
            <div class="auth-msg" id="aMsg" style="margin-top:0"></div>
            <button class="btn btn-dark" type="button" id="aSubmit" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">ادامه</button>
          </form>

          <div class="or" style="margin:4px 0">یا</div>

          <button type="button" class="btn btn-soft google-btn" id="googleBtn" style="height:44px;border-radius:13px;display:flex;align-items:center;justify-content:center;gap:10px;font-weight:700;width:100%">
            ${googleSvg}
            ورود با جیمیل (گوگل)
          </button>
          ${showClaimBtn ? `
            <button type="button" class="btn btn-soft" id="goClaimAdmin" style="height:40px;border-radius:13px;font-size:12px;font-weight:700;width:100%;margin-top:4px">
              انتخاب مدیر کل سیستم (با سیکرت)
            </button>
          ` : ''}
        </div>
      `;
    } else if (isClaimAdmin) {
      bodyHtml = `
        <div class="auth-box">
          <p class="muted" style="font-size:11.5px;margin:0;line-height:1.7">تنها ادمین اول با سیکرت تعریف می‌شود؛ ادمین‌های بعدی را خود مدیر اصلی مستقیماً از داخل پنل مدیریت مشخص می‌کند و نیازی به سیکرت ندارند.</p>
          <form id="authForm" style="display:flex;flex-direction:column;gap:10px">
            <div class="field">
              <label for="aName">نام مدیر کل</label>
              <div class="modern-input-wrap">
                <input id="aName" type="text" autocomplete="name" placeholder="مدیر کل دارایی" value="${escapeHtml(formState.name)}" maxlength="40" style="direction:rtl;text-align:right">
              </div>
            </div>
            <div class="field">
              <label for="aEmail">ایمیل مدیر کل</label>
              <div class="modern-input-wrap">
                <input id="aEmail" type="email" inputmode="email" autocomplete="email" placeholder="admin@example.com" value="${escapeHtml(formState.email)}" required>
              </div>
            </div>
            <div class="field">
              <label for="aPass">رمز عبور شخصی (حداقل ۸ کاراکتر)</label>
              <div class="pw-wrap modern-input-wrap">
                <input id="aPass" type="password" autocomplete="new-password" placeholder="رمز عبور حساب مدیر کل" value="${escapeHtml(formState.pass)}" required>
                <button type="button" class="pw-toggle" data-pw="aPass" aria-label="نمایش رمز">${eyeSvg}</button>
              </div>
            </div>
            <div class="field">
              <label for="aSecret">سیکرت ادمین کل</label>
              <div class="pw-wrap modern-input-wrap">
                <input id="aSecret" type="password" autocomplete="off" placeholder="سیکرت تنظیم‌شده در سرور" value="${escapeHtml(formState.secret)}" required>
                <button type="button" class="pw-toggle" data-pw="aSecret" aria-label="نمایش سیکرت">${eyeSvg}</button>
              </div>
            </div>
            <div class="auth-msg" id="aMsg" style="margin-top:0"></div>
            <button class="btn btn-dark" type="button" id="aSubmit" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">ثبت مدیر کل و ورود</button>
            <button class="btn btn-soft" type="button" id="aBackEmail" style="height:40px;font-size:12.5px;font-weight:700;border-radius:13px">بازگشت به ورود عادی</button>
          </form>
        </div>
      `;
    } else if (isLogin) {
      bodyHtml = `
        <div class="auth-box">
          <div class="auth-email-chip">
            <span>${escapeHtml(formState.email)}</span>
            <button type="button" id="aChangeEmail">تغییر ایمیل</button>
          </div>
          ${(!formState.hasPassword && formState.hasGoogle) ? `
            <p class="muted" style="font-size:11.5px;margin:0;line-height:1.7">این ایمیل قبلاً با گوگل ثبت شده است؛ می‌توانی با گوگل وارد شوی یا از «فراموشی رمز عبور» برای تنظیم رمز استفاده کنی.</p>
          ` : ''}
          <form id="authForm" style="display:flex;flex-direction:column;gap:10px">
            <div class="field">
              <label for="aPass">رمز عبور</label>
              <div class="pw-wrap modern-input-wrap">
                <input id="aPass" type="password" autocomplete="current-password" placeholder="رمز عبور خود را وارد کن" value="${escapeHtml(formState.pass)}" required>
                <button type="button" class="pw-toggle" data-pw="aPass" aria-label="نمایش رمز">${eyeSvg}</button>
              </div>
              <div style="display:flex;justify-content:flex-start;margin-top:2px">
                <button type="button" class="link-btn" id="goForgot" style="font-size:11.5px;padding:2px 0;color:var(--primary);text-decoration:none;font-weight:700">فراموشی رمز عبور؟</button>
              </div>
            </div>
            <div class="auth-msg" id="aMsg" style="margin-top:0"></div>
            <button class="btn btn-dark" type="button" id="aSubmit" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">ورود به حساب</button>
          </form>
          ${(!formState.hasPassword && formState.hasGoogle) ? `
            <button type="button" class="btn btn-soft google-btn" id="googleBtn" style="height:44px;border-radius:13px;display:flex;align-items:center;justify-content:center;gap:10px;font-weight:700;width:100%">
              ${googleSvg}
              ادامه با گوگل
            </button>
          ` : ''}
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="auth-box">
          <div class="auth-email-chip">
            <span>${escapeHtml(formState.email)}</span>
            <button type="button" id="aChangeEmail">تغییر ایمیل</button>
          </div>
          <p class="muted" style="font-size:11.5px;margin:0;line-height:1.7">حسابی با این ایمیل ثبت نشده است؛ برای ثبت‌نام نام و رمز عبورت را وارد کن.</p>
          <form id="authForm" style="display:flex;flex-direction:column;gap:10px">
            <div class="field">
              <label for="aName">نام و نام خانوادگی</label>
              <div class="modern-input-wrap">
                <input id="aName" type="text" autocomplete="name" placeholder="مثلاً علیرضا" value="${escapeHtml(formState.name)}" maxlength="40" style="direction:rtl;text-align:right" required>
              </div>
            </div>
            <div class="field">
              <label for="aPass">رمز عبور</label>
              <div class="pw-wrap modern-input-wrap">
                <input id="aPass" type="password" autocomplete="new-password" placeholder="حداقل ۸ کاراکتر" value="${escapeHtml(formState.pass)}" required>
                <button type="button" class="pw-toggle" data-pw="aPass" aria-label="نمایش رمز">${eyeSvg}</button>
              </div>
            </div>
            ${formState.turnstileRequired ? `<div id="regTurnstileBox" style="display:flex;justify-content:center;min-height:65px"></div>` : ''}
            <div class="auth-msg" id="aMsg" style="margin-top:0"></div>
            <button class="btn btn-dark" type="button" id="aSubmit" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">ثبت‌نام و ادامه</button>
          </form>
        </div>
      `;
    }

    openModal(title, bodyHtml);
    if (!isEmailStep && !isLogin && !isClaimAdmin && formState.turnstileRequired) {
      const box = $('#regTurnstileBox');
      const siteKey = formState.turnstileSiteKey || (window.authConfig && window.authConfig.turnstileSiteKey) || '';
      if (box && siteKey) {
        ensureTurnstileScript().then((ts) => {
          if (!document.body.contains(box)) return;
          turnstileWidgetId = ts.render(box, {
            sitekey: siteKey,
            action: 'register',
            theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
            callback: (tok) => { formState.turnstileToken = tok || ''; },
            'expired-callback': () => { formState.turnstileToken = ''; },
            'error-callback': () => { formState.turnstileToken = ''; }
          });
        }).catch(() => {
          const msgEl = $('#aMsg');
          if (msgEl) authErr(msgEl, 'بارگذاری تأیید امنیتی ناموفق بود؛ لطفاً دوباره تلاش کنید.');
        });
      }
    }

    const saveInputs = () => {
      if ($('#aEmail')) formState.email = $('#aEmail').value;
      if ($('#aPass')) formState.pass = $('#aPass').value;
      if ($('#aName')) formState.name = $('#aName').value;
      if ($('#aSecret')) formState.secret = $('#aSecret').value;
    };

    if ($('#aChangeEmail')) {
      $('#aChangeEmail').onclick = () => {
        saveInputs();
        formState.pass = '';
        step = 'email';
        renderAuthModal();
      };
    }

    if ($('#aBackEmail')) {
      $('#aBackEmail').onclick = () => {
        saveInputs();
        formState.secret = '';
        step = 'email';
        renderAuthModal();
      };
    }

    if ($('#goClaimAdmin')) {
      $('#goClaimAdmin').onclick = () => {
        saveInputs();
        step = 'claim_admin';
        renderAuthModal();
      };
    }

    if ($('#googleBtn')) {
      $('#googleBtn').onclick = (e) => {
        e.preventDefault();
        saveInputs();
        handleGoogleSignIn(formState.email);
      };
    }

    if ($('#goForgot')) {
      $('#goForgot').onclick = () => {
        saveInputs();
        authForgot(formState.email);
      };
    }

    const submit = async () => {
      saveInputs();
      const m = $('#aMsg'), btn = $('#aSubmit');

      if (isEmailStep) {
        const email = faDigits(formState.email).trim().toLowerCase();
        if (!emailRe.test(email)) return authErr(m, 'ایمیل معتبر وارد کن.');
        formState.email = email;
        const j = await authCall('/api/auth/check-email', { email }, btn, m);
        if (!j) return;
        if (j.exists) {
          formState.hasPassword = j.hasPassword !== false;
          formState.hasGoogle = !!j.hasGoogle;
          formState.pass = '';
          step = 'login';
          renderAuthModal();
        } else {
          if (j.allowRegister === false) {
            return authErr(m, 'ثبت‌نام کاربران جدید موقتاً توسط مدیر غیرفعال شده است.');
          }
          formState.pass = '';
          step = 'register';
          renderAuthModal();
        }
        return;
      }

      if (isClaimAdmin) {
        const email = faDigits(formState.email).trim().toLowerCase();
        const name = formState.name.trim();
        const password = formState.pass;
        const secret = formState.secret.trim();
        if (!emailRe.test(email)) return authErr(m, 'ایمیل معتبر وارد کن.');
        if (name && name.length < 2) return authErr(m, 'نام باید حداقل ۲ حرف باشد.');
        if (password.length < 8) return authErr(m, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
        if (!secret) return authErr(m, 'سیکرت ادمین کل را وارد کن.');
        if (await authCall('/api/auth/claim-admin', { secret, email, password, name }, btn, m)) {
          if (window.authConfig) window.authConfig.canClaimPrimaryAdmin = false;
          authDone('مدیر کل سیستم با موفقیت فعال شد');
        }
        return;
      }

      const email = faDigits(formState.email).trim().toLowerCase();
      const password = formState.pass;
      if (!emailRe.test(email)) return authErr(m, 'ایمیل معتبر وارد کن.');
      if (password.length < 8) return authErr(m, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');

      if (isLogin) {
        if (await authCall('/api/auth/login', { email, password }, btn, m)) {
          authDone('با موفقیت وارد شدی');
        }
      } else {
        const name = formState.name.trim();
        if (name.length < 2) return authErr(m, 'نام و نام خانوادگی را وارد کن.');
        if (formState.turnstileRequired && !formState.turnstileToken) {
          return authErr(m, 'برای ادامه ثبت‌نام، لطفاً تأیید امنیتی را تکمیل کن.');
        }
        const payload = { name, email, password };
        if (formState.turnstileToken) payload.turnstileToken = formState.turnstileToken;
        const ok = await authCall('/api/auth/register/start', payload, btn, m, (err) => {
          const d = err && err.data;
          if (d && d.turnstileRequired) {
            formState.turnstileRequired = true;
            if (d.siteKey) formState.turnstileSiteKey = d.siteKey;
            formState.turnstileToken = '';
            if (window.turnstile && turnstileWidgetId !== null) {
              try { window.turnstile.reset(turnstileWidgetId); } catch {}
            } else {
              renderAuthModal();
            }
          } else if (window.turnstile && turnstileWidgetId !== null) {
            formState.turnstileToken = '';
            try { window.turnstile.reset(turnstileWidgetId); } catch {}
          }
        });
        if (ok) {
          formState.turnstileToken = '';
          authOtp('register', email, { name, email, password });
        }
      }
    };

    authWire(submit);
    $('#aSubmit').onclick = submit;
  };

  renderAuthModal();
}

function handleGoogleSignIn(prefillEmail = '') {
  if (window.authConfig && window.authConfig.google) {
    if (!(state.user && state.user.remote) && (hasMeaningfulData(state) || (Array.isArray(snapshots) && snapshots.length > 0))) {
      try {
        const guestSnapshot = JSON.stringify({ ...state, user: null, ownerEmail: null });
        localStorage.setItem('darayi-v5', guestSnapshot);
        localStorage.setItem(GUEST_STATE_KEY, guestSnapshot);
      } catch {}
      saveSnapshotsFor(null, snapshots);
    }
    location.href = '/api/auth/google/start';
    return;
  }
  openModal('ورود با حساب گوگل', `
    <div class="auth-box">
      <div style="text-align:center;margin-bottom:10px">
        <div style="display:grid;place-items:center;margin-bottom:8px">
          <svg width="34" height="34" viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>
        </div>
        <h3 style="margin:0 0 4px;font-size:15px;font-weight:900">ورود امن با رمز عبور</h3>
        <p class="muted" style="font-size:12px;margin:0;line-height:1.7">اتصال مستقیم OAuth گوگل روی این سرور تنظیم نشده است. برای حفظ امنیت حسابتان، لطفاً با ایمیل خود وارد شوید یا حساب جدید بسازید.</p>
      </div>
      <div class="form-actions" style="margin-top:8px">
        <button class="btn btn-dark" type="button" id="gBack" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">بازگشت به صفحه ورود</button>
      </div>
    </div>
  `);
  $('#gBack').onclick = () => authModal({ step: 'email', email: prefillEmail });
}

const authLogin = (prefill = '') => authModal({ step: prefill ? 'login' : 'email', email: prefill });
const authRegister = (v = {}) => authModal({ step: v.email ? 'register' : 'email', ...v });

function authForgot(email = '') {
  openModal('بازیابی رمز عبور', `
    <div class="auth-box">
      <div style="text-align:center;margin-bottom:8px">
        <div style="display:grid;place-items:center;margin-bottom:6px">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>
        </div>
        <p class="muted" style="font-size:12px;line-height:1.8;margin:0">ایمیل حسابت را وارد کن تا کد تأیید ۶ رقمی برایت ارسال شود.</p>
      </div>
      <div class="field">
        <label for="fEmail">ایمیل حساب</label>
        <div class="modern-input-wrap">
          <input id="fEmail" type="email" inputmode="email" autocomplete="email" placeholder="name@example.com" value="${escapeHtml(email)}">
        </div>
      </div>
      <div class="auth-msg" id="fMsg"></div>
      <div class="form-actions" style="margin-top:6px">
        <button class="btn btn-dark" type="button" id="fGo" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">ارسال کد تأیید</button>
      </div>
      <div style="text-align:center;margin-top:6px">
        <button type="button" class="link-btn" id="fBack" style="font-size:12px">بازگشت به صفحهٔ ورود</button>
      </div>
    </div>
  `);
  const go = async () => {
    const m = $('#fMsg'), e = faDigits($('#fEmail').value).trim().toLowerCase();
    if (!emailRe.test(e)) return authErr(m, 'ایمیل معتبر وارد کن.');
    const btn = $('#fGo');
    btn.disabled = true;
    m.className = 'auth-msg';
    m.textContent = 'در حال بررسی حساب…';
    try {
      const res = await api('/api/auth/reset/start', { method: 'POST', body: JSON.stringify({ email: e }) });
      if (res && res.ok) {
        authOtp('reset', e);
      }
    } catch (err) {
      authErr(m, err.message === 'no_api' ? 'سرور در دسترس نیست؛ ورود فقط در نسخهٔ منتشرشده کار می‌کند.' : (err.message || 'خطا در ارسال کد بازیابی'));
    } finally {
      btn.disabled = false;
    }
  };
  authWire(go);
  $('#fGo').onclick = go;
  $('#fBack').onclick = () => authModal({ step: email ? 'login' : 'email', email });
}

function authOtp(purpose, email, reg) {
  let tm = 0;
  openModal('تأیید حساب', `
    <div class="auth-box">
      <div style="text-align:center;margin-bottom:8px">
        <div style="display:grid;place-items:center;margin-bottom:6px">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>
        </div>
        <p class="muted" style="font-size:12px;line-height:1.8;margin:0">
          کد ۶ رقمی به آدرس <b style="direction:ltr;unicode-bidi:isolate;color:var(--ink)">${escapeHtml(email)}</b> ارسال شد.<br>کد تا ۱۰ دقیقه معتبر است.
        </p>
      </div>
      <div class="field" style="text-align:center">
        <label for="oCode" style="text-align:center">کد ۶ رقمی را وارد کن</label>
        <input id="oCode" class="code-input" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="······" style="letter-spacing:8px;font-size:22px;text-align:center;height:48px;border-radius:14px">
      </div>
      <div class="auth-msg" id="oMsg"></div>
      <div class="form-actions" style="margin-top:6px">
        <button class="btn btn-dark" type="button" id="oGo" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">تأیید و ادامه</button>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:6px">
        <button type="button" class="link-btn" id="oResend" style="font-size:11.5px">ارسال مجدد کد</button>
        <button type="button" class="link-btn" id="oBack" style="font-size:11.5px">بازگشت</button>
      </div>
    </div>
  `, () => { clearTimeout(tm); });
  const m = $('#oMsg'), rs = $('#oResend');
  let left = 45;
  const tick = () => {
    rs.disabled = left > 0;
    rs.textContent = left > 0 ? `ارسال مجدد (${left} ثانیه)` : 'ارسال مجدد کد';
    if (left-- > 0) tm = setTimeout(tick, 1000);
  };
  tick();

  const go = async () => {
    const code = faDigits($('#oCode').value).replace(/\D/g, '');
    if (code.length !== 6) return authErr(m, 'کد ۶ رقمی را کامل وارد کن.');
    if (purpose === 'register') {
      if (await authCall('/api/auth/register/verify', { email, code }, $('#oGo'), m)) {
        clearTimeout(tm);
        authDone('ثبت‌نام با موفقیت انجام شد');
      }
    } else {
      const j = await authCall('/api/auth/reset/verify', { email, code }, $('#oGo'), m);
      if (j) {
        clearTimeout(tm);
        authNewPass(email, j.resetToken);
      }
    }
  };
  authWire(go);
  $('#oGo').onclick = go;
  rs.onclick = async () => {
    clearTimeout(tm);
    left = 45;
    tick();
    const ok = await authCall(purpose === 'register' ? '/api/auth/register/start' : '/api/auth/reset/start', purpose === 'register' ? reg : { email }, rs, m);
    if (ok) {
      m.className = 'auth-msg';
      m.textContent = 'کد جدید ارسال شد.';
    }
  };
  $('#oBack').onclick = () => {
    clearTimeout(tm);
    purpose === 'register' ? authModal({ step: 'register', ...reg }) : authForgot(email);
  };
}

function authNewPass(email, resetToken) {
  openModal('تعیین رمز عبور جدید', `
    <div class="auth-box">
      <div style="text-align:center;margin-bottom:8px">
        <div style="display:grid;place-items:center;margin-bottom:6px">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </div>
        <p class="muted" style="font-size:12px;margin:0">کد تأیید شد. اکنون رمز عبور جدیدت را وارد کن.</p>
      </div>
      <div class="field">
        <label for="nPass">رمز عبور جدید</label>
        <div class="pw-wrap modern-input-wrap">
          <input id="nPass" type="password" autocomplete="new-password" placeholder="حداقل ۸ کاراکتر">
          <button type="button" class="pw-toggle" data-pw="nPass" aria-label="نمایش رمز">${eyeSvg}</button>
        </div>
      </div>
      <div class="field">
        <label for="nPass2">تکرار رمز عبور جدید</label>
        <div class="pw-wrap modern-input-wrap">
          <input id="nPass2" type="password" autocomplete="new-password" placeholder="تکرار رمز عبور جدید">
          <button type="button" class="pw-toggle" data-pw="nPass2" aria-label="نمایش رمز">${eyeSvg}</button>
        </div>
      </div>
      <div class="auth-msg" id="nMsg"></div>
      <div class="form-actions" style="margin-top:6px">
        <button class="btn btn-dark" type="button" id="nGo" style="height:44px;font-size:13.5px;font-weight:800;border-radius:13px">ثبت رمز جدید</button>
      </div>
    </div>
  `);
  const go = async () => {
    const m = $('#nMsg'), password = $('#nPass').value;
    if (password.length < 8) return authErr(m, 'رمز عبور باید حداقل ۸ کاراکتر باشد.');
    if (password !== $('#nPass2').value) return authErr(m, 'رمز عبور و تکرار آن یکسان نیست.');
    if (await authCall('/api/auth/reset/finish', { email, resetToken, password }, $('#nGo'), m)) {
      authDone('رمز عبور تغییر کرد؛ با موفقیت وارد شدی');
    }
  };
  authWire(go);
  $('#nGo').onclick = go;
}

function loginForm() {
  const u = state.user;
  if (!(u && u.remote)) return authModal('login');

  const initial = (u.name || u.email || 'U')[0].toUpperCase();
  const isAdmin = !!(u.isAdmin || u.role === 'admin');

  openModal('پروفایل کاربری', `
    <div class="auth-box">
      <div class="auth-profile-card" style="display:flex;align-items:center;gap:14px;padding:16px;border-radius:18px;background:var(--paper);border:1px solid var(--line)">
        <div class="auth-avatar" style="width:50px;height:50px;border-radius:16px;background:#0f2744!important;color:#ffffff!important;font-size:21px;font-weight:900;display:grid;place-items:center;flex:none;box-shadow:0 4px 14px rgba(15,39,68,0.25)!important">${escapeHtml(initial)}</div>
        <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;text-align:right">
          <div style="display:flex;align-items:center;gap:8px">
            <strong style="font-size:15px;font-weight:900;color:var(--ink)">${escapeHtml(u.name)}</strong>
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#0f2744;flex:none" title="همگام‌سازی ابری فعال"></span>
          </div>
          <div style="font-size:12px;color:var(--muted);direction:ltr;text-align:right;overflow:hidden;text-overflow:ellipsis">
            ${escapeHtml(u.email)}
          </div>
        </div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:2px">
        <div style="padding:12px;border-radius:14px;background:var(--paper);border:1px solid var(--line);text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px">
          <small class="muted" style="font-size:10.5px;display:block">معاملات ثبت‌شده</small>
          <strong style="font-size:16px;font-weight:900;color:var(--ink);display:block">${fmt.format(state.holdings.length)}</strong>
        </div>
        <div style="padding:12px;border-radius:14px;background:var(--paper);border:1px solid var(--line);text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px">
          <small class="muted" style="font-size:10.5px;display:block">هشدارهای فعال</small>
          <strong style="font-size:16px;font-weight:900;color:var(--ink);display:block">${fmt.format(state.alerts.length)}</strong>
        </div>
      </div>

      <div style="padding:12px 14px;border-radius:14px;background:rgba(15,39,68,0.05);border:1px solid rgba(15,39,68,0.18);display:flex;align-items:center;gap:10px">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0f2744" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:none"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        <div style="font-size:11.5px;color:var(--ink);line-height:1.6;flex:1;text-align:right">
          همگام‌سازی ابری فعال است. اطلاعات به‌صورت رمزنگاری‌شده حفظ می‌شوند.
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px">
        ${isAdmin ? `
          <button class="btn" type="button" id="goToAdminFromProfile" style="width:100%;height:44px;border-radius:13px;font-size:13px;font-weight:800;display:flex;align-items:center;justify-content:center;gap:8px;background:#0f2744!important;color:#ffffff!important;border:none!important;box-shadow:0 4px 14px rgba(15,39,68,0.25)!important">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>
            <span>ورود به پنل مدیریت سامانه</span>
          </button>
        ` : ''}
        <button class="btn btn-soft" type="button" id="logoutBtn" style="width:100%;height:42px;border-radius:12px;font-size:12.5px;font-weight:800">خروج از حساب</button>
      </div>
    </div>
  `);

  if ($('#goToAdminFromProfile')) {
    $('#goToAdminFromProfile').onclick = () => {
      closeModal();
      goto('admin');
    };
  }

  $('#logoutBtn').onclick = async () => {
    const prevEmail = state.ownerEmail || state.user?.email || null;
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    setStoredAuthToken('');
    applying = true;
    state.user = null;
    state.ownerEmail = null;
    state.holdings = [];
    state.watch = [];
    state.alerts = [];
    state.featured = DEFAULT_FEATURED.slice();
    state.featuredCustomized = false;
    state.homeView = 'grid';
    state.remoteRevision = 0;
    state.dirty = false;
    state.pendingGuestCleanup = false;
    state.syncedSig = '';
    snapshots = [];
    clearTimeout(syncTimer);
    clearTimeout(afterLoginTimer);
    clearAccountPollTimer();
    syncDirty = false;
    syncBlocked = false;
    syncConflict = false;
    try {
      localStorage.removeItem('darayi-v5');
      localStorage.removeItem('darayi-valuations-v1');
      if (prevEmail) {
        localStorage.removeItem(acctStateKey(prevEmail));
        localStorage.removeItem(acctSnapKey(prevEmail));
      }
    } catch {}
    saveLocalOnly();
    applying = false;
    renderAll();
    closeModal();
    toast('از حساب خارج شدی');
  };
}
