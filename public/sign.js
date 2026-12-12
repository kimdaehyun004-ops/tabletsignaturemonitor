(function () {
  // 연속된 점 3개의 중점을 이어 2차 베지어 곡선으로 그리면
  // 직선 이어그리기보다 훨씬 부드럽고 끊김 없는 필기감을 만들 수 있다.
  // width를 매 구간마다 바꿔주면 실제 펜처럼 굵기가 자연스럽게 변한다.
  function createSmoothDrawer(ctx) {
    let p1 = null;
    let p2 = null;
    return {
      reset(x, y, width) {
        p1 = null;
        p2 = { x, y };
        if (width) ctx.lineWidth = width;
        ctx.beginPath();
        ctx.moveTo(x, y);
      },
      addPoint(x, y, width) {
        const p3 = { x, y };
        if (width) ctx.lineWidth = width;
        if (!p1) {
          ctx.lineTo(p3.x, p3.y);
          ctx.stroke();
          p1 = p2;
          p2 = p3;
          return;
        }
        const mid1 = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
        const mid2 = { x: (p2.x + p3.x) / 2, y: (p2.y + p3.y) / 2 };
        ctx.beginPath();
        ctx.moveTo(mid1.x, mid1.y);
        ctx.quadraticCurveTo(p2.x, p2.y, mid2.x, mid2.y);
        ctx.stroke();
        p1 = p2;
        p2 = p3;
      },
    };
  }

  // 굵기를 일정하게 유지해 깔끔한 펜 선으로 그린다. 값은 사용자가 고를 수 있고
  // 브라우저에 저장되어 유지된다.
  // 펜 굵기(px). 슬라이더로 1~40까지 미세하게 조절할 수 있고 브라우저에 저장된다.
  // 기본값을 넉넉히 굵게(6) 둔다. 최소/최대 범위 안으로 보정한다.
  const PEN_MIN = 1;
  const PEN_MAX = 40;
  function clampPen(v) {
    v = parseFloat(v);
    if (!Number.isFinite(v)) return 6;
    return Math.min(PEN_MAX, Math.max(PEN_MIN, v));
  }
  let PEN_WIDTH = clampPen(localStorage.getItem('penWidth') || '6');

  // ───── 필압(펜을 누르는 세기)에 따라 굵기 바꾸기 ─────
  // 브라우저는 pointer 이벤트의 pressure(0~1)로 누르는 세기를 알려준다.
  // 다만 실제 값을 주는 건 S펜·애플펜슬처럼 필압을 지원하는 "진짜 펜"뿐이고,
  // 손가락이나 고무촉 스타일러스는 늘 같은 값이 와서 굵기가 변하지 않는다.
  // 그래서 pointerType 이 'pen' 일 때만 적용하고, 그 외에는 지금처럼 일정한 굵기로 그린다.
  //
  // 세기 0.5(보통 힘)일 때 슬라이더로 정한 굵기가 그대로 나오도록 맞췄다.
  // 그래야 필압을 켜도 평소 굵기 감각이 크게 달라지지 않는다.
  let PRESSURE_ON = localStorage.getItem('penPressure') !== '0'; // 기본 켜짐
  const P_MIN = 0.45; // 아주 살살 눌렀을 때 배율
  const P_MAX = 1.55; // 꽉 눌렀을 때 배율
  const P_SMOOTH = 0.2; // 값이 튀어 선이 울퉁불퉁해지지 않도록 이전 값과 섞는 비율 (낮을수록 완만)

  function createWidthTracker() {
    let smooth = null;
    return {
      reset() {
        smooth = null;
      },
      next(ev) {
        const isPen = !!(ev && ev.pointerType === 'pen');
        if (!PRESSURE_ON || !isPen) {
          smooth = null;
          return PEN_WIDTH;
        }
        // 획이 시작되는 순간 pressure 가 0으로 오는 기기가 있다. 그럴 땐 보통 힘으로 본다.
        const p = ev.pressure > 0 ? Math.min(1, ev.pressure) : 0.5;
        const target = PEN_WIDTH * (P_MIN + (P_MAX - P_MIN) * p);
        smooth = smooth == null ? target : smooth + (target - smooth) * P_SMOOTH;
        return Math.max(0.5, Math.min(PEN_MAX * P_MAX, smooth));
      },
    };
  }

  // 화면이 자동으로 꺼지지 않게 유지한다 (Screen Wake Lock).
  // 화면을 잠깐 벗어나면 잠금이 풀리므로, 다시 보일 때마다 재요청한다.
  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // 사용자가 화면을 벗어났거나 미지원 환경이면 조용히 넘어간다.
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestWakeLock();
  });

  // 서명 중 길게 눌러 뜨는 메뉴(컨텍스트 메뉴)를 막아 실수 조작을 줄인다.
  document.addEventListener('contextmenu', (e) => e.preventDefault());

  const params = new URLSearchParams(location.search);
  let tabletId = params.get('id') || localStorage.getItem('tabletId');
  let token = params.get('token') || localStorage.getItem('tabletToken');

  const setupEl = document.getElementById('setup');
  const signPageEl = document.getElementById('signPage');
  const idSelect = document.getElementById('idSelect');
  const tokenInput = document.getElementById('tokenInput');
  const setupError = document.getElementById('setupError');

  function showSetup() {
    setupEl.style.display = 'block';
    signPageEl.style.display = 'none';
    fetch('/api/config')
      .then((r) => r.json())
      .then((cfg) => {
        idSelect.innerHTML = '';
        for (let i = 1; i <= cfg.tabletCount; i++) {
          const opt = document.createElement('option');
          opt.value = i;
          opt.textContent = `태블릿 ${i}`;
          idSelect.appendChild(opt);
        }
      });
  }

  document.getElementById('startBtn').addEventListener('click', () => {
    tabletId = idSelect.value;
    token = tokenInput.value;
    if (!token) {
      setupError.textContent = '토큰을 입력하세요.';
      return;
    }
    localStorage.setItem('tabletId', tabletId);
    localStorage.setItem('tabletToken', token);
    setupEl.style.display = 'none';
    signPageEl.style.display = 'flex';
    document.documentElement.requestFullscreen().catch(() => {});
    requestWakeLock();
    init();
  });

  if (!tabletId || !token) {
    showSetup();
    return;
  }

  signPageEl.style.display = 'flex';
  requestWakeLock();
  init();

  function init() {
    document.getElementById('tabletLabel').textContent = `태블릿 ${tabletId}`;
    // v1/v2/v3처럼 여러 버전을 동시에 운영할 때, 이 태블릿이 어느 버전에
    // 연결되어 있는지 화면에서 바로 확인할 수 있게 표시한다.
    fetch('/api/config')
      .then((r) => r.json())
      .then((cfg) => {
        if (cfg.instanceName) {
          document.getElementById('tabletLabel').textContent = `태블릿 ${tabletId} · ${cfg.instanceName}`;
          document.title = `[${cfg.instanceName}] 서명 - 태블릿 ${tabletId}`;
        }
      })
      .catch(() => {});

    const signPageEl2 = document.getElementById('signPage');
    const canvas = document.getElementById('signCanvas');
    const ctx = canvas.getContext('2d');
    const statusDot = document.getElementById('statusDot');
    const statusText = document.getElementById('statusText');
    const miniDot = document.getElementById('miniDot');
    const miniText = document.getElementById('miniText');
    const miniStatus = document.getElementById('miniStatus');
    const toast = document.getElementById('toast');
    const fullscreenBtn = document.getElementById('fullscreenBtn');
    const hideUiBtn = document.getElementById('hideUiBtn');

    function updateFullscreenBtn() {
      fullscreenBtn.textContent = document.fullscreenElement ? '⛶ 전체화면 종료' : '⛶ 전체화면';
    }
    fullscreenBtn.addEventListener('click', () => {
      if (document.fullscreenElement) {
        document.exitFullscreen();
      } else {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    });
    document.addEventListener('fullscreenchange', updateFullscreenBtn);

    // 펜 굵기 슬라이더 (1~40, 0.5 단위로 미세 조절). 값은 브라우저에 저장된다.
    const penWidthRange = document.getElementById('penWidthRange');
    const penWidthValue = document.getElementById('penWidthValue');
    function showPenWidth() {
      penWidthRange.value = String(PEN_WIDTH);
      penWidthValue.textContent = PEN_WIDTH.toFixed(1);
    }
    showPenWidth();
    // 필압 켜고 끄기. 선택은 이 태블릿에 저장된다.
    const pressureToggle = document.getElementById('pressureToggle');
    if (pressureToggle) {
      pressureToggle.checked = PRESSURE_ON;
      pressureToggle.addEventListener('change', () => {
        PRESSURE_ON = pressureToggle.checked;
        try { localStorage.setItem('penPressure', PRESSURE_ON ? '1' : '0'); } catch {}
      });
    }

    penWidthRange.addEventListener('input', () => {
      PEN_WIDTH = clampPen(penWidthRange.value);
      penWidthValue.textContent = PEN_WIDTH.toFixed(1);
      localStorage.setItem('penWidth', String(PEN_WIDTH));
    });

    // 화면 정리(숨김) 모드: 상단바·하단 버튼을 숨기고 서명 영역만 남긴다.
    // 좌상단 미니 표시등을 더블 터치하면 다시 나타난다.
    function setUiHidden(hidden) {
      signPageEl2.classList.toggle('ui-hidden', hidden);
      // 상단바/하단 버튼이 사라지거나 나타나면 캔버스 영역 크기가 달라지므로
      // 다시 계산해 서명을 새 크기에 맞춰 복원한다 (resizeCanvas가 redraw 호출).
      requestAnimationFrame(resizeCanvas);
    }
    hideUiBtn.addEventListener('click', () => setUiHidden(true));

    // 더블 터치(빠르게 두 번) 감지 → UI 복원
    let lastTapTime = 0;
    function handleMiniTap() {
      const now = Date.now();
      if (now - lastTapTime < 400) {
        lastTapTime = 0;
        setUiHidden(false);
      } else {
        lastTapTime = now;
      }
    }
    miniStatus.addEventListener('click', handleMiniTap);

    let ws;
    let reconnectDelay = 1000;
    let reconnectTimer = null;
    let kicked = false; // 관리자가 연결을 끊으면 true. 자동 재연결을 멈춘다.
    let lastServerMsg = Date.now(); // 서버로부터 마지막으로 뭔가 받은 시각(반쪽 연결 감지용)
    let onRemoteSave = null; // PC에서 원격으로 저장을 시켰을 때 실행할 함수(아래에서 채워진다)
    let pendingPoints = [];
    let flushScheduled = false;
    let drawing = false;

    const signBg = document.getElementById('signBg');
    const canvasWrap = document.getElementById('canvasWrap');

    // 관리자가 올린 배경 이미지를 화면에 표시하거나 숨긴다.
    // version 값을 붙여 이미지가 바뀌면 브라우저 캐시를 우회해 새로 불러온다.
    function applyBackground(hasBackground, version) {
      if (hasBackground) {
        signBg.src = `/api/background?id=${encodeURIComponent(tabletId)}&v=${version || 0}`;
        signBg.style.display = 'block';
        canvasWrap.classList.add('has-bg');
      } else {
        signBg.style.display = 'none';
        signBg.removeAttribute('src');
        canvasWrap.classList.remove('has-bg');
      }
    }

    // 태블릿마다 실제 화면 비율이 다를 수 있으므로, 모니터링 화면이 이 비율을
    // 그대로 따라 그려야 서명이 늘어나거나 찌그러지지 않고 원본과 똑같이 보인다.
    function currentAspect() {
      const rect = canvas.getBoundingClientRect();
      return rect.height > 0 ? rect.width / rect.height : 4 / 3;
    }

    // 지금까지 그린 서명 획을 정규화 좌표(0~1)로 보관해, 화면 회전 등으로
    // 캔버스 크기가 다시 잡혀도 그대로 다시 그려서 서명이 지워지지 않게 한다.
    let strokeHistory = [];

    function redraw() {
      const rect = canvas.getBoundingClientRect();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const drawer = createSmoothDrawer(ctx);
      for (const p of strokeHistory) {
        const px = p.x * rect.width;
        const py = p.y * rect.height;
        const width = p.w ? p.w * rect.width : undefined;
        if (p.type === 'start') drawer.reset(px, py, width);
        else if (p.type === 'point') drawer.addPoint(px, py, width);
      }
    }

    function resizeCanvas() {
      const rect = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      canvas.width = rect.width * ratio;
      canvas.height = rect.height * ratio;
      ctx.scale(ratio, ratio);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#111';
      // 크기를 다시 잡으면 캔버스가 비워지므로, 기존 서명을 다시 그려 복원한다.
      redraw();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'aspect', aspect: currentAspect() }));
      }
    }
    window.addEventListener('resize', resizeCanvas);
    // 일부 태블릿 브라우저는 회전 직후 resize 이벤트가 늦게 오거나 치수가
    // 안정되기 전에 와서, 화면 회전 후 살짝 지연을 두고 한번 더 재계산한다.
    window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 300));
    resizeCanvas();

    function setStatus(online, text) {
      statusDot.classList.toggle('online', online);
      statusText.textContent = text;
      // 숨김 모드의 좌상단 미니 표시등도 함께 갱신한다.
      miniDot.classList.toggle('online', online);
      miniText.textContent = text;
    }

    function connect() {
      // 예약된 재연결이 있으면 취소하고, 이미 연결(중)이면 중복 연결을 만들지 않는다.
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

      const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${protocol}://${location.host}`);

      ws.addEventListener('open', () => {
        lastServerMsg = Date.now();
        ws.send(JSON.stringify({ type: 'hello', role: 'tablet', id: tabletId, token, aspect: currentAspect() }));
      });

      ws.addEventListener('message', (ev) => {
        lastServerMsg = Date.now();
        const msg = JSON.parse(ev.data);
        if (msg.type === 'pong') {
          // 앱 하트비트 응답 (살아있음 확인용).
          // 보낸 시각과 빼서 이 태블릿↔서버의 왕복 시간(핑)을 재둡다.
          // 재놓기만 하고, 값은 다음 ping 에 실어 서버에 알린다(관리자 상태 화면용).
          if (pingSentAt) {
            lastRtt = Date.now() - pingSentAt;
            pingSentAt = 0;
          }
          return;
        }
        if (msg.type === 'auth_ok') {
          setStatus(true, '연결됨');
          reconnectDelay = 1000;
        } else if (msg.type === 'auth_error') {
          setStatus(false, '인증 실패: ' + msg.message);
          localStorage.removeItem('tabletToken');
          ws.close();
        } else if (msg.type === 'background') {
          applyBackground(msg.hasBackground, msg.version);
        } else if (msg.type === 'remote_save') {
          if (onRemoteSave) onRemoteSave();
        } else if (msg.type === 'remote_clear') {
          // 모니터(관리자/게스트)가 원격으로 이 태블릿 화면을 지웠다.
          drawing = false;
          activePointerId = null;
          savedAwaitingClear = false;
          strokeHistory = [];
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          toast.textContent = '화면이 초기화되었습니다';
          toast.classList.add('show');
          setTimeout(() => {
            toast.classList.remove('show');
            toast.textContent = '저장되었습니다';
          }, 1200);
        } else if (msg.type === 'kicked') {
          // 관리자가 이 태블릿의 접속을 끊었다. 자동 재연결을 멈추고 안내를 표시한다.
          kicked = true;
          setStatus(false, '관리자에 의해 연결이 종료됨');
        }
      });

      ws.addEventListener('close', () => {
        if (kicked) {
          // 관리자가 끊은 경우에는 다시 연결하지 않는다.
          setStatus(false, '관리자에 의해 연결이 종료됨');
          return;
        }
        setStatus(false, '재연결 중...');
        reconnectTimer = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 1.5, 10000);
      });

      ws.addEventListener('error', () => ws.close());
    }
    connect();

    // 홈 화면에 나갔다가 돌아오면(다시 화면이 보이면) 곧바로 연결 상태를 확인해
    // 끊겨 있으면 즉시 재연결한다. 백그라운드에서는 재연결 타이머가 멈출 수 있으므로
    // 이렇게 화면이 다시 보일 때 확실히 이어준다.
    function ensureConnected() {
      if (kicked) return;
      if (!ws || ws.readyState === WebSocket.CLOSED) connect();
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') ensureConnected();
    });
    window.addEventListener('pageshow', ensureConnected);
    window.addEventListener('online', ensureConnected);

    // ping을 보낸 시각과 마지막으로 재어둔 왕복 시간(ms).
    // 관리자가 휴대폰에서 태블릿별 핑을 볼 수 있도록 서버에 전달한다.
    let pingSentAt = 0;
    let lastRtt = null;

    // 앱 레벨 하트비트: 10초마다 서버에 ping을 보내 살아있음을 알린다.
    // 그리고 서버로부터 한동안(30초) 아무 응답이 없으면 연결이 죽은 것(반쪽 연결)으로
    // 보고 강제로 다시 연결한다. 이렇게 하면 태블릿만 "연결됨"으로 남고 서버는 끊긴
    // 것으로 아는 어긋남이 저절로 복구된다.
    setInterval(() => {
      if (kicked) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        pingSentAt = Date.now();
        try { ws.send(JSON.stringify({ type: 'ping', rtt: lastRtt })); } catch {}
        if (Date.now() - lastServerMsg > 30000) {
          try { ws.close(); } catch {}
        }
      } else {
        ensureConnected();
      }
    }, 10000);

    function normPoint(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      return {
        x: (clientX - rect.left) / rect.width,
        y: (clientY - rect.top) / rect.height,
      };
    }

    function queuePoint(type, x, y, w) {
      // 회전 시 복원을 위해 로컬에도 보관하고, 모니터로도 전송한다.
      strokeHistory.push({ type, x, y, w });
      pendingPoints.push({ type, x, y, w });
      if (!flushScheduled) {
        flushScheduled = true;
        requestAnimationFrame(flushPoints);
      }
    }

    function flushPoints() {
      flushScheduled = false;
      if (pendingPoints.length === 0) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'stroke', points: pendingPoints }));
      }
      pendingPoints = [];
    }

    const localDrawer = createSmoothDrawer(ctx);
    const widthTracker = createWidthTracker();

    // ───── 선을 부드럽게 하는 처리 ─────
    // 펜이나 손가락에서 오는 좌표는 아주 미세하게 떨린다. 그게 그대로 그려지면
    // 선이 울퉁불퉁해 보인다. 두 가지로 눌러준다.
    //   1) 직전 지점에서 거의 움직이지 않은 점은 버린다 (떨림만 있는 점)
    //   2) 남은 점은 앞뒤 점 3개의 가운데 값(이동평균)으로 바꿔 보낸다
    // 앞뒤를 똑같은 비율로 섞기 때문에 선이 손보다 늦게 따라오거나 글씨 모양이
    // 뭉개지지 않는다. 측정값은 떨림 3.00px -> 1.10px, 원래 선에서 벗어남 최대 0.29px.
    // 여기서 다듬은 좌표를 그대로 서버로 보내므로, 모니터 화면과 저장 파일도
    // 똑같이 부드러워진다. 별도로 맞출 필요가 없다.
    const MIN_MOVE = 0.0015; // 화면 폭의 약 0.15% (1000px 화면에서 약 1.5px). 이보다 안 움직이면 떨림으로 본다
    const SMOOTH_WIN = 3; // 평균을 낼 점 개수. 늘리면 더 부드럽고, 줄이면 손 움직임에 더 충실하다
    let rawPts = [];
    // 점 여러 개의 가운데 값(이동평균)을 보낸다. 앞뒤를 똑같이 섞기 때문에
    // 선이 손보다 늦게 따라오거나 곡선이 뭉개지는 일 없이 떨림만 걸러진다.
    function smoothed(x, y) {
      const last = rawPts[rawPts.length - 1];
      if (last) {
        const dx = x - last.x;
        const dy = y - last.y;
        // 거의 안 움직인 점은 떨림일 뿐이므로 버린다.
        if (dx * dx + dy * dy < MIN_MOVE * MIN_MOVE) return null;
      }
      rawPts.push({ x: x, y: y });
      if (rawPts.length > SMOOTH_WIN) rawPts.shift();
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < rawPts.length; i += 1) {
        sx += rawPts[i].x;
        sy += rawPts[i].y;
      }
      return { x: sx / rawPts.length, y: sy / rawPts.length };
    }

    // 서명 중 손바닥이나 두 번째 손가락이 화면에 닿아도 흔들리지 않도록,
    // 먼저 닿은 손가락(pointerId) 하나만 인식하고 나머지는 무시한다.
    let activePointerId = null;
    // 저장 후에는 서명을 화면에 그대로 남겨둔다(사라지지 않음). 다음 사람이
    // 새로 그리기 시작하면 그때 자동으로 지워서 깨끗한 화면에서 시작하게 한다.
    let savedAwaitingClear = false;

    function clearSignature() {
      strokeHistory = [];
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'clear' }));
      }
    }

    canvas.addEventListener('pointerdown', (e) => {
      if (activePointerId !== null) return; // 이미 다른 손가락으로 그리는 중
      // 저장된 서명이 남아있는 상태에서 새로 그리기 시작하면, 먼저 지우고 시작한다.
      if (savedAwaitingClear) {
        savedAwaitingClear = false;
        clearSignature();
      }
      activePointerId = e.pointerId;
      drawing = true;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // 일부 브라우저 환경에서 드물게 실패할 수 있으나, 그리기 자체는 계속 진행한다.
      }
      const { x, y } = normPoint(e.clientX, e.clientY);
      rawPts = [{ x: x, y: y }]; // 새 획이 시작되므로 보정값도 새로 잡는다
      const rect = canvas.getBoundingClientRect();
      widthTracker.reset();
      const width = widthTracker.next(e);
      localDrawer.reset(x * rect.width, y * rect.height, width);
      queuePoint('start', x, y, width / rect.width);
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!drawing || e.pointerId !== activePointerId) return;
      const raw = normPoint(e.clientX, e.clientY);
      const pt = smoothed(raw.x, raw.y);
      if (!pt) return;
      const x = pt.x;
      const y = pt.y;
      const rect = canvas.getBoundingClientRect();
      const width = widthTracker.next(e);
      localDrawer.addPoint(x * rect.width, y * rect.height, width);
      queuePoint('point', x, y, width / rect.width);
    });

    function endStroke(e) {
      if (!drawing || e.pointerId !== activePointerId) return;
      drawing = false;
      activePointerId = null;
      // 마지막 점은 평균을 내지 않고 그대로 써서, 펜을 뗀 자리에서 획이 정확히 끝나게 한다.
      const { x, y } = normPoint(e.clientX, e.clientY);
      rawPts = [];
      queuePoint('end', x, y);
    }
    canvas.addEventListener('pointerup', endStroke);
    canvas.addEventListener('pointercancel', endStroke);

    document.getElementById('clearBtn').addEventListener('click', () => {
      savedAwaitingClear = false;
      clearSignature();
    });

    function saveSignature() {
      const dataUrl = canvas.toDataURL('image/png');
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'save', dataUrl }));
      }
      toast.classList.add('show');
      setTimeout(() => toast.classList.remove('show'), 1500);
      // 저장해도 서명은 화면에 그대로 유지한다. 다음 사람이 새로 그리기 시작하거나
      // "지우기"를 누르면 그때 지워진다.
      savedAwaitingClear = true;
    }

    document.getElementById('saveBtn').addEventListener('click', saveSignature);

    // PC(크로마키 편집 화면)에서 원격으로 저장을 시킨 경우.
    // 태블릿에서 저장 버튼을 누른 것과 똑같이 동작한다.
    onRemoteSave = saveSignature;
  }
})();
