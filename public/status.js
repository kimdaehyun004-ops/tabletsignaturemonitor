(function () {
  const loginEl = document.getElementById('login');
  const pageEl = document.getElementById('statusPage');
  const passwordInput = document.getElementById('passwordInput');
  const loginError = document.getElementById('loginError');
  const grid = document.getElementById('grid');
  const logList = document.getElementById('logList');
  const errText = document.getElementById('errText');
  const whenText = document.getElementById('whenText');
  const measureBtn = document.getElementById('measureBtn');
  const autoChk = document.getElementById('autoChk');

  let pw = '';
  let timer = null;
  let busy = false;
  let selfPing = null; // 이 휴대폰 ↔ 서버 왕복 시간(ms)

  // QR로 들어올 때 ?pw=... 가 붙어 있으면 바로 들어간다.
  // 주소창과 방문 기록에 비밀번호가 남지 않도록, 읽은 뒤에는 주소에서 지운다.
  const qs = new URLSearchParams(location.search);
  const pwFromUrl = qs.get('pw');
  if (pwFromUrl) {
    try {
      history.replaceState(null, '', location.pathname);
    } catch {}
  }

  function fmtAgo(ms) {
    if (ms == null) return '';
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + '초';
    const m = Math.floor(s / 60);
    if (m < 60) return m + '분';
    const h = Math.floor(m / 60);
    return h + '시간 ' + (m % 60) + '분';
  }

  function fmtClock(d) {
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  // 핑 값에 따라 색을 고른다. 현장에서 숫자를 읽지 않고 색만 봐도 판단되게.
  function pingClass(ms) {
    if (ms == null) return 'none';
    if (ms < 80) return 'good';
    if (ms < 150) return 'ok';
    if (ms < 300) return 'slow';
    return 'bad';
  }

  // 마지막으로 받은 목록. "문제만" 스위치를 눌렀을 때 다시 그리기 위해 들고 있는다.
  let lastList = [];
  const BAD_MS = 300; // 이것보다 느리면 문제 있는 칸으로 본다

  function isBad(t) {
    return !t.online || (t.ping != null && t.ping >= BAD_MS);
  }

  function renderTablets(list) {
    lastList = list || [];
    const onlyBad = document.getElementById('onlyBad').checked;
    const shown = onlyBad ? lastList.filter(isBad) : lastList;
    document.getElementById('allGood').style.display = onlyBad && shown.length === 0 ? 'block' : 'none';
    grid.innerHTML = '';
    shown.forEach((t) => {
      const card = document.createElement('div');
      card.className = 'st-card ' + (t.online ? 'on' : 'off');

      const head = document.createElement('div');
      head.className = 'st-head';
      const dot = document.createElement('span');
      dot.className = 'st-dot';
      const no = document.createElement('span');
      no.className = 'st-no';
      no.textContent = t.id + '번';
      const state = document.createElement('span');
      state.className = 'st-state';
      state.textContent = t.online ? '연결됨' : '미접속';
      head.appendChild(dot);
      head.appendChild(no);
      head.appendChild(state);
      card.appendChild(head);

      const ping = document.createElement('div');
      ping.className = 'st-ping ' + (t.online ? pingClass(t.ping) : 'none');
      const b = document.createElement('b');
      const unit = document.createElement('span');
      if (!t.online) {
        b.textContent = '—';
        unit.textContent = '';
      } else if (t.ping == null) {
        b.textContent = '측정 중';
        unit.textContent = '';
      } else {
        b.textContent = String(t.ping);
        unit.textContent = 'ms';
      }
      ping.appendChild(b);
      ping.appendChild(unit);
      card.appendChild(ping);

      const meta = document.createElement('div');
      meta.className = 'st-meta';
      if (t.online) {
        const lines = [];
        lines.push('연결 ' + fmtAgo(t.upMs) + '째');
        if (t.lastSeenMs != null) lines.push('응답 ' + fmtAgo(t.lastSeenMs) + ' 전');
        meta.textContent = lines.join(' · ');
        if (t.pingSource) {
          meta.appendChild(document.createTextNode(' '));
          const src = document.createElement('span');
          src.className = 'st-src';
          src.textContent = t.pingSource === 'app' ? '앱' : '자동';
          meta.appendChild(src);
        }
      } else {
        meta.textContent = '화면이 꺼졌거나 와이파이가 끊겼습니다';
      }
      card.appendChild(meta);

      grid.appendChild(card);
    });
  }

  function renderSummary(data) {
    const inst = document.getElementById('instName');
    if (data.instanceName) {
      inst.textContent = data.instanceName;
      inst.style.display = 'inline-block';
      document.title = '[' + data.instanceName + '] 태블릿 연결 상태';
    }
    document.getElementById('sumOnline').textContent = data.online + ' / ' + data.tabletCount;
    document.getElementById('sumViewers').textContent = data.viewers == null ? '–' : String(data.viewers);
    const selfEl = document.getElementById('sumSelf');
    selfEl.textContent = selfPing == null ? '–' : selfPing + 'ms';
    selfEl.style.color =
      selfPing == null ? '' : { good: '#34d399', ok: '#a3e635', slow: '#fbbf24', bad: '#f87171' }[pingClass(selfPing)];
  }

  // 이 휴대폰에서 서버까지의 왕복 시간. 태블릿 핑과 견주면
  // "서버가 먼 것"인지 "그 태블릿만 문제"인지 가를 수 있다.
  function measureSelf() {
    const t0 = Date.now();
    return fetch('/api/ping', { cache: 'no-store' })
      .then(() => {
        selfPing = Date.now() - t0;
      })
      .catch(() => {
        selfPing = null;
      });
  }

  function refresh(measureNow) {
    // 자동 갱신은 앞 요청이 아직 안 끝났으면 건너뛰지만,
    // 사람이 누른 "지금 측정"은 절대 건너뛰지 않는다(눌렀는데 아무 일도 안 일어나면 안 된다).
    if (busy && !measureNow) return Promise.resolve();
    busy = true;
    const url = measureNow
      ? '/api/ping-now?pw=' + encodeURIComponent(pw)
      : '/api/status?pw=' + encodeURIComponent(pw);
    return fetch(url, { cache: 'no-store' })
      .then((r) => {
        if (r.status === 401) throw new Error('auth');
        if (!r.ok) throw new Error('http');
        return r.json();
      })
      .then((data) => {
        errText.textContent = '';
        renderTablets(data.tablets);
        renderSummary(data);
        whenText.textContent = fmtClock(new Date()) + ' 기준' + (measureNow ? ' (지금 측정함)' : '');
      })
      .catch((e) => {
        if (e && e.message === 'auth') {
          errText.textContent = '비밀번호가 바뀌었습니다. 다시 접속해 주세요.';
          stopAuto();
          sessionStorage.removeItem('adminPassword');
        } else {
          errText.textContent = '서버에 닿지 않습니다. 와이파이를 확인해 주세요.';
        }
      })
      .finally(() => {
        busy = false;
      });
  }

  function refreshLog() {
    fetch('/api/conn-log?pw=' + encodeURIComponent(pw) + '&limit=15', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data) return;
        logList.innerHTML = '';
        (data.log || []).forEach((row) => {
          const li = document.createElement('li');
          const t = document.createElement('span');
          t.className = 't';
          t.textContent = fmtClock(new Date(row.at));
          const who = document.createElement('span');
          who.textContent = row.label;
          const ev = document.createElement('span');
          const isIn = row.event === '접속';
          ev.className = 'e ' + (isIn ? 'in' : 'out');
          ev.textContent = row.event;
          li.appendChild(t);
          li.appendChild(who);
          li.appendChild(ev);
          logList.appendChild(li);
        });
        if (!logList.children.length) {
          const li = document.createElement('li');
          li.textContent = '기록이 없습니다.';
          logList.appendChild(li);
        }
      })
      .catch(() => {});
  }

  function tick() {
    measureSelf().then(() => refresh(false));
  }

  function startAuto() {
    stopAuto();
    // 3초마다 현황을 다시 읽는다. 핑 자체는 서버가 10초마다 재므로
    // 더 자주 읽어봐야 같은 값이 보인다.
    timer = setInterval(tick, 3000);
  }
  function stopAuto() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function enter() {
    measureSelf()
      .then(() => fetch('/api/status?pw=' + encodeURIComponent(pw), { cache: 'no-store' }))
      .then((r) => {
        if (r.status === 401) throw new Error('auth');
        if (!r.ok) throw new Error('http');
        return r.json();
      })
      .then((data) => {
        sessionStorage.setItem('adminPassword', pw);
        loginEl.style.display = 'none';
        pageEl.style.display = 'block';
        renderTablets(data.tablets);
        renderSummary(data);
        whenText.textContent = fmtClock(new Date()) + ' 기준';
        refreshLog();
        if (autoChk.checked) startAuto();
        // 접속 기록은 자주 바뀌지 않으니 느리게 갱신한다.
        setInterval(refreshLog, 15000);
      })
      .catch((e) => {
        loginError.textContent =
          e && e.message === 'auth' ? '비밀번호가 올바르지 않습니다.' : '서버에 닿지 않습니다.';
        sessionStorage.removeItem('adminPassword');
      });
  }

  document.getElementById('loginBtn').addEventListener('click', () => {
    pw = passwordInput.value;
    if (!pw) return;
    enter();
  });
  passwordInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('loginBtn').click();
  });

  measureBtn.addEventListener('click', () => {
    // 측정하는 동안에는 자동 갱신을 멈춰, 막 나온 값이 곧바로 덮여 쓰지지 않게 한다.
    stopAuto();
    measureBtn.disabled = true;
    measureBtn.textContent = '측정 중...';
    measureSelf()
      .then(() => refresh(true))
      .finally(() => {
        measureBtn.textContent = '지금 측정';
        measureBtn.disabled = false;
        if (autoChk.checked) startAuto();
      });
  });
  document.getElementById('onlyBad').addEventListener('change', () => renderTablets(lastList));
  autoChk.addEventListener('change', () => {
    if (autoChk.checked) startAuto();
    else stopAuto();
  });

  // 화면을 껐다 켜면 멈춰 있던 값이 보이지 않도록 바로 다시 읽는다.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pageEl.style.display !== 'none') {
      tick();
      if (autoChk.checked) startAuto();
    } else {
      stopAuto();
    }
  });

  const savedPw = pwFromUrl || sessionStorage.getItem('adminPassword');
  if (savedPw) {
    pw = savedPw;
    enter();
  }
})();
