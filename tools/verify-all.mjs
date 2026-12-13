/**
 * 全量 CDP 实测与截图脚本（390×844, DPR=1, 端口 9333）
 * 覆盖：所有主界面/子页尺寸、双路径配色防穿帮、动态自造多图多页 EPUB 的插图/拖拽阈值/音量节流/自动滚动物理实测
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, 're', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const DPR = Number(process.env.DPR || 1);
const BASE = process.env.BASE_URL || 'http://127.0.0.1:4321';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 内存中生成极简合法含插图+多页测试 EPUB ---------------- */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nb = Buffer.from(name, 'utf8');
    const db = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(db);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); // store
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(db.length, 18);
    lh.writeUInt32LE(db.length, 22);
    lh.writeUInt16LE(nb.length, 26);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(db.length, 20);
    cd.writeUInt32LE(db.length, 24);
    cd.writeUInt16LE(nb.length, 28);
    cd.writeUInt32LE(offset, 42);

    locals.push(lh, nb, db);
    centrals.push(cd, nb);
    offset += lh.length + nb.length + db.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function buildTestEpubBuffer() {
  // 1x1 有效 PNG 字节（绿色像素）
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAE0lEQVR42mP8z8BQz0AEYBxVSF8FABQ/BAX4s4kQAAAAAElFTkSuQmCC',
    'base64'
  );
  const fillerPara = Array.from(
    { length: 28 },
    (_, i) =>
      `<p>测试排版标尺段落第 ${i + 1} 条：用于检验多页分页、跨页拖拽提交阈值、音量键节流连续翻页与自动滚动垂直位移速率。</p>`
  ).join('\n');

  const coverXhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
<head><title>封面</title></head>
<body><div><svg viewBox="0 0 100 100"><image width="100" height="100" xlink:href="../Images/sample.png"/></svg></div></body>
</html>`;

  const chapXhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第一章 标尺</title></head>
<body>
  <p>插图渲染核验：</p>
  <div><img src="../Images/sample.png" alt="sample"/></div>
  ${fillerPara}
</body>
</html>`;

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">wk-test-ruler-001</dc:identifier>
    <dc:title>排版物理验收标尺书</dc:title>
    <dc:creator>测试仪</dc:creator>
    <dc:language>zh</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c0" href="Text/cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="c1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="Images/sample.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="c0"/>
    <itemref idref="c1"/>
  </spine>
</package>`;

  const nav = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>TOC</title></head>
<body><nav epub:type="toc"><ol>
  <li><a href="Text/cover.xhtml">封面彩页</a></li>
  <li><a href="Text/ch1.xhtml">第一章 标尺</a></li>
</ol></nav></body>
</html>`;

  return buildZipBuffer([
    { name: 'mimetype', data: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/nav.xhtml', data: nav },
    { name: 'OEBPS/Text/cover.xhtml', data: coverXhtml },
    { name: 'OEBPS/Text/ch1.xhtml', data: chapXhtml },
    { name: 'OEBPS/Images/sample.png', data: png },
  ]);
}

function openCdpWebSocket(wsUrl) {
  if (typeof globalThis.WebSocket === 'function') {
    return new globalThis.WebSocket(wsUrl);
  }
  const u = new URL(wsUrl);
  const key = crypto.randomBytes(16).toString('base64');
  const client = { onopen: null, onerror: null, onmessage: null, close() {} };
  const req = http.request({
    hostname: u.hostname,
    port: u.port || 80,
    path: u.pathname + u.search,
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    },
  });
  req.on('error', (err) => client.onerror && client.onerror(err));
  req.on('upgrade', (_res, socket, head) => {
    let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragChunks = null;
    client.send = (text) => {
      const payload = Buffer.from(String(text), 'utf8');
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81;
        header[1] = 0x80 | payload.length;
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      const masked = Buffer.allocUnsafe(payload.length);
      for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
      socket.write(Buffer.concat([header, mask, masked]));
    };
    client.close = () => {
      try {
        socket.end();
      } catch {}
    };
    const pump = () => {
      while (buf.length >= 2) {
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        let payload = buf.subarray(off + maskLen, off + maskLen + len);
        if (masked) {
          const m = buf.subarray(off, off + 4);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ m[i & 3];
          payload = unmasked;
        }
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          // Pong
          const mask = crypto.randomBytes(4);
          const hdr = Buffer.from([0x8a, 0x80 | payload.length]);
          const mp = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i += 1) mp[i] = payload[i] ^ mask[i & 3];
          socket.write(Buffer.concat([hdr, mask, mp]));
          continue;
        }
        if (opcode === 0x1) {
          if (fin) {
            client.onmessage && client.onmessage({ data: payload.toString('utf8') });
          } else {
            fragChunks = [payload];
          }
        } else if (opcode === 0x0 && fragChunks) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            fragChunks = null;
            client.onmessage && client.onmessage({ data: full.toString('utf8') });
          }
        }
      }
    };
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      pump();
    });
    socket.on('error', (err) => client.onerror && client.onerror(err));
    if (client.onopen) client.onopen();
    if (buf.length) pump();
  });
  req.end();
  return client;
}

async function createCdp() {
  const tabs = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page =
    tabs.find((t) => t.type === 'page' && !String(t.url || '').startsWith('chrome://')) ||
    tabs.find((t) => t.type === 'page');
  if (!page) throw new Error(`No CDP page on port ${CDP_PORT}`);

  const ws = openCdpWebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  let seq = 0;
  const errors = [];

  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });

  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push('EXC ' + (d.exception?.description || d.text));
    }
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
      errors.push('HTTP ' + m.params.response.status + ' ' + m.params.response.url);
    }
  };

  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: DPR,
    mobile: true,
  });

  async function nav(url, wait = 1800) {
    await send('Page.navigate', { url });
    await sleep(wait);
  }
  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
  async function shot(name) {
    const out = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, name);
    fs.writeFileSync(file, Buffer.from(out.data, 'base64'));
    return file;
  }
  async function tap(x, y) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(30);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
  async function swipe(x1, y1, x2, y2, steps = 8) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
    for (let i = 1; i <= steps; i += 1) {
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: x1 + ((x2 - x1) * i) / steps,
        y: y1 + ((y2 - y1) * i) / steps,
        button: 'left',
      });
      await sleep(32);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
  }
  async function key(keyName, code = keyName) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code });
    await sleep(20);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code });
  }

  return { send, nav, evalJs, shot, tap, swipe, key, errors, close: () => ws.close() };
}

(async () => {
  const cdp = await createCdp();
  const results = {};

  // 1. 发现页 (默认浅海 #547D98)
  await cdp.nav(`${BASE}/`, 1200);
  await cdp.evalJs(`localStorage.clear(); location.reload();`);
  await sleep(1800);
  await cdp.shot('discovery.png');

  results.discovery = await cdp.evalJs(`(() => {
    const top = document.querySelector('.topbar').getBoundingClientRect();
    const secEl = document.querySelector('#tabDiscover .section, #tabDiscover .wk-region-bar, #tabDiscover > :first-child'); const sec = secEl ? secEl.getBoundingClientRect() : { top: 0 };
    const h1 = getComputedStyle(document.querySelector('.archive-masthead__title'));
    const code = getComputedStyle(document.querySelector('.mast-copy .archive-code'));
    const stage = document.getElementById('stage').getBoundingClientRect();
    const dock = document.getElementById('dock').getBoundingClientRect();
    const dockStyle = getComputedStyle(document.getElementById('dock'));
    const spines = [...document.querySelectorAll('.bk')];
    const focusBk = document.querySelector('.bk.is-focus');
    const fSpine = focusBk?.querySelector('.bk-spine')?.getBoundingClientRect();
    const visibleFacesFlex = spines.every((b) => getComputedStyle(b.querySelector('.bk-face')).display === 'flex');
    const coverDuplicateTitleCount = document.querySelectorAll('.bk .bk-face-title').length;
    return {
      topbarH: top.height,
      sectionTop: sec.top,
      stageTop: stage.top,
      stageH: stage.height,
      titleFontSize: h1.fontSize,
      titleFontWeight: h1.fontWeight,
      titleLetterSpacing: h1.letterSpacing,
      codeFontSize: code.fontSize,
      codeLetterSpacing: code.letterSpacing,
      spineW: fSpine?.width,
      spineH: fSpine?.height,
      dockW: dock.width,
      dockH: dock.height,
      dockBottom: +(844 - dock.bottom).toFixed(2),
      dockRadius: dockStyle.borderRadius,
      dockBackdrop: dockStyle.backdropFilter || dockStyle.webkitBackdropFilter,
      glassApi: window.wkGlass || null,
      bookCount: spines.length,
      visibleCount: spines.filter((b) => getComputedStyle(b).visibility !== 'hidden').length,
      culledCount: spines.filter((b) => getComputedStyle(b).visibility === 'hidden').length,
      focusBookCount: document.querySelectorAll('.bk.is-focus').length,
      hasFocusCoverBox: !!focusBk?.querySelector('.bk-art-box'),
      visibleFacesFlex,
      coverDuplicateTitleCount,
    };
  })()`);

  const firstBookId = await cdp.evalJs(
    `document.querySelector('.bk.is-focus')?.dataset.id || document.querySelector('.bk')?.dataset.id`
  );

  // 2. 书架页（原版上下双区 BookCollectionRegionToolbar + 3D 书架 + 列表 + [⋯] 菜单）
  await cdp.tap(160, 802);
  await sleep(700);
  await cdp.shot('shelf.png');
  results.shelf = await cdp.evalJs(`(() => {
    const row = document.querySelector('#tabShelf .novel-row');
    const cov = row?.querySelector('.novel-row__cover')?.getBoundingClientRect();
    const stg = document.getElementById('shelfShelfStage');
    return {
      visible: !document.getElementById('tabShelf').hidden,
      mastheadTitle: document.getElementById('mastheadTitle')?.textContent,
      hasDuplicatePageH2: document.querySelectorAll('#tabShelf > .section').length > 0,
      hasHistoryClockBtn: !!document.getElementById('topHistoryBtn'),
      hasTrue3dStage: !!document.querySelector('#shelfShelfStage .bk'),
      stageClientWidth: stg?.clientWidth || 0,
      regionToolbarCount: document.querySelectorAll('#tabShelf .wk-region-bar').length,
      rowCount: document.querySelectorAll('#tabShelf .novel-row').length,
      hasMoreBtnPerRow: document.querySelectorAll('#tabShelf .novel-row__more').length,
      coverW: cov?.width,
      coverH: cov?.height,
    };
  })()`);

  // 3. 本地页 / 我的页
  await cdp.tap(222, 802);
  await sleep(600);
  await cdp.shot('local.png');
  results.local = await cdp.evalJs(`({
    visible: !document.getElementById('tabLocal').hidden,
    mastheadTitle: document.getElementById('mastheadTitle')?.textContent,
    hasDuplicatePageH2: document.querySelectorAll('#tabLocal > .section').length > 0,
    actionCardsRemoved: document.querySelectorAll('#tabLocal .local-act-card').length === 0,
    hasTopImportMenu: !!document.getElementById('topLocalMenuBtn'),
    hasTrue3dStage: !!document.querySelector('#localShelfStage .bk'),
    regionToolbarCount: document.querySelectorAll('#tabLocal .wk-region-bar').length,
  })`);

  await cdp.tap(284, 802);
  await sleep(600);
  await cdp.shot('me.png');
  results.me = await cdp.evalJs(`(() => {
    return {
      visible: !document.getElementById('tabMe').hidden,
      mastheadTitle: document.getElementById('mastheadTitle')?.textContent,
      hasDuplicatePageH2: document.querySelectorAll('#tabMe > .section').length > 0,
      hasAccountCard: !!document.querySelector('.me-account-card'),
      topActionCount: document.getElementById('topActions')?.children.length || 0,
      entries: document.querySelectorAll('#tabMe .feature-entry').length,
      entryTitles: [...document.querySelectorAll('#tabMe .feature-entry strong')].map((s) => s.textContent),
    };
  })()`);

  // 4. 配色页双路径防穿帮实测（#887AA5 鸢尾主题）
  await cdp.tap(96, 802); // 切回发现页让书架处于激活渲染中
  await sleep(500);
  await cdp.evalJs(`document.getElementById('themeBtn').click();`);
  await sleep(300);
  await cdp.evalJs(`document.getElementById('themeFullBtn').click();`);
  await sleep(700);
  await cdp.evalJs(`window.wkTheme.applySeed('#887AA5');`);
  await sleep(400);
  await cdp.shot('palette-from-home.png');
  await cdp.shot('settings.png');
  results.palettePath1 = await cdp.evalJs(`(() => {
    const el = document.elementFromPoint(195, 320);
    const prev = document.querySelector('.palette-preview')?.getBoundingClientRect();
    const cardBox = document.querySelector('.palette-card__box')?.getBoundingClientRect();
    const sw = document.querySelector('.wk-switch')?.getBoundingClientRect();
    const thumb = document.querySelector('.wk-switch__thumb')?.getBoundingClientRect();
    const root = getComputedStyle(document.documentElement);
    const appSec = document.querySelector('.palette-sec--appearance')?.getBoundingClientRect();
    const switchRow = document.querySelector('.palette-switch-row');
    return {
      hitInsideSubpage: !!el?.closest('.subpage'),
      hitInsideShelf: !!el?.closest('.bk'),
      appHidden: document.querySelector('.app')?.hidden === true,
      hasCustomButtons: !!document.getElementById('customColorBtn') && !!document.getElementById('imageColorBtn'),
      currentHexText: document.querySelector('.palette-current-hex')?.textContent,
      iconTitle: document.querySelectorAll('.palette-sec .archive-section__title')[2]?.textContent,
      appearanceSectionTop: appSec?.top,
      switchRowBorderBottom: switchRow ? getComputedStyle(switchRow).borderBottomWidth : null,
      primary: root.getPropertyValue('--wk-primary').trim(),
      surface: root.getPropertyValue('--wk-surface').trim(),
      containerLow: root.getPropertyValue('--wk-container-low').trim(),
      containerHighest: root.getPropertyValue('--wk-container-highest').trim(),
      previewW: prev?.width,
      previewH: prev?.height,
      cardW: cardBox?.width,
      cardH: cardBox?.height,
      switchW: sw?.width,
      switchH: sw?.height,
      thumbW: thumb?.width,
      thumbH: thumb?.height,
    };
  })()`);

  // 路径 2：直接导航 /#palette
  await cdp.nav(`${BASE}/#palette`, 1600);
  await cdp.shot('palette-direct.png');
  results.palettePath2 = await cdp.evalJs(`(() => {
    const el = document.elementFromPoint(195, 320);
    return {
      hitInsideSubpage: !!el?.closest('.subpage'),
      hitInsideShelf: !!el?.closest('.bk'),
      appHidden: document.querySelector('.app')?.hidden === true,
    };
  })()`);
  await cdp.evalJs(`window.wkTheme.applySeed('#547D98');`);

  // 5. 详情 & 作者 & 统计页
  await cdp.nav(`${BASE}/`, 1200);
  await cdp.evalJs(`window.wkOpenDetail('${firstBookId}');`);
  await sleep(900);
  await cdp.shot('detail.png');
  results.detail = await cdp.evalJs(`(() => {
    const cov = document.querySelector('#detailHeroCover')?.getBoundingClientRect();
    const t = getComputedStyle(document.querySelector('.detail-title'));
    const bodyZ = getComputedStyle(document.querySelector('.subpage-body')).zIndex;
    const bgZ = getComputedStyle(document.querySelector('.subpage .archive-backdrop')).zIndex;
    const tocItems = [...document.querySelectorAll('.detail-toc-item[data-ch-idx]')];
    const orderBtn = document.getElementById('detailTocOrderBtn');
    const firstBefore = tocItems[0]?.textContent?.trim() || '';
    orderBtn?.click();
    const firstAfter = document.querySelectorAll('.detail-toc-item[data-ch-idx]')[0]?.textContent?.trim() || '';
    if (orderBtn) orderBtn.click();
    return {
      coverW: cov?.width,
      coverH: cov?.height,
      titleSize: t.fontSize,
      titleWeight: t.fontWeight,
      bodyZ,
      bgZ,
      tocCount: tocItems.length,
      tocReversedOk: tocItems.length > 1 ? firstBefore !== firstAfter : true,
      hasDualGlassDock: !!document.getElementById('detailShelfBtn') && !!document.getElementById('detailReadBtn'),
      hasAuthorBtn: !!document.getElementById('detailAuthorBtn'),
    };
  })()`);

  await cdp.evalJs(`window.wkNavigate('stats');`);
  await sleep(700);
  await cdp.shot('stats.png');

  // 6. 默认阅读器截图 & 排版实测
  await cdp.nav(`${BASE}/read.html?id=${encodeURIComponent(firstBookId)}`, 1800);
  await cdp.evalJs(`localStorage.removeItem('wk.settings'); location.reload();`);
  await sleep(2000);
  await cdp.shot('reader.png');
  results.reader = await cdp.evalJs(`(() => {
    const flow = document.querySelector('.r-flow');
    const p = document.querySelector('.r-body-blocks p');
    const fs = getComputedStyle(flow);
    const ps = getComputedStyle(p);
    const pill = document.getElementById('progressPill').getBoundingClientRect();
    const dock6 = document.getElementById('dock6').getBoundingClientRect();
    const sliderStyle = getComputedStyle(document.getElementById('progressSlider'));
    const backBtn = document.getElementById('back').getBoundingClientRect();
    return {
      paper: getComputedStyle(document.body).backgroundColor,
      ink: ps.color,
      fontSize: ps.fontSize,
      fontFamily: ps.fontFamily,
      lineHeight: ps.lineHeight,
      letterSpacing: ps.letterSpacing,
      marginBottom: ps.marginBottom,
      padLeft: fs.paddingLeft,
      padRight: fs.paddingRight,
      padTop: fs.paddingTop,
      padBottom: fs.paddingBottom,
      pillW: pill.width,
      pillH: pill.height,
      sliderAppearance: sliderStyle.webkitAppearance || sliderStyle.appearance,
      backBtnSize: backBtn.width + 'x' + backBtn.height,
      ttsHidden: document.getElementById('ttsBtn')?.hidden === true,
      dock6W: dock6.width,
      dock6H: dock6.height,
      dock6Items: document.querySelectorAll('.r-dock6__item').length,
    };
  })()`);

  // 目录 & AA 截图
  await cdp.evalJs(`document.querySelector('.r-dock6__item[data-act="toc"]').click();`);
  await sleep(450);
  await cdp.shot('reader-toc.png');
  results.tocSheet = await cdp.evalJs(`(() => {
    const r = document.getElementById('tocSheet').getBoundingClientRect();
    return { height: r.height, vhRatio: +(r.height / 844).toFixed(3) };
  })()`);
  await cdp.evalJs(`document.getElementById('tocCloseBtn').click();`);
  await sleep(350);

  await cdp.evalJs(`document.querySelector('.r-dock6__item[data-act="aa"]').click();`);
  await sleep(450);
  await cdp.shot('reader-aa.png');
  results.aaSheet = await cdp.evalJs(`(() => {
    const c = document.querySelector('.aa-card').getBoundingClientRect();
    return { cardCount: document.querySelectorAll('.aa-card').length, cardH: c.height };
  })()`);
  await cdp.evalJs(`document.getElementById('aaCloseBtn').click();`);

  // 7. 临时导入自造多图多页测试 EPUB，跑通插图 + 双层翻页 + 拖拽阈值 + 音量节流 + 自动滚动物理实测
  const testBuf = buildTestEpubBuffer();
  const upRes = await fetch(
    `${BASE}/api/books?title=${encodeURIComponent('排版物理验收标尺书')}&author=${encodeURIComponent('测试仪')}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/epub+zip' },
      body: testBuf,
    }
  );
  const createdTestBook = await upRes.json();

  try {
    // 7a. 纯图 SVG 封面页 (ch=0) & 空闲预加载下一章 (ch=1)
    await cdp.nav(`${BASE}/read.html?id=${encodeURIComponent(createdTestBook.id)}&ch=0`, 2000);
    results.testEpubCover = await cdp.evalJs(`(() => {
      const imgs = [...document.querySelectorAll('.r-flow figure.r-img-block img')];
      return {
        imgCount: imgs.length,
        isBlob: imgs[0]?.src?.startsWith('blob:'),
        complete: imgs[0]?.complete,
        nw: imgs[0]?.naturalWidth,
        nextChapterPrefetched: window.__wk.engine.chapterCache.has(1),
      };
    })()`);

    // 7b. 多页章节+插图 (ch=1)
    await cdp.nav(`${BASE}/read.html?id=${encodeURIComponent(createdTestBook.id)}&ch=1`, 2000);
    results.testEpubCh1 = await cdp.evalJs(`(() => {
      const e = window.__wk.engine;
      const imgs = [...document.querySelectorAll('.r-flow img')];
      return {
        totalPages: e.totalPages,
        blobSize: e.blobUrls.size,
        imgCount: imgs.length,
        nw: imgs[0]?.naturalWidth,
      };
    })()`);

    // 7c. 拖拽提交阈值实测：20px (<39px) 不翻页，75px (>39px) 翻到第 2 页
    const pStart = await cdp.evalJs(`window.__wk.engine.pageIndex`);
    await cdp.swipe(280, 420, 260, 420, 6); // dx = -20px
    await sleep(400);
    const pAfterShortDrag = await cdp.evalJs(`window.__wk.engine.pageIndex`);
    await cdp.swipe(300, 420, 225, 420, 8); // dx = -75px
    await sleep(800);
    const pAfterCommitDrag = await cdp.evalJs(`window.__wk.engine.pageIndex`);
    results.dragThreshold = { pStart, pAfterShortDrag, pAfterCommitDrag };

    // 7c-2. 跟手拖拽实时预览偏移 + 倒拖取消弹性回弹实测
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 300, y: 420, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 240, y: 420, button: 'left' });
    await sleep(60);
    const midLiveTransform = await cdp.evalJs(`getComputedStyle(document.querySelector('.r-scroller')).transform`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 294, y: 420, button: 'left' }); // 缩回到 6px 内不触发翻页
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 294,
      y: 420,
      button: 'left',
      clickCount: 1,
    });
    await sleep(320);
    const endLiveTransform = await cdp.evalJs(`getComputedStyle(document.querySelector('.r-scroller')).transform`);
    results.liveDragCheck = { midLiveTransform, endLiveTransform };

    // 7c-3. 真·双层实时预览（paper 模式下拖动中出现真实 .turn-preview-layer，取消后 0 残留）
    await cdp.evalJs(`window.__wk.updateSettings({ effect: 'paper' });`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 300, y: 420, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 240, y: 420, button: 'left' });
    await sleep(60);
    const dualMid = await cdp.evalJs(
      `({ hasPreviewLayer: !!document.querySelector('.turn-preview-layer'), debug: window.__wk.liveDragDebug })`
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 294, y: 420, button: 'left' });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 294,
      y: 420,
      button: 'left',
      clickCount: 1,
    });
    await sleep(320);
    const dualClean = await cdp.evalJs(
      `!document.querySelector('.turn-preview-layer') && !document.querySelector('.turn-paper-fold')`
    );
    results.dualLayerDragCheck = { ...dualMid, cleanedUp: dualClean };
    await cdp.evalJs(`window.__wk.updateSettings({ effect: 'staggered' });`);

    // 7c-4. 左边缘滑动调节屏幕亮度与 HUD 提示，随后复位
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 16, y: 300, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 16, y: 420, button: 'left' });
    await sleep(60);
    results.edgeBrightnessCheck = await cdp.evalJs(`({
      dimOpacity: Number(document.getElementById('dimLayer').style.opacity || 0),
      hudText: document.getElementById('hudPill')?.textContent || '',
      hudVisible: document.getElementById('hudPill')?.hidden === false,
    })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 16, y: 420, button: 'left', clickCount: 1 });
    await cdp.evalJs(`window.__wk.resetDim();`);

    // 7d. 接续 & 纸页双层过程帧
    await cdp.send('Runtime.evaluate', { expression: 'void window.__wk.turnPage(1);', awaitPromise: false });
    await sleep(160);
    await cdp.shot('reader-turn-stagger.png');
    results.turnStaggerMid = await cdp.evalJs(
      `({ hasOut: !!document.querySelector('.turn-layer--out'), debug: window.__wk.turnDebug })`
    );
    await sleep(650);

    await cdp.evalJs(`window.__wk.updateSettings({ effect: 'paper' });`);
    await cdp.send('Runtime.evaluate', { expression: 'void window.__wk.turnPage(1);', awaitPromise: false });
    await sleep(160);
    await cdp.shot('reader-turn-paper.png');
    results.turnPaperMid = await cdp.evalJs(
      `({ hasOut: !!document.querySelector('.turn-layer--out'), hasFold: !!document.querySelector('.turn-paper-fold'), debug: window.__wk.turnDebug })`
    );
    await sleep(500);
    await cdp.evalJs(`window.__wk.updateSettings({ effect: 'staggered' });`);

    // 7e. 音量键 160ms 节流双间隔物理实测
    const v0 = await cdp.evalJs(`window.__wk.engine.pageIndex`);
    await cdp.key('AudioVolumeUp', 'AudioVolumeUp');
    await sleep(40);
    await cdp.key('AudioVolumeUp', 'AudioVolumeUp'); // 被 160ms 节流忽略
    await sleep(700);
    const v1 = await cdp.evalJs(`window.__wk.engine.pageIndex`);
    await cdp.key('AudioVolumeUp', 'AudioVolumeUp'); // 间隔 >160ms 应成功再翻回 1 页
    await sleep(700);
    const v2 = await cdp.evalJs(`window.__wk.engine.pageIndex`);
    results.volumeThrottle = { v0, v1After40msDouble: v1, v2After700msPress: v2 };

    // 7f. 竖排截图 + 滚动模式 1000ms 自动滚动物理位移实测
    await cdp.evalJs(`window.__wk.updateSettings({ writingMode: 'vertical', flow: 'paginated' });`);
    await sleep(600);
    await cdp.shot('reader-vertical.png');
    results.vertical = await cdp.evalJs(`getComputedStyle(document.querySelector('.r-flow')).writingMode`);

    await cdp.evalJs(`window.__wk.updateSettings({ writingMode: 'horizontal', flow: 'scrolled' });`);
    await sleep(500);
    const s0 = await cdp.evalJs(`document.querySelector('.r-scroller').scrollTop`);
    await cdp.evalJs(`document.querySelector('.r-dock6__item[data-act="actions"]').click();`);
    await sleep(200);
    await cdp.evalJs(
      `(document.getElementById('toggleAutoBtn') || document.querySelector('[data-k="autoToggle"]')).click();`
    );
    await sleep(1000);
    const s1 = await cdp.evalJs(`document.querySelector('.r-scroller').scrollTop`);
    results.autoScrollMeasured = { speedSetting: 24, deltaPxIn1000ms: +(s1 - s0).toFixed(2) };
    await cdp.tap(195, 422); // 暂停
    await sleep(300);

    // 7g. 底部 Chrome 零遮挡 (19px 满页) + 大字号 27px 分页实测
    await cdp.evalJs(`window.__wk.updateSettings({ writingMode: 'horizontal', flow: 'paginated', size: 19 });`);
    await cdp.evalJs(`document.body.classList.remove('chrome-off'); window.__wk.engine.relayout();`);
    await sleep(450);
    results.bottomOverlap19 = await cdp.evalJs(`(() => {
      const vRect = document.getElementById('viewer').getBoundingClientRect();
      const pill = document.getElementById('progressPill').getBoundingClientRect();
      return {
        viewerBottom: vRect.bottom,
        pillTop: pill.top,
        overlapPx: Math.max(0, +(vRect.bottom - pill.top).toFixed(2)),
        totalPages: window.__wk.engine.totalPages,
      };
    })()`);

    await cdp.evalJs(`window.__wk.updateSettings({ size: 27 });`);
    await sleep(450);
    await cdp.shot('reader-27px-paged.png');
    results.bigFont27Paged = await cdp.evalJs(`(() => {
      const scroller = document.querySelector('.r-scroller');
      const ss = getComputedStyle(scroller);
      const vRect = document.getElementById('viewer').getBoundingClientRect();
      const pill = document.getElementById('progressPill').getBoundingClientRect();
      return {
        fontSize: getComputedStyle(document.querySelector('.r-body-blocks p, .r-flow')).fontSize,
        totalPages: window.__wk.engine.totalPages,
        chapterMeta: document.getElementById('chapterMeta').textContent,
        scrollerOverflowY: ss.overflowY,
        viewerBottom: vRect.bottom,
        pillTop: pill.top,
        overlapPx: Math.max(0, +(vRect.bottom - pill.top).toFixed(2)),
      };
    })()`);

    // 清除测试期间写入的阅读器设置残留，避免影响默认首屏验证
    await cdp.evalJs(`localStorage.removeItem('wk.settings');`);
  } finally {
    await fetch(`${BASE}/api/books/${createdTestBook.id}`, { method: 'DELETE' }).catch(() => {});
  }

  // 8. 移动端三档宽度（360×780 / 390×844 / 412×915）零横向溢出 + 触觉门控 + 书架物理甩手实测
  const mobileChecks = [];
  await cdp.nav(`${BASE}/`, 1200);
  for (const [mw, mh] of [
    [360, 780],
    [390, 844],
    [412, 915],
  ]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: mw,
      height: mh,
      deviceScaleFactor: DPR,
      mobile: true,
    });
    await sleep(350);
    const ov = await cdp.evalJs(`({
      vw: window.innerWidth,
      scrollW: document.documentElement.scrollWidth,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    })`);
    mobileChecks.push({ target: `${mw}x${mh}`, ...ov });
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: DPR,
    mobile: true,
  });
  results.mobileOverflowChecks = mobileChecks;

  // 触觉 HapticGate 65ms 门控 + 开关静默 + 物理仿真抛投实测
  results.hapticsCheck = await cdp.evalJs(`(async () => {
    const calls = [];
    const orig = navigator.vibrate ? navigator.vibrate.bind(navigator) : null;
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: (pat) => { calls.push(pat); return true; },
    });
    let t = 1000;
    window.wkHaptics.resetForTesting(() => t);
    const a1 = window.wkHaptics.play('shelfStep');
    t += 20; // < 65ms 门控应拦截
    const a2 = window.wkHaptics.play('shelfStep');
    t += 80; // >= 65ms 应放行
    const a3 = window.wkHaptics.play('shelfStep');
    const aOff = window.wkHaptics.play('selection', { enabled: false, strength: 'off' });
    window.wkHaptics.resetForTesting(() => performance.now());
    return { a1, a2Blocked: !a2, a3, aOffBlocked: !aOff, calls, caps: window.wkHaptics.capabilities() };
  })()`);

  results.shelfPhysicsCheck = await cdp.evalJs(`(async () => {
    const f0 = window.wkShelfDebug.getFocus();
    const res = await window.wkShelfDebug.fling(-480);
    const hist = window.wkHaptics.getHistory().filter((h) => h.cue === 'shelfStep');
    return { f0, ...res, shelfStepPulses: hist.length };
  })()`);
  await cdp.evalJs(`localStorage.removeItem('wk.haptics');`);

  // 8.5 原版 APK 首页交互与 7 大核心动效专项实测（390x844 DPR=1）
  await cdp.nav(`${BASE}/`, 1200);

  // 8.5.1 GlassDock 拖动预览（过程不切页+流体变形+高光，松手弹簧提交）
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 98, y: 805, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 130, y: 805, button: 'left' });
  await sleep(35);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 162, y: 805, button: 'left' });
  await sleep(35);
  const dockMid = await cdp.evalJs(`(() => {
    const d = document.getElementById('dock');
    return {
      state: window.wkDock?.getState(),
      glow: d.style.getPropertyValue('--dock-glow'),
      transform: d.style.transform,
      discoverStillVisible: !document.getElementById('tabDiscover').hidden,
    };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 162, y: 805, button: 'left', clickCount: 1 });
  await sleep(480);
  const dockAfter = await cdp.evalJs(`({
    state: window.wkDock?.getState(),
    shelfVisible: !document.getElementById('tabShelf').hidden,
  })`);
  results.glassDockDrag = { dockMid, dockAfter };

  // 8.5.2 ArchivePlaneTransition 双层保留斜切切页
  await cdp.tap(98, 805);
  await sleep(480);
  await cdp.tap(222, 805);
  await sleep(140);
  const planeMid = await cdp.evalJs(`(() => {
    const loc = document.getElementById('tabLocal');
    const dis = document.getElementById('tabDiscover');
    return {
      localClip: loc.style.clipPath || loc.style.webkitClipPath,
      localTransform: loc.style.transform,
      discoverStillShown: !dis.hidden,
      discoverOutClip: dis.style.clipPath || dis.style.webkitClipPath,
      discoverOutTransform: dis.style.transform,
    };
  })()`);
  await sleep(420);
  const planeEnd = await cdp.evalJs(`({
    localClipAfter: document.getElementById('tabLocal').style.clipPath || '',
    discoverHiddenAfter: document.getElementById('tabDiscover').hidden,
  })`);
  results.tabPlaneTransition = { planeMid, planeEnd };

  // 8.5.3 原版内联搜索展开与 Dock 淡出
  await cdp.tap(98, 805);
  await sleep(480);
  await cdp.tap(346, 28);
  await sleep(500);
  const searchOpenState = await cdp.evalJs(`(() => {
    const bar = document.getElementById('inlineSearchBar');
    const pane = document.getElementById('inlineSearchPane');
    const dock = document.getElementById('dock');
    const r = bar.getBoundingClientRect();
    return {
      barVisible: !bar.hidden,
      barW: +r.width.toFixed(1),
      segCount: document.querySelectorAll('#searchFieldSeg .wk-seg__btn').length,
      paneVisible: !pane.hidden,
      dockOpacity: getComputedStyle(dock).opacity,
      hitCount: document.querySelectorAll('#inlineSearchResults .novel-row').length,
    };
  })()`);
  await cdp.evalJs(`document.getElementById('inlineSearchClose').click();`);
  await sleep(420);
  const searchClosedState = await cdp.evalJs(`({
    barHidden: document.getElementById('inlineSearchBar').hidden,
    paneHidden: document.getElementById('inlineSearchPane').hidden,
    dockOpacityRestored: getComputedStyle(document.getElementById('dock')).opacity,
  })`);
  results.inlineSearchExpand = { searchOpenState, searchClosedState };

  // 8.5.4 GlassMenuStretch 锚点弹性生长菜单（0.5.0 位于本机页 #topLocalMenuBtn）
  await cdp.tap(223, 805); // 切到「本机」
  await sleep(520);
  await cdp.evalJs(`document.getElementById('topLocalMenuBtn')?.click();`);
  await sleep(110);
  const menuMid = await cdp.evalJs(`(() => {
    const m = document.getElementById('topLocalMenu');
    const b = document.getElementById('topLocalMenuBtn');
    const r = m ? m.getBoundingClientRect() : { width: 0, height: 0 };
    return { hidden: m ? m.hidden : true, w: +r.width.toFixed(1), h: +r.height.toFixed(1), btnOpacity: b ? b.style.opacity : '' };
  })()`);
  await sleep(420);
  const menuFull = await cdp.evalJs(`(() => {
    const m = document.getElementById('topLocalMenu');
    const r = m ? m.getBoundingClientRect() : { width: 0, height: 0 };
    return { hidden: m ? m.hidden : true, w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
  })()`);
  await cdp.tap(100, 120); // 点击空白处收起
  await sleep(360);
  const menuClosed = await cdp.evalJs(`({
    hiddenAfter: document.getElementById('topLocalMenu')?.hidden ?? true,
    btnOpacityRestored: document.getElementById('topLocalMenuBtn')?.style.opacity ?? '',
  })`);
  results.glassMenuStretch = { menuMid, menuFull, menuClosed };

  // 8.5.5 ArchiveIcons 三段折纸多部件矢量图标核验
  results.archiveIconsMotion = await cdp.evalJs(`(async () => {
    const dockSvgs = [...document.querySelectorAll('#dock .wk-arch-icon')];
    const partsCount = dockSvgs.map((s) => s.querySelectorAll('[data-part]').length);
    const targetBtn = document.getElementById('topLocalMenuBtn') || document.getElementById('searchBtn');
    const played = targetBtn ? window.wkArchiveIcons.play(targetBtn) : false;
    await new Promise((r) => setTimeout(r, 80));
    const playingMid = targetBtn?.querySelector('svg')?.dataset.archPlaying === '1';
    const partTransformMid = targetBtn?.querySelector('svg [data-part="lead"]')?.style.transform || targetBtn?.querySelector('svg [data-part]')?.style.transform || '';
    await new Promise((r) => setTimeout(r, 620));
    return { dockIconCount: dockSvgs.length, partsCount, played, playingMid, partTransformMid };
  })()`);

  // 8.5.6 3D 斜投影书盒封面真斜切展平起飞（PaperCoverFlight）
  await cdp.tap(98, 805); // 切回「发现」
  await sleep(520);
  await cdp.evalJs(`document.querySelector('.bk.is-focus .bk-face')?.click();`);
  await sleep(140);
  const flightMid = await cdp.evalJs(`(() => {
    const g = document.querySelector('.paper-flight-ghost');
    return {
      hasGhost: !!g,
      hasSheen: !!g?.querySelector('.paper-flight-sheen'),
      transform: g?.style.transform || '',
    };
  })()`);
  await sleep(980);
  const flightEnd = await cdp.evalJs(`({
    ghostCleaned: !document.querySelector('.paper-flight-ghost'),
    detailOpen: !!document.querySelector('.detail-page'),
  })`);
  results.paperFlightSlanted = { flightMid, flightEnd };

  // 8.5.7 液态开关水平拖拽切换实测
  await cdp.nav(`${BASE}/#palette`, 900);
  const swBefore = await cdp.evalJs(`document.querySelector('.wk-switch').getAttribute('aria-checked')`);
  const swRect = await cdp.evalJs(
    `(() => { const r = document.querySelector('.wk-switch').getBoundingClientRect(); return { left: r.left, right: r.right, cy: r.top + r.height / 2 }; })()`
  );
  const swX0 = swBefore === 'true' ? swRect.right - 10 : swRect.left + 10;
  const swX1 = swBefore === 'true' ? swRect.left + 8 : swRect.right - 8;
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: swX0,
    y: swRect.cy,
    button: 'left',
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: (swX0 + swX1) / 2,
    y: swRect.cy,
    button: 'left',
  });
  await sleep(30);
  const draggingMid = await cdp.evalJs(`document.querySelector('.wk-switch').classList.contains('is-dragging')`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: swX1, y: swRect.cy, button: 'left' });
  await sleep(30);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: swX1,
    y: swRect.cy,
    button: 'left',
    clickCount: 1,
  });
  await sleep(160);
  const swAfter = await cdp.evalJs(`document.querySelector('.wk-switch').getAttribute('aria-checked')`);
  await cdp.evalJs(`document.querySelector('.wk-switch').click();`);
  await sleep(120);
  const swRestored = await cdp.evalJs(`document.querySelector('.wk-switch').getAttribute('aria-checked')`);
  results.switchDrag = { before: swBefore, draggingMid, after: swAfter, restored: swRestored };

  // 8.6 Dock 按压零横跳、连点防错乱与滑块完整专项回归测试
  await cdp.nav(`${BASE}/`, 1200);
  const dockSlots = [
    { name: 'shelf', x: 162 },
    { name: 'local', x: 223 },
    { name: 'me', x: 284 },
    { name: 'discover', x: 98 },
  ];
  const pressDriftSamples = [];
  for (const slot of dockSlots) {
    const baseLeft = await cdp.evalJs(`document.getElementById('dock').getBoundingClientRect().left`);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: slot.x,
      y: 805,
      button: 'left',
      clickCount: 1,
    });
    await sleep(60);
    const midLeft = await cdp.evalJs(`document.getElementById('dock').getBoundingClientRect().left`);
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: slot.x,
      y: 805,
      button: 'left',
      clickCount: 1,
    });
    await sleep(460);
    const activeAfter = await cdp.evalJs(`window.wkDock?.getState()?.tab`);
    pressDriftSamples.push({
      slot: slot.name,
      driftPx: +Math.abs(midLeft - baseLeft).toFixed(2),
      activeAfter,
    });
  }
  // 快速连点 4 项验证只有目标可见
  await cdp.tap(162, 805);
  await sleep(70);
  await cdp.tap(223, 805);
  await sleep(70);
  await cdp.tap(284, 805);
  await sleep(500);
  const rapidTapResult = await cdp.evalJs(`({
    visibleTabs: ['tabDiscover', 'tabShelf', 'tabLocal', 'tabMe'].filter((id) => !document.getElementById(id).hidden),
    dockTab: window.wkDock?.getState()?.tab,
  })`);
  results.dockNoJumpRegression = {
    maxDriftPx: Math.max(...pressDriftSamples.map((s) => s.driftPx)),
    pressDriftSamples,
    rapidTapResult,
  };

  // 8.7 书架 [⋯] 移出并撤销 + 完整设置体系 4 子页真机交互 + 截图
  // 若默认书架为空，先将前 2 本样本书加入书架以验证 [⋯] 移出与撤销链路
  await cdp.evalJs(`(() => {
    const cur = JSON.parse(localStorage.getItem('wk.shelfIds') || '[]');
    if (!cur.length) {
      const ids = [...document.querySelectorAll('#tabDiscover [data-book-id]')].map((el) => el.dataset.bookId).filter(Boolean);
      const unique = [...new Set(ids)].slice(0, 2);
      if (unique.length) localStorage.setItem('wk.shelfIds', JSON.stringify(unique));
    }
  })()`);
  await cdp.nav(`${BASE}/`, 900);
  await cdp.tap(162, 805);
  await sleep(500);
  await cdp.evalJs(`document.querySelector('#tabShelf .novel-row__more')?.click();`);
  await sleep(320);
  const shelfBeforeCount = await cdp.evalJs(`document.querySelectorAll('#tabShelf .novel-row').length`);
  await cdp.evalJs(`document.getElementById('orgToggleShelfBtn')?.click();`);
  await sleep(220);
  const shelfAfterRemove = await cdp.evalJs(`document.querySelectorAll('#tabShelf .novel-row').length`);
  await cdp.evalJs(`document.querySelector('.toast__undo')?.click();`);
  await sleep(220);
  const shelfAfterUndo = await cdp.evalJs(`document.querySelectorAll('#tabShelf .novel-row').length`);
  results.shelfUndoCheck = { shelfBeforeCount, shelfAfterRemove, shelfAfterUndo };

  await cdp.nav(`${BASE}/#settings`, 700);
  await cdp.shot('settings-hub.png');
  await cdp.evalJs(`document.getElementById('setUsageBtn')?.click();`);
  await sleep(500);
  await cdp.shot('settings-usage.png');
  await cdp.evalJs(`document.getElementById('uLocalModeSwitch')?.click();`);
  await sleep(120);
  const dockReducedCount = await cdp.evalJs(`window.wkDock?.getState()?.visibleTabs?.length`);
  await cdp.evalJs(`document.getElementById('uLocalModeSwitch')?.click();`);
  await sleep(120);
  const dockRestoredCount = await cdp.evalJs(`window.wkDock?.getState()?.visibleTabs?.length`);

  await cdp.nav(`${BASE}/#settings/effects`, 700);
  await cdp.evalJs(`
    const b = document.getElementById('glassBlurRange');
    b.value = '14';
    b.dispatchEvent(new Event('input', { bubbles: true }));
    const o = document.getElementById('glassOpacityRange');
    o.value = '65';
    o.dispatchEvent(new Event('input', { bubbles: true }));
  `);
  await sleep(150);
  const glassVarsChanged = await cdp.evalJs(`({
    blur: getComputedStyle(document.documentElement).getPropertyValue('--glass-blur').trim(),
    opacity: getComputedStyle(document.documentElement).getPropertyValue('--glass-opacity').trim(),
  })`);
  await cdp.shot('settings-effects.png');
  await cdp.evalJs(`document.getElementById('resetGlassBtn')?.click();`);
  await sleep(150);
  await cdp.evalJs(`document.getElementById('goHapticsBtn')?.click();`);
  await sleep(500);
  await cdp.evalJs(`document.querySelector('[data-hpreview="shelf"]')?.click();`);
  await sleep(120);
  const hapticCatCount = await cdp.evalJs(`document.querySelectorAll('.haptic-cat-card').length`);

  await cdp.nav(`${BASE}/#settings/backup`, 700);
  await cdp.evalJs(`document.getElementById('backupCopyBtn')?.click();`);
  await sleep(150);
  await cdp.evalJs(`document.getElementById('backupParseBtn')?.click();`);
  await sleep(150);
  const backupSummaryOk = await cdp.evalJs(`!!document.querySelector('.backup-summary')`);
  await cdp.shot('settings-backup.png');

  results.fullSettingsCheck = {
    dockReducedCount,
    dockRestoredCount,
    glassVarsChanged,
    hapticCatCount,
    backupSummaryOk,
  };
  await cdp.evalJs(`localStorage.removeItem('wk.appPrefs'); localStorage.removeItem('wk.shelfIds');`);

  results.pwaCheck = await (async () => {
    const m = await fetch(`${BASE}/manifest.webmanifest`);
    const mj = m.ok ? await m.json() : null;
    const sw = await fetch(`${BASE}/sw.js`);
    return { manifestOk: m.ok, display: mj?.display, swOk: sw.ok };
  })();

  results.errors = cdp.errors;
  fs.writeFileSync(path.join(SHOTS, 'verify-metrics.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  cdp.close();
})().catch((err) => {
  console.error('VERIFY ERR:', err);
  process.exit(1);
});
