(function () {
  // 모니터와 동일한 부드러운 곡선 드로잉(정규화 좌표로 저장해 크기가 바뀌면 다시 그린다).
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

  const loginEl = document.getElementById('login');
  const editorEl = document.getElementById('editorPage');
  const passwordInput = document.getElementById('passwordInput');
  const loginError = document.getElementById('loginError');
  const stage = document.getElementById('stage');
  const sourceListEl = document.getElementById('sourceList');
  const trayCountEl = document.getElementById('trayCount');

  let pw = '';
  let bgColor = '#00B140';
  let inkColor = '#111111';
  let autoAdd = true;
  let zTop = 1;
  let stageAspect = 0; // 0 = 자유(채우기), 그 외 = 가로/세로 비율
  let lastStageW = 0, lastStageH = 0; // 무대 크기 변화 추적(서명칸 비례 스케일용)

  const sources = new Map(); // key `${vi}:${id}` -> source
  const versionNames = []; // index -> 표시 이름
  const versionTabletCount = []; // index -> 그 버전의 태블릿 개수
  let conns = []; // per version { url, index, ws, timer, closedByUs }
  let selectedItem = null;

  document.title = 'V태블릿 편집 · 실시간 크로마키';

  function loadVersionUrls() {
    try {
      const arr = JSON.parse(localStorage.getItem('dashboardUrls') || 'null');
      if (Array.isArray(arr) && arr.length) return arr.map((u) => u.replace(/\/+$/, ''));
    } catch {}
    return [location.origin];
  }
  let versionUrls = loadVersionUrls();

  function applyBg() {
    if (bgColor === 'transparent') {
      stage.classList.add('transparent');
      stage.style.background = '';
    } else {
      stage.classList.remove('transparent');
      stage.style.background = bgColor;
    }
  }

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  // ---------- 배경 이미지 (디자인용: 이 위에 서명을 배치. 출력 모드에선 자동으로 숨겨져 그린스크린이 된다) ----------
  const stageBg = document.getElementById('stageBg');
  const bgImgToggle = document.getElementById('bgImgToggle');
  const bgImgOut = document.getElementById('bgImgOut');
  function showBgImage(on) {
    stageBg.style.display = on && stageBg.getAttribute('src') ? 'block' : 'none';
    if (bgImgOut) bgImgOut.classList.toggle('active', !!(on && stageBg.getAttribute('src')));
  }
  function setBgImageOn(on) {
    bgImgToggle.checked = on;
    showBgImage(on);
  }
  function readFileAsDataUrl(file) {
    return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
  }
  function setBgImage(dataUrl, setAspect) {
    stageBg.onload = () => {
      if (setAspect && stageBg.naturalWidth && stageBg.naturalHeight) {
        // 무대 화면비를 이미지 비율과 똑같이 맞춘다 → 배치한 그대로 그린스크린(출력)에서도 유지.
        stageAspect = stageBg.naturalWidth / stageBg.naturalHeight;
        resSelect.value = 'custom';
        resCustom.style.display = 'inline-block';
        if (resApply) resApply.style.display = 'inline-block';
        resCustom.value = stageBg.naturalWidth + 'x' + stageBg.naturalHeight;
        applyStageSize();
      }
    };
    stageBg.src = dataUrl;
    bgImgToggle.checked = true;
    showBgImage(true);
    try { localStorage.setItem('veditBgImage', dataUrl); } catch {}
  }
  document.getElementById('bgImgPick').addEventListener('click', () => document.getElementById('bgImgFile').click());
  document.getElementById('bgImgFile').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try { setBgImage(await readFileAsDataUrl(f), true); } catch {}
    e.target.value = '';
  });
  bgImgToggle.addEventListener('change', () => showBgImage(bgImgToggle.checked));
  if (bgImgOut) bgImgOut.addEventListener('click', () => setBgImageOn(!bgImgToggle.checked));
  document.getElementById('bgImgClear').addEventListener('click', () => {
    stageBg.removeAttribute('src');
    stageBg.style.display = 'none';
    bgImgToggle.checked = false;
    try { localStorage.removeItem('veditBgImage'); } catch {}
  });

  // 포토샵/PPT식 스마트 정렬: 드래그 중 다른 서명의 가장자리(좌/중앙/우, 상/중앙/하)와
  // 무대 중앙·가장자리에 가까우면 딱 붙이고(마그네틱), 맞춰진 기준선을 안내선으로 보여준다.
  const SNAP = 7;
  let guideV = null, guideH = null;
  function clearGuides() {
    if (guideV) { guideV.remove(); guideV = null; }
    if (guideH) { guideH.remove(); guideH = null; }
  }
  function showGuideV(x) {
    if (!guideV) { guideV = document.createElement('div'); guideV.className = 'snap-guide snap-guide-v'; stage.appendChild(guideV); }
    guideV.style.left = x + 'px';
  }
  function showGuideH(y) {
    if (!guideH) { guideH = document.createElement('div'); guideH.className = 'snap-guide snap-guide-h'; stage.appendChild(guideH); }
    guideH.style.top = y + 'px';
  }
  function snapItem(item) {
    // 후보 기준선(무대 + 다른 서명들의 좌/중앙/우, 상/중앙/하)
    const xs = [0, stage.clientWidth / 2, stage.clientWidth];
    const ys = [0, stage.clientHeight / 2, stage.clientHeight];
    sources.forEach((s) => s.items.forEach((it) => {
      if (it === item) return;
      xs.push(it.x, it.x + it.w / 2, it.x + it.w);
      ys.push(it.y, it.y + it.h / 2, it.y + it.h);
    }));
    // X: 내 좌/중앙/우를 후보에 맞춘다
    const myX = [item.x, item.x + item.w / 2, item.x + item.w];
    let bestX = null;
    myX.forEach((val) => xs.forEach((tx) => {
      const d = Math.abs(val - tx);
      if (d <= SNAP && (!bestX || d < bestX.d)) bestX = { d, delta: tx - val, line: tx };
    }));
    if (bestX) { item.x = Math.round(item.x + bestX.delta); showGuideV(Math.round(bestX.line)); } else if (guideV) { guideV.remove(); guideV = null; }
    // Y
    const myY = [item.y, item.y + item.h / 2, item.y + item.h];
    let bestY = null;
    myY.forEach((val) => ys.forEach((ty) => {
      const d = Math.abs(val - ty);
      if (d <= SNAP && (!bestY || d < bestY.d)) bestY = { d, delta: ty - val, line: ty };
    }));
    if (bestY) { item.y = Math.round(item.y + bestY.delta); showGuideH(Math.round(bestY.line)); } else if (guideH) { guideH.remove(); guideH = null; }
  }

  // 무대의 모든 서명을 한 줄로(가로) 반듯하게 배치한다. 각자의 현재 비율은 유지한다.
  function arrangeRow() {
    const items = [];
    sources.forEach((s) => s.items.forEach((it) => items.push(it)));
    if (!items.length) return;
    const pad = 16;
    const n = items.length;
    let H = stage.clientHeight * 0.6;
    const aspects = items.map((it) => (it.h > 0 ? it.w / it.h : 1.6));
    const widthsAt = (h) => aspects.map((a) => h * a);
    let widths = widthsAt(H);
    let total = widths.reduce((a, b) => a + b, 0) + pad * (n - 1);
    const maxW = stage.clientWidth - pad * 2;
    if (total > maxW) {
      const sumW = widths.reduce((a, b) => a + b, 0);
      H = H * ((maxW - pad * (n - 1)) / sumW);
      widths = widthsAt(H);
      total = widths.reduce((a, b) => a + b, 0) + pad * (n - 1);
    }
    let x = Math.round((stage.clientWidth - total) / 2);
    const y = Math.round((stage.clientHeight - H) / 2);
    items.forEach((it, i) => {
      it.w = Math.round(widths[i]);
      it.h = Math.round(H);
      it.x = x;
      it.y = y;
      it.el.style.left = it.x + 'px';
      it.el.style.top = it.y + 'px';
      it.el.style.width = it.w + 'px';
      it.el.style.height = it.h + 'px';
      fitCanvas(it);
      x += it.w + pad;
    });
  }

  // 무대를 선택한 화면비로 고정한다(방송 프레임). 0이면 영역을 꽉 채운다.
  function applyStageSize() {
    const wrap = document.querySelector('.editor-stagewrap');
    if (!wrap) return;
    if (!stageAspect) {
      wrap.classList.remove('fixed-res');
      stage.style.flex = '';
      stage.style.width = '';
      stage.style.height = '';
      stage.style.margin = '';
    } else {
      wrap.classList.add('fixed-res');
      stage.style.flex = 'none';
      stage.style.margin = 'auto';
      const outputMode = editorEl.classList.contains('output-mode');
      const hint = wrap.querySelector('.stage-hint');
      const hintH = outputMode || !hint ? 0 : hint.offsetHeight + 8;
      const pad = outputMode ? 0 : 24;
      const availW = wrap.clientWidth - pad;
      const availH = wrap.clientHeight - hintH - pad;
      let w = availW;
      let h = w / stageAspect;
      if (h > availH) {
        h = availH;
        w = h * stageAspect;
      }
      stage.style.width = Math.max(1, Math.floor(w)) + 'px';
      stage.style.height = Math.max(1, Math.floor(h)) + 'px';
    }
    // 무대 크기가 바뀌면(편집↔출력 모드 전환, 창 크기 변경 등) 서명칸도 같은 비율로
    // 함께 스케일해서 상대 배치를 그대로 유지한다 → 출력도 디자인과 똑같이 나온다.
    const cw = stage.clientWidth, ch = stage.clientHeight;
    if (cw > 0 && ch > 0) {
      if (lastStageW > 0 && lastStageH > 0 && (cw !== lastStageW || ch !== lastStageH)) {
        rescaleItems(cw / lastStageW, ch / lastStageH);
      }
      lastStageW = cw;
      lastStageH = ch;
    }
  }
  function rescaleItems(sx, sy) {
    sources.forEach((s) => s.items.forEach((it) => {
      it.x = Math.round(it.x * sx);
      it.y = Math.round(it.y * sy);
      it.w = Math.max(10, Math.round(it.w * sx));
      it.h = Math.max(10, Math.round(it.h * sy));
      it.el.style.left = it.x + 'px';
      it.el.style.top = it.y + 'px';
      it.el.style.width = it.w + 'px';
      it.el.style.height = it.h + 'px';
      fitCanvas(it);
    }));
  }
  window.addEventListener('resize', applyStageSize);

  // ---------- 소스(버전+태블릿). 한 소스를 무대에 여러 개(복제) 올릴 수 있다. ----------
  function keyOf(vi, id) {
    return vi + ':' + id;
  }
  function ensureSource(vi, id) {
    const key = keyOf(vi, id);
    let s = sources.get(key);
    if (!s) {
      s = { key, vi, id, label: `${versionNames[vi] || 'V' + (vi + 1)} · 태블릿 ${id}`, online: false, history: [], queue: [], items: [] };
      sources.set(key, s);
    }
    return s;
  }
  function isPlaced(s) {
    return s.items.length > 0;
  }
  function totalItems() {
    let n = 0;
    sources.forEach((s) => (n += s.items.length));
    return n;
  }

  function renderSourceList() {
    sourceListEl.innerHTML = '';
    const list = [...sources.values()].filter((s) => s.vi !== null && (s.online || isPlaced(s)));
    trayCountEl.textContent = `${list.filter((s) => s.online).length}대 접속`;
    list.sort((a, b) => (a.vi - b.vi) || (a.id - b.id));
    list.forEach((s) => {
      const placed = isPlaced(s);
      const row = document.createElement('button');
      row.className = 'source-row' + (placed ? ' placed' : '') + (s.online ? '' : ' off');
      row.innerHTML = `<span class="src-dot"></span><span class="src-name"></span><span class="src-state"></span>`;
      row.querySelector('.src-name').textContent = s.label;
      row.querySelector('.src-state').textContent = placed ? `무대 ${s.items.length}개` : s.online ? '접속' : '끊김';
      row.title = placed ? '누르면 같은 서명을 하나 더 추가합니다' : '누르면 무대에 올립니다';
      row.addEventListener('click', () => addToStage(s));
      sourceListEl.appendChild(row);
    });
  }

  // ---------- 무대 배치 ----------
  function addToStage(s, opts) {
    opts = opts || {};
    const aspect = s.aspect || 1.6;
    const w = opts.w || 300;
    const h = opts.h || Math.round(w / aspect);
    let x, y;
    if (opts.x != null) {
      x = clamp(opts.x, 0, Math.max(0, stage.clientWidth - 40));
      y = clamp(opts.y, 0, Math.max(0, stage.clientHeight - 40));
    } else {
      const n = totalItems();
      x = clamp(24 + n * 26, 0, Math.max(0, stage.clientWidth - w - 10));
      y = clamp(24 + n * 22, 0, Math.max(0, stage.clientHeight - h - 10));
    }

    const el = document.createElement('div');
    el.className = 'vitem';
    el.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;z-index:${++zTop};`;

    const canvas = document.createElement('canvas');
    el.appendChild(canvas);

    const dup = document.createElement('button');
    dup.className = 'item-dup';
    dup.textContent = '⧉';
    dup.title = '같은 서명 복제';
    el.appendChild(dup);

    const clearBtn = document.createElement('button');
    clearBtn.className = 'item-clear';
    clearBtn.textContent = '🧹';
    clearBtn.title = '이 태블릿의 서명 지우기';
    el.appendChild(clearBtn);

    const remove = document.createElement('button');
    remove.className = 'item-remove';
    remove.textContent = '×';
    remove.title = '무대에서 빼기';
    el.appendChild(remove);

    ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach((h2) => {
      const rh = document.createElement('div');
      rh.className = 'rh rh-' + h2;
      rh.dataset.h = h2;
      el.appendChild(rh);
    });

    const label = document.createElement('div');
    label.className = 'vitem-label';
    label.textContent = s.label;
    el.appendChild(label);

    // 이 자리에 표시할 태블릿을 고르는 드롭다운(교체용). 선택했을 때만 보인다.
    const srcSelect = document.createElement('select');
    srcSelect.className = 'vitem-src';
    srcSelect.title = '이 자리에 표시할 태블릿 선택(교체)';
    el.appendChild(srcSelect);
    srcSelect.addEventListener('pointerdown', (e) => e.stopPropagation());
    srcSelect.addEventListener('mousedown', () => buildSrcOptions(srcSelect, item));
    srcSelect.addEventListener('focus', () => buildSrcOptions(srcSelect, item));
    srcSelect.addEventListener('change', () => swapItemSource(item, srcSelect.value));

    stage.appendChild(el);
    const item = { source: s, el, canvas, ctx: canvas.getContext('2d'), drawer: null, x, y, w, h };
    s.items.push(item);
    buildSrcOptions(srcSelect, item);
    fitCanvas(item);
    selectItem(item);

    // 이동 (본체/캔버스 드래그)
    el.addEventListener('pointerdown', (e) => {
      if (e.target.classList.contains('rh') || e.target === remove || e.target === dup || e.target === clearBtn || e.target === srcSelect) return;
      selectItem(item);
      el.style.zIndex = String(++zTop);
      const sx = e.clientX, sy = e.clientY;
      const ox = item.x, oy = item.y;
      el.setPointerCapture(e.pointerId);
      const move = (ev) => {
        item.x = clamp(ox + (ev.clientX - sx), -item.w + 40, stage.clientWidth - 40);
        item.y = clamp(oy + (ev.clientY - sy), -item.h + 40, stage.clientHeight - 40);
        snapItem(item);
        el.style.left = item.x + 'px';
        el.style.top = item.y + 'px';
      };
      const up = () => { clearGuides(); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });

    // 자유 변형 (변/모서리 8방향, 비율 잠금 없음 → 찌그러뜨리기 가능)
    el.querySelectorAll('.rh').forEach((rh) => {
      rh.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        selectItem(item);
        const name = rh.dataset.h;
        const left = name.includes('w'), right = name.includes('e'), top = name.includes('n'), bottom = name.includes('s');
        const start = { x: item.x, y: item.y, w: item.w, h: item.h };
        const anchorRight = start.x + start.w, anchorBottom = start.y + start.h;
        const sx = e.clientX, sy = e.clientY;
        rh.setPointerCapture(e.pointerId);
        const move = (ev) => {
          const dx = ev.clientX - sx, dy = ev.clientY - sy;
          let { x, y, w: nw, h: nh } = start;
          if (right) nw = Math.max(30, start.w + dx);
          if (left) { nw = Math.max(30, start.w - dx); x = anchorRight - nw; }
          if (bottom) nh = Math.max(30, start.h + dy);
          if (top) { nh = Math.max(30, start.h - dy); y = anchorBottom - nh; }
          item.x = x; item.y = y; item.w = nw; item.h = nh;
          el.style.left = x + 'px'; el.style.top = y + 'px';
          el.style.width = nw + 'px'; el.style.height = nh + 'px';
          // 끄는 동안에는 캔버스를 다시 만들지 않는다.
          // fitCanvas()는 캔버스를 새로 할당하고 그동안의 획을 전부 다시 그리는데,
          // 전체화면 크기(1920x1080, 화면배율 2배)에서는 한 번에 20~45ms가 들어
          // 마우스를 움직이는 내내 프레임이 뚝뚝 끊긴다.
          // 끄는 동안에는 CSS로 늘였다 줄인 모습만 미리 보여주고,
          // 손을 떼는 순간 한 번만 선명하게 다시 그린다.
          item.canvas.style.width = nw + 'px';
          item.canvas.style.height = nh + 'px';
        };
        const up = () => {
          // 손을 뗄 때 한 번만 제 해상도로 다시 그린다.
          fitCanvas(item);
          rh.removeEventListener('pointermove', move);
          rh.removeEventListener('pointerup', up);
          rh.removeEventListener('pointercancel', up);
        };
        rh.addEventListener('pointermove', move);
        rh.addEventListener('pointerup', up);
        // 포인터가 취소되는 경우에도 흐릿하게 늘어난 상태로 남지 않도록 복구한다.
        rh.addEventListener('pointercancel', up);
      });
    });

    dup.addEventListener('click', (e) => {
      e.stopPropagation();
      // 같은 서명을 하나 더(같은 크기, 살짝 옆으로) 올린다.
      addToStage(s, { x: item.x + 30, y: item.y + 30, w: item.w, h: item.h });
    });
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // 이 태블릿의 실제 서명을 원격으로 지운다(태블릿 화면도 비워짐).
      sendRemoteClear(s);
    });
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      removeItem(item);
    });

    renderSourceList();
    return item;
  }

  // 무대의 한 자리(박스)는 그대로 두고, 표시할 태블릿(소스)만 바꾼다 → 빠른 교체.
  // 접속 전인 태블릿도 미리 지정할 수 있도록 모든 버전×태블릿을 목록에 넣는다.
  function buildSrcOptions(select, item) {
    select.innerHTML = '';
    versionUrls.forEach((url, vi) => {
      const count = versionTabletCount[vi] || 0;
      for (let id = 1; id <= count; id++) {
        const key = keyOf(vi, id);
        const s = sources.get(key);
        const online = s && s.online;
        const o = document.createElement('option');
        o.value = key;
        o.textContent = `${versionNames[vi] || 'V' + (vi + 1)} · 태블릿 ${id}${online ? '' : ' (대기)'}`;
        if (item.source && item.source.key === key) o.selected = true;
        select.appendChild(o);
      }
    });
    // 현재 소스가 목록에 없으면(태블릿 수를 모르는 경우 등) 맨 앞에 추가해 표시한다.
    if (item.source && !select.querySelector(`option[value="${item.source.key}"]`)) {
      const o = document.createElement('option');
      o.value = item.source.key;
      o.textContent = item.source.label;
      o.selected = true;
      select.insertBefore(o, select.firstChild);
    }
  }
  function swapItemSource(item, newKey) {
    const parts = String(newKey).split(':');
    const ns = ensureSource(parseInt(parts[0], 10), parseInt(parts[1], 10));
    if (!ns || ns === item.source) return;
    const old = item.source;
    const i = old.items.indexOf(item);
    if (i >= 0) old.items.splice(i, 1);
    item.source = ns;
    ns.items.push(item);
    const lbl = item.el.querySelector('.vitem-label');
    if (lbl) lbl.textContent = ns.label;
    replay(item); // 같은 박스에 새 태블릿의 현재 서명을 그린다(크기/위치 유지).
    renderSourceList();
  }

  function removeItem(item) {
    item.el.remove();
    const arr = item.source.items;
    const i = arr.indexOf(item);
    if (i >= 0) arr.splice(i, 1);
    if (selectedItem === item) selectedItem = null;
    renderSourceList();
  }

  // 해당 태블릿의 실제 서명을 원격으로 지운다(그 버전 서버로 remote_clear 전송).
  // 서버가 태블릿과 모든 모니터에 clear를 전파하므로, 태블릿 화면과 이 무대의 해당 서명이 함께 비워진다.
  function sendRemoteClear(s) {
    const c = conns[s.vi];
    if (c && c.ws && c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(JSON.stringify({ type: 'remote_clear', id: s.id }));
    }
  }
  // 무대 화면 전체를 한 장의 이미지로 합성한다.
  // 배경(단색 또는 배경 이미지) 위에 무대에 올라온 서명을 모두 겹쳐 그린다.
  // 선택 테두리·크기 조절 손잡이 같은 편집용 표시는 들어가지 않는다.
  function composeStageImage() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(stage.clientWidth));
    const h = Math.max(1, Math.round(stage.clientHeight));
    const out = document.createElement('canvas');
    out.width = Math.round(w * dpr);
    out.height = Math.round(h * dpr);
    const g = out.getContext('2d');
    g.scale(dpr, dpr);
    if (bgColor && bgColor !== 'transparent') {
      g.fillStyle = bgColor;
      g.fillRect(0, 0, w, h);
    }
    if (stageBg && stageBg.getAttribute('src') && stageBg.style.display !== 'none' && stageBg.complete && stageBg.naturalWidth) {
      try { g.drawImage(stageBg, 0, 0, w, h); } catch {}
    }
    const list = [];
    sources.forEach((s) => s.items.forEach((it) => list.push(it)));
    list.sort((a, b) => (parseInt(a.el.style.zIndex || '0', 10)) - (parseInt(b.el.style.zIndex || '0', 10)));
    list.forEach((it) => {
      if (!it.canvas || !it.canvas.width) return;
      try { g.drawImage(it.canvas, it.x, it.y, it.w, it.h); } catch {}
    });
    return { dataUrl: out.toDataURL('image/png'), count: list.length };
  }

  // 합성한 무대 화면을 서버에 파일로 저장한다.
  let stageSaving = false;
  async function saveStageImage(opts) {
    if (stageSaving) return false;
    stageSaving = true;
    try {
      const { dataUrl, count } = composeStageImage();
      const r = await fetch('/api/stage-capture?pw=' + encodeURIComponent(pw), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl }),
      });
      if (!r.ok) { showOutputHint('화면 저장 실패 (' + r.status + ')', 2200); return false; }
      // 합쳐서 저장할 때는 안내를 한 번만 띄우려고 여기서는 조용히 넘어간다.
      if (!(opts && opts.silent)) {
        showOutputHint(`화면 1장을 저장했습니다 (서명 ${count}개 포함)`, 1800);
      }
      return true;
    } catch (e) {
      showOutputHint('화면 저장 실패 — 서버 연결을 확인하세요', 2400);
      return false;
    } finally {
      stageSaving = false;
    }
  }

  // 저장을 한 번에 끝낸다: 태블릿별 서명 + 무대 화면 전체.
  // 운영 중에 두 번 누를 일이 없도록 S 키와 저장 버튼이 이것을 쓴다.
  async function saveEverything() {
    const n = saveAllTabletSignatures();
    const ok = await saveStageImage({ silent: true });
    if (!ok) return; // 실패 안내는 saveStageImage 가 이미 띄웠다
    showOutputHint(n ? `서명 ${n}건 + 화면 1장을 저장했습니다` : '화면 1장만 저장했습니다 (무대에 올라온 태블릿 없음)', 1900);
  }

  // 출력 모드의 '서명 저장' 버튼. 되돌릴 수 없는 일이 아니므로 확인 창은 두지 않는다.
  const saveOutBtnEl = document.getElementById('saveOut');
  if (saveOutBtnEl) {
    saveOutBtnEl.addEventListener('click', saveEverything);
  }

  ['shotOut', 'shotBtn'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', saveStageImage);
  });

  // 해당 태블릿에게 "지금 서명을 저장하라"고 시킨다. 저장은 서버에 기록된다.
  function sendRemoteSave(s) {
    const c = conns[s.vi];
    if (c && c.ws && c.ws.readyState === WebSocket.OPEN) {
      c.ws.send(JSON.stringify({ type: 'remote_save', id: s.id }));
    }
  }
  // 무대에 올라온 모든 태블릿의 서명을 한 번에 저장시킨다(중복 소스는 한 번만).
  function saveAllTabletSignatures() {
    const done = new Set();
    let n = 0;
    sources.forEach((s) => {
      if (s.items.length && !done.has(s.key)) {
        done.add(s.key);
        sendRemoteSave(s);
        n++;
      }
    });
    return n;
  }

  // 무대에 올라온 모든 태블릿의 서명을 지운다(중복 소스는 한 번만).
  function clearAllTabletSignatures() {
    const done = new Set();
    sources.forEach((s) => {
      if (s.items.length && !done.has(s.key)) {
        done.add(s.key);
        sendRemoteClear(s);
      }
    });
  }

  function selectItem(item) {
    selectedItem = item;
    sources.forEach((s) => s.items.forEach((it) => it.el.classList.toggle('selected', it === item)));
  }

  // 캔버스 백킹 크기를 박스에 맞추고, 지금까지의 획을 다시 그린다(자유 변형 반영).
  function fitCanvas(item) {
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(item.w));
    const ch = Math.max(1, Math.round(item.h));
    item.canvas.style.width = cw + 'px';
    item.canvas.style.height = ch + 'px';
    item.canvas.width = Math.round(cw * dpr);
    item.canvas.height = Math.round(ch * dpr);
    replay(item);
  }

  function replay(item) {
    const ctx = item.ctx;
    ctx.clearRect(0, 0, item.canvas.width, item.canvas.height);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = inkColor;
    const drawer = createSmoothDrawer(ctx);
    for (const p of item.source.history) {
      const px = p.x * item.canvas.width;
      const py = p.y * item.canvas.height;
      const width = p.w ? p.w * item.canvas.width : undefined;
      if (p.type === 'start') drawer.reset(px, py, width);
      else if (p.type === 'point') drawer.addPoint(px, py, width);
    }
    item.drawer = drawer;
  }

  function retintAll() {
    sources.forEach((s) => s.items.forEach(replay));
  }

  // ---------- 실시간 그리기 루프 ----------
  function tick() {
    sources.forEach((s) => {
      if (!s.items.length) return;
      const backlog = s.queue.length;
      if (backlog === 0) return;
      // 지연(버퍼링)을 최소화하기 위해 매 프레임 밀린 점을 거의 다 그린다.
      // 단, 네트워크 지연으로 한꺼번에 몰려 들어와도 한 프레임이 멈추지 않도록 상한을 둔다.
      // 인터넷을 거치면 점이 고르게 오지 않고 한 번에 몰려서 도착한다.
      // 그걸 한 프레임에 다 그리면 선이 멈췄다 툭 뛰는 것처럼 보이므로,
      // 밀린 양의 1/3씩 나눠 그려 여러 프레임에 걸쳐 고르게 이어지게 한다.
      // (같은 공유기 안에서는 밀리는 양이 거의 없어 사실상 그대로 그려진다)
      const drain = Math.min(backlog, Math.ceil(backlog / 3), 24);
      for (let i = 0; i < drain; i++) {
        const p = s.queue.shift();
        if (p.type === 'start' || p.type === 'point') s.history.push(p);
        s.items.forEach((it) => {
          if (!it.drawer) return;
          const px = p.x * it.canvas.width;
          const py = p.y * it.canvas.height;
          const width = p.w ? p.w * it.canvas.width : undefined;
          if (p.type === 'start') it.drawer.reset(px, py, width);
          else if (p.type === 'point') it.drawer.addPoint(px, py, width);
        });
      }
    });
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ---------- 버전 연결 (실시간 모니터 WS) ----------
  function takeStroke(vi, id, points) {
    if (!Array.isArray(points) || points.length === 0) return;
    const s = ensureSource(vi, id);
    s.online = true;
    for (const p of points) s.queue.push(p);
    if (autoAdd && !isPlaced(s)) addToStage(s);
  }

  function handleMsg(vi, msg) {
    if (msg.type === 'auth_ok') {
      if (conns[vi]) { conns[vi].status = '연결됨'; conns[vi].authFailed = false; renderVersionStatus(); }
      return;
    }
    if (msg.type === 'status') {
      (msg.tablets || []).forEach((t) => {
        const s = ensureSource(vi, t.id);
        s.online = !!t.online;
        if (t.aspect) s.aspect = t.aspect;
        if (autoAdd && t.online && !isPlaced(s)) addToStage(s);
      });
      renderSourceList();
    } else if (msg.type === 'strokes') {
      // 서버가 여러 태블릿의 점을 한 번에 묶어 보낸 것
      (msg.batch || []).forEach((b) => takeStroke(vi, b.id, b.points));
    } else if (msg.type === 'stroke') {
      takeStroke(vi, msg.id, msg.points);
    } else if (msg.type === 'clear') {
      const s = ensureSource(vi, msg.id);
      s.queue.length = 0;
      s.history.length = 0;
      s.items.forEach((it) => {
        it.ctx.clearRect(0, 0, it.canvas.width, it.canvas.height);
        it.drawer = createSmoothDrawer(it.ctx);
        it.ctx.strokeStyle = inkColor;
      });
    } else if (msg.type === 'auth_error') {
      if (conns[vi]) { conns[vi].status = '비번오류'; conns[vi].authFailed = true; renderVersionStatus(); }
      loginError.textContent = (versionNames[vi] || 'V' + (vi + 1)) + ' 연결 실패: ' + (msg.message || '');
    }
  }

  function connectAll() {
    conns.forEach((c) => { c.closedByUs = true; if (c.timer) clearTimeout(c.timer); try { c.ws && c.ws.close(); } catch {} });
    conns = versionUrls.map((url, index) => {
      const c = { url, index, ws: null, timer: null, closedByUs: false, lastMsg: Date.now(), status: '접속중', pingAt: 0, rtt: null };
      const wsUrl = url.replace(/^http/, 'ws');
      function open() {
        if (c.closedByUs) return;
        let ws;
        try { ws = new WebSocket(wsUrl); } catch { c.timer = setTimeout(open, 3000); return; }
        c.ws = ws;
        c.status = '접속중'; renderVersionStatus();
        ws.addEventListener('open', () => { c.lastMsg = Date.now(); ws.send(JSON.stringify({ type: 'hello', role: 'monitor', password: pw })); });
        ws.addEventListener('message', (ev) => {
          c.lastMsg = Date.now();
          let m;
          try { m = JSON.parse(ev.data); } catch { return; }
          if (m.type === 'pong') {
            if (c.pingAt) { c.rtt = Date.now() - c.pingAt; c.pingAt = 0; renderVersionStatus(); }
            return;
          }
          handleMsg(index, m);
        });
        ws.addEventListener('close', () => { c.status = c.authFailed ? '비번오류' : '끊김'; renderVersionStatus(); if (!c.closedByUs) c.timer = setTimeout(open, 3000); });
        ws.addEventListener('error', () => { try { ws.close(); } catch {} });
      }
      c.reopen = open;
      open();
      return c;
    });
    renderVersionStatus();
  }

  // 버전별 연결 상태를 툴바에 보여준다 (V2가 왜 안 붙는지 바로 확인용).
  const versionStatusEl = document.getElementById('versionStatus');
  function renderVersionStatus() {
    if (!versionStatusEl) return;
    versionStatusEl.innerHTML = '';
    conns.forEach((c, i) => {
      const chip = document.createElement('span');
      const st = c.status || '접속중';
      chip.className = 'ver-chip ' + (st === '연결됨' ? 'ok' : st === '비번오류' ? 'err' : 'warn');
      const lag = st === '연결됨' && c.rtt != null ? ` · ${c.rtt}ms` : '';
      chip.textContent = `${versionNames[i] || 'V' + (i + 1)}: ${st}${lag}`;
      chip.title = c.url;
      versionStatusEl.appendChild(chip);
    });
  }

  // 각 버전 연결을 앱 레벨 ping으로 살아있게 유지하고(프록시가 pong을 흘려도 안전),
  // 서버로부터 한동안 소식이 없으면 그 연결을 닫는다 → close 핸들러가 다시 연결 → 피드 끊김 방지.
  setInterval(() => {
    const now = Date.now();
    conns.forEach((c) => {
      if (c.ws && c.ws.readyState === WebSocket.OPEN) {
        c.pingAt = Date.now();
        try { c.ws.send(JSON.stringify({ type: 'ping' })); } catch {}
        if (now - c.lastMsg > 30000) { try { c.ws.close(); } catch {} }
      }
    });
  }, 10000);

  function loadVersionNames() {
    return Promise.all(
      versionUrls.map((url, i) =>
        fetch(`${url}/api/status?pw=${encodeURIComponent(pw)}`, { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            versionNames[i] = (d && d.instanceName) || 'V' + (i + 1);
            versionTabletCount[i] = (d && d.tabletCount) || 0;
          })
          .catch(() => { versionNames[i] = 'V' + (i + 1); versionTabletCount[i] = versionTabletCount[i] || 0; })
      )
    );
  }

  // 빈 서명칸을 하나 추가한다. 아직 태블릿이 지정되지 않은 "미지정 칸"으로 만들어 두고,
  // 칸의 드롭다운에서 원하는 태블릿(접속 전이어도)을 지정하면 그때 연결된다.
  let unassignedCounter = 0;
  function addEmptySlot() {
    unassignedCounter++;
    const key = 'unassigned:' + unassignedCounter;
    const s = { key, vi: null, id: null, label: '미지정 칸', online: false, history: [], queue: [], items: [] };
    sources.set(key, s);
    addToStage(s);
  }

  // 무대의 모든 칸을 격자로 "위치만" 정렬한다(크기는 그대로 유지).
  function arrangeGrid() {
    const items = [];
    sources.forEach((s) => s.items.forEach((it) => items.push(it)));
    if (!items.length) return;
    const n = items.length;
    const pad = 16;
    const cols = Math.max(1, Math.round(Math.sqrt(n * (stage.clientWidth / Math.max(1, stage.clientHeight)))));
    const stepX = Math.max.apply(null, items.map((it) => it.w)) + pad;
    const stepY = Math.max.apply(null, items.map((it) => it.h)) + pad;
    items.forEach((it, i) => {
      const r = Math.floor(i / cols);
      const c = i % cols;
      it.x = Math.round(pad + c * stepX);
      it.y = Math.round(pad + r * stepY);
      it.el.style.left = it.x + 'px';
      it.el.style.top = it.y + 'px';
      // 크기는 바꾸지 않는다.
    });
  }

  // ---------- 툴바 ----------
  document.querySelectorAll('.bg-preset').forEach((b) => {
    b.addEventListener('click', () => {
      bgColor = b.getAttribute('data-bg');
      if (bgColor !== 'transparent') document.getElementById('bgCustom').value = bgColor;
      applyBg();
    });
  });
  document.getElementById('bgCustom').addEventListener('input', (e) => { bgColor = e.target.value; applyBg(); });
  document.querySelectorAll('.ink-preset').forEach((b) => {
    b.addEventListener('click', () => { inkColor = b.getAttribute('data-ink'); document.getElementById('inkCustom').value = inkColor; retintAll(); });
  });
  document.getElementById('inkCustom').addEventListener('input', (e) => { inkColor = e.target.value; retintAll(); });
  const resSelect = document.getElementById('resSelect');
  const resCustom = document.getElementById('resCustom');
  const resApply = document.getElementById('resApply');
  resSelect.addEventListener('change', () => {
    const custom = resSelect.value === 'custom';
    resCustom.style.display = custom ? 'inline-block' : 'none';
    resApply.style.display = custom ? 'inline-block' : 'none';
    if (custom) { applyCustomRes(); return; }
    stageAspect = parseFloat(resSelect.value) || 0;
    applyStageSize();
  });
  resApply.addEventListener('click', applyCustomRes);
  function applyCustomRes() {
    const m = resCustom.value.match(/(\d+(?:\.\d+)?)\s*[x×:\s]\s*(\d+(?:\.\d+)?)/);
    if (m) {
      const a = parseFloat(m[1]) / parseFloat(m[2]);
      if (isFinite(a) && a > 0) {
        stageAspect = a;
        applyStageSize();
      }
    }
  }
  resCustom.addEventListener('input', applyCustomRes);
  resCustom.addEventListener('change', applyCustomRes);
  document.getElementById('autoAdd').addEventListener('change', (e) => { autoAdd = e.target.checked; });
  document.getElementById('addAllBtn').addEventListener('click', () => {
    sources.forEach((s) => { if (s.online && !isPlaced(s)) addToStage(s); });
  });
  document.getElementById('rowBtn').addEventListener('click', arrangeRow);
  document.getElementById('gridBtn').addEventListener('click', arrangeGrid);
  document.getElementById('addSlotBtn').addEventListener('click', addEmptySlot);
  document.getElementById('clearStageBtn').addEventListener('click', () => {
    sources.forEach((s) => s.items.slice().forEach(removeItem));
  });

  // "칸 보기": 접속된 모든 태블릿 칸을 무대에 올리고, 비어 있어도 테두리로 보이게 한다.
  let framesOn = false;
  const framesBtn = document.getElementById('framesBtn');
  const framesOut = document.getElementById('framesOut');
  function toggleFrames() {
    framesOn = !framesOn;
    stage.classList.toggle('show-frames', framesOn);
    framesBtn.classList.toggle('active', framesOn);
    if (framesOut) framesOut.classList.toggle('active', framesOn);
    if (framesOn) sources.forEach((s) => { if (s.online && !isPlaced(s)) addToStage(s); });
  }
  framesBtn.addEventListener('click', toggleFrames);
  if (framesOut) framesOut.addEventListener('click', toggleFrames);
  const addSlotOut = document.getElementById('addSlotOut');
  if (addSlotOut) addSlotOut.addEventListener('click', addEmptySlot);

  // ---------- 프리셋 (배치/색/화면비를 저장해 한 번에 적용) ----------
  const presetListEl = document.getElementById('presetList');
  function loadPresets() {
    try { return JSON.parse(localStorage.getItem('veditPresets') || '{}') || {}; } catch { return {}; }
  }
  function savePresets(obj) {
    try { localStorage.setItem('veditPresets', JSON.stringify(obj)); } catch {}
  }
  function refreshPresetList() {
    const presets = loadPresets();
    const names = Object.keys(presets).sort();
    presetListEl.innerHTML = '<option value="">저장된 프리셋</option>';
    names.forEach((n) => {
      const o = document.createElement('option');
      o.value = n; o.textContent = n;
      presetListEl.appendChild(o);
    });
  }
  refreshPresetList();

  document.getElementById('presetSave').addEventListener('click', () => {
    const name = (document.getElementById('presetName').value || '').trim();
    if (!name) { alert('프리셋 이름을 입력하세요.'); return; }
    const slots = [];
    const W = stage.clientWidth || 1, H = stage.clientHeight || 1;
    // 위치·크기를 무대 대비 비율(0~1)로 저장해, 불러올 때 무대 크기가 달라도 똑같은 배치가 되게 한다.
    sources.forEach((s) => s.items.forEach((it) => slots.push({ vi: s.vi, id: s.id, fx: it.x / W, fy: it.y / H, fw: it.w / W, fh: it.h / H })));
    const presets = loadPresets();
    presets[name] = { bg: bgColor, ink: inkColor, resSel: resSelect.value, resCustomVal: resCustom.value, aspect: stageAspect, slots };
    savePresets(presets);
    refreshPresetList();
    presetListEl.value = name;
    document.getElementById('presetName').value = '';
  });

  document.getElementById('presetLoad').addEventListener('click', () => {
    const name = presetListEl.value;
    if (!name) { alert('불러올 프리셋을 선택하세요.'); return; }
    const p = loadPresets()[name];
    if (!p) return;
    // 설정 적용
    bgColor = p.bg || bgColor;
    if (bgColor !== 'transparent') document.getElementById('bgCustom').value = bgColor;
    applyBg();
    inkColor = p.ink || inkColor;
    document.getElementById('inkCustom').value = inkColor;
    resSelect.value = p.resSel != null ? p.resSel : resSelect.value;
    resCustom.value = p.resCustomVal || '';
    resCustom.style.display = resSelect.value === 'custom' ? 'inline-block' : 'none';
    stageAspect = p.aspect || 0;
    // 먼저 기존 배치를 비우고 화면비를 적용한 뒤, 현재 무대 크기에 맞춰 비율대로 배치한다.
    sources.forEach((s) => s.items.slice().forEach(removeItem));
    applyStageSize();
    const W = stage.clientWidth || 1, H = stage.clientHeight || 1;
    (p.slots || []).forEach((sl) => {
      const s = ensureSource(sl.vi, sl.id);
      // 신버전(비율 fx/fy/fw/fh) 우선, 구버전(절대 x/y/w/h) 호환.
      const box = sl.fx != null
        ? { x: Math.round(sl.fx * W), y: Math.round(sl.fy * H), w: Math.round(sl.fw * W), h: Math.round(sl.fh * H) }
        : { x: sl.x, y: sl.y, w: sl.w, h: sl.h };
      addToStage(s, box);
    });
    selectedItem = null;
    sources.forEach((s) => s.items.forEach((it) => it.el.classList.remove('selected')));
    renderSourceList();
  });

  document.getElementById('presetDelete').addEventListener('click', () => {
    const name = presetListEl.value;
    if (!name) return;
    const presets = loadPresets();
    delete presets[name];
    savePresets(presets);
    refreshPresetList();
  });
  document.getElementById('versionsBtn').addEventListener('click', () => {
    const box = document.getElementById('versionsBox');
    document.getElementById('versionsInput').value = versionUrls.join('\n');
    box.style.display = box.style.display === 'none' ? 'block' : 'none';
  });
  document.getElementById('versionsSave').addEventListener('click', () => {
    const list = document.getElementById('versionsInput').value.split('\n').map((u) => u.trim().replace(/\/+$/, '')).filter((u) => /^https?:\/\//.test(u));
    versionUrls = list.length ? list : [location.origin];
    localStorage.setItem('dashboardUrls', JSON.stringify(versionUrls));
    document.getElementById('versionsBox').style.display = 'none';
    loadVersionNames().then(connectAll);
  });
  stage.addEventListener('pointerdown', (e) => {
    if (e.target === stage) { selectedItem = null; sources.forEach((s) => s.items.forEach((it) => it.el.classList.remove('selected'))); }
  });

  // 출력 모드
  const exitOutputBtn = document.getElementById('exitOutput');
  const clearOutBtn = document.getElementById('clearOut');

  // ───── 출력 모드에서 버튼·마우스 커서 숨기기 (P 키) ─────
  // 송출 화면에 버튼이나 마우스 커서가 찍히지 않게 한 번에 감춘다.
  // 버튼은 화면 위에 떠 있는 요소라서 숨겨도 무대 크기·화면비는 그대로다.
  const outputHint = document.getElementById('outputHint');
  let cleanOutput = false;
  let hintTimer = null;
  let cursorTimer = null;

  function showOutputHint(text, ms) {
    if (!outputHint) return;
    outputHint.textContent = text;
    outputHint.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => outputHint.classList.remove('show'), ms || 3000);
  }

  function setCleanOutput(on) {
    cleanOutput = on;
    editorEl.classList.toggle('clean-output', on);
    document.body.classList.toggle('clean-output', on);
    if (on) {
      // 이미 계속 숨기는 상태이므로 자동 숨김 타이머는 멈춘다.
      clearTimeout(cursorTimer);
      document.body.classList.remove('idle-cursor');
    }
  }

  // 출력 모드에서 마우스를 2.5초 동안 안 움직이면 커서만 조용히 사라진다.
  // (버튼은 그대로 있다. 완전히 깨끗하게 하려면 P 를 누른다)
  function bumpCursor() {
    if (cleanOutput) return;
    document.body.classList.remove('idle-cursor');
    clearTimeout(cursorTimer);
    if (!editorEl.classList.contains('output-mode')) return;
    cursorTimer = setTimeout(() => document.body.classList.add('idle-cursor'), 2500);
  }
  document.addEventListener('mousemove', bumpCursor);
  document.addEventListener('pointerdown', bumpCursor);
  let screenDetails = null;
  let targetScreen = null;

  function fullscreenOut() {
    const el = document.documentElement;
    if (!el.requestFullscreen) return;
    const opts = targetScreen ? { screen: targetScreen } : undefined;
    Promise.resolve()
      .then(() => el.requestFullscreen(opts))
      .catch(() => { if (opts) el.requestFullscreen().catch(() => {}); });
  }
  function setOutput(on) {
    editorEl.classList.toggle('output-mode', on);
    exitOutputBtn.style.display = on ? 'block' : 'none';
    clearOutBtn.style.display = on ? 'block' : 'none';
    const shotOutBtn = document.getElementById('shotOut');
    if (shotOutBtn) shotOutBtn.style.display = on ? 'block' : 'none';
    const saveOutBtn = document.getElementById('saveOut');
    if (saveOutBtn) saveOutBtn.style.display = on ? 'block' : 'none';
    if (framesOut) framesOut.style.display = on ? 'block' : 'none';
    if (addSlotOut) addSlotOut.style.display = on ? 'block' : 'none';
    if (bgImgOut) bgImgOut.style.display = on ? 'block' : 'none';
    if (on) {
      fullscreenOut();
      showOutputHint('P 키 — 버튼과 마우스 커서 숨기기 (다시 누르면 나타남)', 4000);
      bumpCursor();
    } else {
      // 출력 모드를 나가면 숨김 상태도 반드시 풀어준다. 그러지 않으면
      // 편집 화면으로 돌아왔는데 마우스가 안 보이는 상황이 생긴다.
      setCleanOutput(false);
      clearTimeout(cursorTimer);
      document.body.classList.remove('idle-cursor');
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
    setTimeout(applyStageSize, 60);
  }
  document.getElementById('outputBtn').addEventListener('click', () => setOutput(true));
  exitOutputBtn.addEventListener('click', () => setOutput(false));
  // 화면 안(상단)에 뜨는 확인 바. 브라우저 기본 confirm()은 출력 모드(전체화면)를
  // 풀어버려 크로마키 설정이 틀어지므로, 전체화면을 유지하는 자체 확인 UI를 쓴다.
  const confirmBar = document.getElementById('confirmBar');
  const confirmMsg = document.getElementById('confirmMsg');
  let confirmCb = null;
  function askConfirm(msg, onYes) {
    confirmMsg.textContent = msg;
    confirmCb = onYes;
    confirmBar.style.display = 'flex';
  }
  document.getElementById('confirmYes').addEventListener('click', () => {
    confirmBar.style.display = 'none';
    const cb = confirmCb; confirmCb = null;
    if (cb) cb();
  });
  document.getElementById('confirmNo').addEventListener('click', () => {
    confirmBar.style.display = 'none';
    confirmCb = null;
  });

  clearOutBtn.addEventListener('click', () => {
    askConfirm('무대에 있는 모든 태블릿의 서명을 지울까요? (태블릿 화면도 비워집니다)', clearAllTabletSignatures);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { setOutput(false); return; }

    // 글자를 입력하는 중이거나 단축키 조합(Ctrl/Alt 등)일 때는 무시한다.
    const tag = (e.target && e.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // 아래 단축키들은 출력 모드(전체화면 송출)에서만 동작한다.
    if (!editorEl.classList.contains('output-mode')) return;

    // 한글 입력 상태에서는 e.key 가 자음/모음으로 오므로 물리 키(e.code)도 함께 본다.

    // S: 무대에 올라온 모든 태블릿의 서명을 저장한다. 확인 창을 띄우지 않는다.
    // (Ctrl+S 같은 조합은 위에서 걸러지므로 브라우저 저장과 겹치지 않는다)
    if (e.code === 'KeyS' || e.key === 's' || e.key === 'S' || e.key === 'ㄴ') {
      e.preventDefault();
      saveEverything();
      return;
    }

    // R: 무대와 태블릿의 서명을 바로 지운다. 확인 창을 띄우지 않는다.
    // 송출 중에 다음 사람을 받으려면 한 손으로 즉시 지울 수 있어야 하기 때문이다.
    // 이미 저장된 서명 파일은 지워지지 않는다. 화면에 그려진 것만 비운다.
    if (e.code === 'KeyR' || e.key === 'r' || e.key === 'R' || e.key === 'ㄱ') {
      e.preventDefault();
      clearAllTabletSignatures();
      showOutputHint('서명을 지웠습니다', 1200);
      return;
    }

    // C: 무대 화면 전체(배경 + 올라온 서명 전부)를 한 장으로 저장한다.
    if (e.code === 'KeyC' || e.key === 'c' || e.key === 'C' || e.key === 'ㅊ') {
      e.preventDefault();
      saveStageImage();
      return;
    }

    // P: 버튼과 마우스 커서를 숨기거나 다시 보이게 한다.
    if (e.code === 'KeyP' || e.key === 'p' || e.key === 'P' || e.key === 'ㅔ') {
      e.preventDefault();
      setCleanOutput(!cleanOutput);
      if (!cleanOutput) bumpCursor();
      return;
    }
  });

  const screenSelect = document.getElementById('screenSelect');
  document.getElementById('screenBtn').addEventListener('click', async () => {
    if (!('getScreenDetails' in window)) {
      alert('이 브라우저는 모니터 선택을 지원하지 않습니다.\n출력할 모니터로 이 창을 옮긴 뒤 "출력 모드"를 누르면 그 모니터에 전체화면으로 표시됩니다.');
      return;
    }
    try {
      if (!screenDetails) screenDetails = await window.getScreenDetails();
    } catch {
      alert('모니터 접근 권한이 필요합니다. 주소창 옆 권한 아이콘에서 "화면 관리"를 허용해주세요.');
      return;
    }
    const build = () => {
      screenSelect.innerHTML = '';
      screenDetails.screens.forEach((s, i) => {
        const opt = document.createElement('option');
        opt.value = String(i);
        opt.textContent = `모니터 ${i + 1} (${s.width}×${s.height})${s.isPrimary ? ' · 주모니터' : ''}`;
        screenSelect.appendChild(opt);
      });
      const cur = screenDetails.screens.indexOf(screenDetails.currentScreen);
      screenSelect.value = String(cur >= 0 ? cur : 0);
      targetScreen = screenDetails.screens[parseInt(screenSelect.value, 10)] || null;
    };
    build();
    screenDetails.addEventListener && screenDetails.addEventListener('screenschange', build);
    screenSelect.style.display = 'inline-block';
  });
  screenSelect.addEventListener('change', () => {
    if (screenDetails) targetScreen = screenDetails.screens[parseInt(screenSelect.value, 10)] || null;
    if (editorEl.classList.contains('output-mode')) fullscreenOut();
  });

  // ---------- 로그인 ----------
  function enter() {
    fetch(`/api/status?pw=${encodeURIComponent(pw)}`, { cache: 'no-store' })
      .then((r) => {
        if (r.status === 401) throw new Error('auth');
        return r.json();
      })
      .then(() => {
        sessionStorage.setItem('adminPassword', pw);
        try { localStorage.setItem('veditPassword', pw); } catch {}
        loginEl.style.display = 'none';
        editorEl.style.display = 'flex';
        applyBg();
        applyStageSize();
        // 이전에 쓰던 배경 이미지가 있으면 복원(디자인용).
        try {
          const savedImg = localStorage.getItem('veditBgImage');
          if (savedImg) { stageBg.src = savedImg; bgImgToggle.checked = true; showBgImage(true); }
        } catch {}
        return loadVersionNames();
      })
      .then(connectAll)
      .catch(() => {
        loginEl.style.display = 'block';
        loginError.textContent = '비밀번호가 올바르지 않습니다.';
        try { localStorage.removeItem('veditPassword'); } catch {}
      });
  }
  document.getElementById('loginBtn').addEventListener('click', () => {
    pw = passwordInput.value;
    if (!pw) return;
    enter();
  });
  passwordInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('loginBtn').click(); });

  let autoPw = '';
  try { autoPw = new URLSearchParams(location.search).get('pw') || ''; } catch {}
  if (!autoPw) { try { autoPw = localStorage.getItem('veditPassword') || ''; } catch {} }
  if (!autoPw) { try { autoPw = sessionStorage.getItem('adminPassword') || ''; } catch {} }
  if (autoPw) { pw = autoPw; enter(); }
})();
