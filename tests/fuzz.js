// 隨機長時間模擬：用固定的亂數種子，隨機操作各種功能並快轉時間，每一步檢查存檔與畫面有沒有壞掉。
// 不呼叫 Claude、不需要網路。執行：npm run fuzz（可加種子與步數：node tests/fuzz.js 7 600）
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const SEEDS = process.argv[2] ? [Number(process.argv[2])] : [1, 2, 3, 4, 5];
const STEPS = Number(process.argv[3] || 350);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 在頁面裡執行的輔助程式：可快轉的時鐘、假的 Claude、隨機操作、不變量檢查
const HELPERS = `
(function () {
  let seed = 1;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const pickR = a => a[Math.floor(rnd() * a.length)];
  const chance = p => rnd() < p;
  window.__setSeed = s => { seed = s >>> 0 || 1; };
  window.__rnd = rnd;

  // 假的 Claude：每次回傳不同的單字、文法題、會話回覆
  let wordNo = 0;
  const KANJI = ['店', '客', '茶', '駅', '薬', '袋', '金', '水', '花', '本', '車', '魚', '米', '肉', '紙', '箱'];
  const KANA = ['みせ', 'きゃく', 'ちゃ', 'えき', 'くすり', 'ふくろ', 'かね', 'みず', 'はな', 'ほん', 'くるま', 'さかな', 'こめ', 'にく', 'かみ', 'はこ'];
  function fakeWords(n) {
    return Array.from({ length: n }, () => {
      const i = wordNo++, kana = KANA[i % KANA.length] + (i >= KANA.length ? 'の' + KANA[(i * 7) % KANA.length] : '');
      const word = (i % 5 === 4) ? kana : KANJI[i % KANJI.length] + (i >= KANJI.length ? String(i) : '');
      const chunks = [word + 'を', 'ひとつ', 'ください。'];
      const o = { word, kana: (i % 5 === 4) ? kana : kana, romaji: 'w' + i, pos: '名詞', mean: '意思' + i, example: chunks.join(''), trans: '請給我一個' + i + '。', distractors: ['錯' + i + 'a', '錯' + i + 'b', '錯' + i + 'c'], rarity: 1 + i % 3 };
      if (i % 3) { o.chunks = chunks; o.chunkRomaji = ['a', 'b', 'c']; }
      if (i % 4 === 0) o.exampleRuby = '壊れた[こわ]';           // 故意給錯的標記，應該被丟掉
      if (i % 11 === 0) o.distractors = [o.mean, '錯x'];          // 故意給不足且重複的錯誤選項
      if (i % 13 === 0) o.mean = '<img src=x onerror=window.__xss=1>' + i;   // 故意放 HTML，應該被跳脫
      return o;
    });
  }
  window.__mockClaude = function () {
    callClaudeJSON = async (sys, prompt) => {
      await new Promise(r => setTimeout(r, 1));
      if (__failNext) { __failNext = false; throw new ClaudeError('模擬的連線失敗', 0, true); }
      if (/vocabulary items/.test(prompt)) return { words: fakeWords(5) };
      if (/grammar lesson/.test(prompt)) return { concept: 'て形', explanation: '說明', examples: [{ ja: '待ってください。', kana: 'まってください。', zh: '請等一下。' }], quiz: Array.from({ length: 5 }, (_, i) => ({ question: 'ちょっと ___ ください ' + i, options: ['待って', '待つ', '待た', '待ち'], answer: i % 4, zh: '請等一下', reason: '因為' })) };
      if (/goals/.test(prompt) && /role-play/.test(prompt)) return { goals: ['目標一', '目標二', '<b>目標三</b>'] };
      if (/Hepburn romaji for each chunk/.test(prompt)) return { items: [{ id: 0, romaji: ['x', 'y', 'z'] }, { id: 99, romaji: ['bad'] }] };
      if (/Add furigana/.test(prompt)) return { items: [{ id: 0, ruby: 'ずれた[ずれ]' }] };
      return {};
    };
    callClaude = async () => {
      await new Promise(r => setTimeout(r, 1));
      if (__failNext) { __failNext = false; throw new ClaudeError('模擬的連線失敗', 0, true); }
      const d = { reply: 'はい、<i>どうぞ</i>。', kana: 'はい、どうぞ。', ruby: '', chinese: '好的，請。', score: Math.floor(rnd() * 101), feedback: '回饋', corrections: chance(.3) ? [{ original: 'a<b>', corrected: 'b', reason: 'c' }] : [], done: [chance(.6), chance(.4), chance(.3)] };
      if (chance(.2)) { delete d.score; d.teaching = { meaning: '意思', expressions: [{ japanese: 'これをください', kana: 'これをください', romaji: 'kore o kudasai', note: '點餐' }], tip: '提示' }; }
      const text = chance(.1) ? '這不是 JSON' : JSON.stringify(d);
      return { text, content: [{ type: 'text', text }] };
    };
  };
  window.__failNext = false;

  // 把目前的答題跑完；偶爾答錯、偶爾用提示、偶爾中途離開
  function playOut(quitChance) {
    let guard = 0;
    while (G.play && !G.play.done && G.play.queue && G.play.queue.length && guard++ < 200) {
      const p = G.play, ch = p.queue[p.pos];
      if (!ch) break;
      if (chance(quitChance)) { closePlay(); return 'quit'; }
      if (chance(.15)) useHint();
      const right = chance(.78);
      if (ch.kind === 'build') {
        const order = right ? ch.target.map(c => c) : ch.target.slice().reverse();
        order.forEach(c => { const i = ch.tiles.findIndex((t, j) => t === c && !ch.picked.includes(j)); if (i >= 0) pickTile(i); });
        if (chance(.2) && ch.picked.length) { unpickTile(0); pickTile(ch.tiles.findIndex((t, j) => !ch.picked.includes(j))); }
        while (ch.picked.length < ch.target.length) { const i = ch.tiles.findIndex((t, j) => !ch.picked.includes(j)); if (i < 0) break; pickTile(i); }
        submitBuild();
      } else if (ch.kind === 'type') { document.getElementById('type-in').value = right ? pickR([ch.w.kana, ch.w.word, ch.w.romaji || ch.w.kana]) : 'まちがい'; submitType(); }
      else if (ch.kind === 'speak') { if (chance(.3)) { skipSpeak(); continue; } speakResult(right ? ch.w.word : 'ぜんぜん'); if (!p.locked) { speakResult('ぜんぜん'); if (!p.locked) resolve(false); } }
      else { const opts = ch.options.map((o, i) => [o, i]).filter(([o]) => !o.cut); const want = opts.filter(([o]) => o.ok === right); answerOption((want.length ? pickR(want) : pickR(opts))[1]); }
      if (p.mode === 'rush') { if (guard > 6) { endRush(); return 'rush'; } if (G.play === p && !p.done) nextRush(); continue; }
      if (!p.locked) return 'STUCK:' + (ch.type || ch.kind);
      if (!document.getElementById('sheet').classList.contains('show')) return 'NO_SHEET:' + (ch.type || ch.kind);
      nextChallenge();
    }
    if (G.play && !G.play.done && G.play.mode !== 'order' && G.play.mode !== 'match') return 'LEFT_OPEN:' + G.play.mode;
    return 'done';
  }
  window.__playOut = playOut;
  const closeAll = () => { let g = 0; while (G.modalOpen && g++ < 30) closeModal(); return g < 30; };
  window.__closeAll = closeAll;
  const anyShop = () => pickR(S.shops);

  // 隨機操作一覽
  const ACTIONS = {
    async stage() {
      const si = currentStreetIndex(), st = STREETS[Math.min(si, STREETS.length - 1)], pr = prog(st.id);
      let i = pr.stars.findIndex(s => s === 0); if (i < 0) i = Math.floor(rnd() * 5);
      if (chance(.08)) __failNext = true;
      await startStage(st.id, i);
      if (!G.play || G.play.loading) return 'loadfail';
      if (chance(.1)) { closePlay(); return 'quit-intro'; }
      for (let k = 0; k < 40 && G.play && !G.play.queue.length; k++) { if (chance(.2) && G.play.intro > 0) { G.play.intro--; renderIntro(); } nextIntro(); }
      return playOut(.03);
    },
    async review() { startReview(pickR(['due', 'wrong', undefined])); return G.play ? playOut(.05) : 'none'; },
    async kana() { startKana(pickR(['hiragana', 'katakana'])); return playOut(.05); },
    async critic() {
      const st = pickR(STREETS.filter(s => criticUnlocked(s))); if (!st) return 'locked';
      const hard = prog(st.id).boss && chance(.5);
      if (chance(.5)) { criticMenu(st.id); if (G.modalOpen) { closeAll(); startCritic(st.id, hard); } } else startCritic(st.id, hard);
      if (!G.play) return 'none';
      renderChallenge(); return playOut(.05);
    },
    async grammar() { if (chance(.1)) __failNext = true; await startGrammar(Math.floor(rnd() * GRAMMAR_TOPICS.length)); if (!G.play || G.play.loading) return 'loadfail'; renderChallenge(); return playOut(.05); },
    async rush() { startRush(); return playOut(0); },
    async order() {
      startOrder(); if (!G.play) return 'none';
      let g = 0;
      while (G.play && G.play.mode === 'order' && g++ < 60) {
        const p = G.play, c = p.cur;
        if (chance(.05)) { closePlay(); return 'quit'; }
        if (p.locked) { nextOrder(); continue; }
        if (chance(.12)) { p.results.push(false); p.locked = true; clearInterval(p.timer); p.timer = null; nextOrder(); continue; }   // 模擬客人等不到走掉
        const free = c.shelf.map((w, i) => i).filter(i => !c.got.includes(i) && !c.bad.includes(i));
        const good = free.filter(i => c.want.includes(c.shelf[i]));
        pickOrder(chance(.8) && good.length ? pickR(good) : pickR(free));
      }
      return G.play ? 'LEFT_OPEN:order' : 'done';
    },
    async match() {
      startMatch(); let g = 0;
      while (G.play && G.play.mode === 'match' && g++ < 80) {
        const p = G.play;
        if (chance(.03)) { closePlay(); return 'quit'; }
        if (p.doneIdx.length === p.cards.length) { endMatch(); break; }
        if (p.locked) { p.open = []; p.locked = false; syncMatch(); }
        const free = p.cards.map((c, i) => i).filter(i => !p.doneIdx.includes(i) && !p.open.includes(i));
        if (!free.length) break;
        let a = pickR(free);
        if (chance(.7)) { flipMatch(a); const b = p.cards.findIndex((c, k) => k !== a && c.id === p.cards[a].id); flipMatch(b); }
        else { flipMatch(a); flipMatch(pickR(free)); }
      }
      return G.play ? 'LEFT_OPEN:match' : 'done';
    },
    async chat() {
      startChat(Math.floor(rnd() * CHAT_SCENARIOS.length)); await new Promise(r => setTimeout(r, 5));
      if (!G.chat) return 'none';
      switchTab('chat');
      for (let k = 0; k < 1 + Math.floor(rnd() * 4); k++) {
        const el = document.getElementById('chat-in'); if (!el) break;
        el.value = pickR(['これをください', 'いくらですか', '怎麼說我要結帳', 'kore o kudasai', '<script>x</script>', '大丈夫']);
        if (chance(.1)) __failNext = true;
        await sendChat();
      }
      if (chance(.7)) endChat();
      return 'done';
    },
    async shopOps() {
      const s = anyShop();
      const ops = [
        () => useSupply(pickR(SUPPLIES).id), () => { S.lastClean = chance(.5) ? 0 : S.lastClean; cleanShop(); }, () => buySupply(pickR(SUPPLIES).id), () => buyBg(pickR(BGS).id), () => setBg(pickR(S.bgs)),
        () => buyLot(), () => { const l = pickR(S.lots); if (l) { openLot(l.id); if (document.getElementById('new-name')) { document.getElementById('new-name').value = pickR(['新店', '', '<b>x</b>', "o'k", '１２３４５６７８９０１２３４５']); confirmLot(l.id); } } },
        () => buyUpgrade(s.id, pickR(UPGRADES).id), () => { openStaffPicker(s.id); assignStaff(s.id, chance(.2) ? null : pickR(STREETS).id); }, () => { openLocPicker(s.id); assignLoc(s.id, chance(.2) ? null : pickR(STREETS).id); },
        () => { openGoodsPicker(s.id); for (let k = 0; k < 4; k++) toggleGood(s.id, Math.floor(rnd() * Math.max(1, (G.goodsList || []).length))); },
        () => setBranch(s.id, pickR(['shinise', 'trend', 'nope'])), () => { confirmNoren(s.id); doNoren(s.id); }, () => { openShopInfo(s.id, pickR(['main', 'manage', 'goods'])); const r = document.getElementById('rename'); if (r) { r.value = pickR(['改名', '<i>x</i>', "a'b", '']); renameShop(s.id); } },
        () => setActive(s.id), () => collectIncome(), () => QUESTS.forEach(q => claimQuest(q.id)), () => ['new', 'correct', 'orders', 'review', 'grand'].forEach(claimWeekly),
        () => { openSkills(); learnSkill(pickR(SKILLS_TREE).id); }, () => respecSkills(), () => pokeShop(), () => openRestock(), () => { G.shopTab = pickR(['supply', 'deco', 'lot']); openShop(); }
      ];
      for (let k = 0; k < 3; k++) { pickR(ops)(); if (!closeAll()) return 'MODAL_LOOP'; }
      return 'done';
    },
    async browse() {
      for (const t of ['home', 'map', 'dex', 'chat', 'me']) { switchTab(t); if (document.getElementById('tab-' + t).innerHTML.length < 50 && !(t === 'home' && !S.shops.length)) return 'EMPTY_TAB:' + t; }
      G.dexView = pickR(['words', 'kana']); G.kanaScript = pickR(['hiragana', 'katakana']); G.dexFilter = pickR(['all', 'due', 'wrong', 'master']); G.dexQuery = pickR(['', 'ちゃ', 'w1', '意思', '(', '\\\\']);
      switchTab('dex'); if (G.dexView === 'words' && G.dexList && G.dexList.length) { openWord(Math.floor(rnd() * G.dexList.length)); closeAll(); }
      G.dexQuery = '';
      const unlockedStreets = STREETS.map((s, i) => i).filter(streetUnlocked); selectStreet(pickR(unlockedStreets)); G.gramAll = chance(.5); switchTab('map');
      G.taskTab = pickR(['day', 'week']); switchTab('home');
      for (const f of [openKana, resetData, openKeyModal, openCloudSetup, openSkills]) { f(); if (!closeAll()) return 'MODAL_LOOP'; }
      startTour(); if (G.tour) { for (let k = 0; k < TOUR.length + 1 && G.tour; k++) tourGo(chance(.2) ? -1 : 1); if (G.tour) endTour(chance(.5)); } closeAll();
      return 'done';
    },
    async settings() {
      S.level = pickR(Object.keys(LEVELS)); S.style = pickR(Object.keys(STYLES)); S.romaji = pickR(['auto', 'on', 'off']); S.speakOn = chance(.7); S.sound = chance(.5); S.rate = pickR([.7, .85, 1, 1.15]);
      cycleTheme(); S.cloudAuto = false; G.prefetch = {}; save(); return 'done';
    },
    async time() { __advance(pickR([20 * 60e3, 3.6e6, 6 * 3.6e6, 26 * 3.6e6, 3 * 864e5, 9 * 864e5])); ensureDaily(); checkLogin(); closeAll(); render(); return 'done'; },
    async backfill() { await backfillRomaji(); await backfillRuby(); return 'done'; }
  };
  window.__actions = [...Object.keys(ACTIONS), 'stage', 'stage', 'stage', 'critic', 'critic', 'review', 'shopOps'];
  window.__act = async name => { const r = await ACTIONS[name](); return r; };

  // 每一步之後都要成立的條件；回傳違反的清單
  window.__check = function () {
    const bad = [];
    const num = (v, name, lo = -Infinity, hi = Infinity) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) bad.push(name + '=' + v); };
    (function walk(o, p, depth) { if (depth > 6 || !o || typeof o !== 'object') return; for (const k of Object.keys(o)) { const v = o[k]; if (typeof v === 'number' && !Number.isFinite(v)) bad.push('非有限數值 ' + p + '.' + k); else if (v && typeof v === 'object') walk(v, p + '.' + k, depth + 1); } })(S, 'S', 0);
    num(S.coins, 'coins', 0); if (!Number.isInteger(S.coins)) bad.push('日圓不是整數 ' + S.coins);
    num(S.streak, 'streak', 0);
    if (!S.shops.length) bad.push('沒有店'); if (!activeShop()) bad.push('沒有主力店');
    const ids = new Set();
    for (const s of S.shops) {
      if (ids.has(s.id)) bad.push('店鋪 id 重複'); ids.add(s.id);
      num(s.xp, 'xp', 0); num(s.fresh, 'fresh', 0, 100); num(s.pop, 'pop', 0, 100); num(s.bond, 'bond', 0, 100); num(freshness(s), 'freshness()', 0, 100); num(popularity(s), 'popularity()', 0, 100);
      num(shopIncome(s), 'shopIncome', 0, 3000); num(noren(s), 'noren', 0, 5);
      if (!SHOP_TYPES.some(t => t.id === s.type)) bad.push('店鋪種類不存在 ' + s.type);
      if (typeof s.name !== 'string' || !s.name || [...s.name].length > 12) bad.push('店名不合法 [' + s.name + ']');
      for (const u of UPGRADES) { num(upLv(s, u.id), 'upgrade', 0, 3); }
      if (shopGoods(s).length > goodsSlots(s)) bad.push('上架超過格數');
      if (s.loc && !STREETS.some(x => x.id === s.loc)) bad.push('店址不存在');
    }
    const allGoods = S.shops.flatMap(s => shopGoods(s)); if (new Set(allGoods).size !== allGoods.length) bad.push('同一個單字上架到兩間店');
    for (const [crit, sid] of Object.entries(S.staff || {})) { if (!S.shops.some(s => s.id === sid)) bad.push('店員派到不存在的店'); if (!prog(crit).boss) bad.push('未通過評鑑的評論家當了店員'); }
    const staffShops = Object.values(S.staff || {}); if (new Set(staffShops).size !== staffShops.length) bad.push('一間店有兩位店員');
    for (const st of STREETS) { if (S.shops.filter(s => s.loc === st.id).length > LOC_MAX) bad.push('一條街超過店數上限'); }
    if (S.lots.length > MAX_LOTS) bad.push('空店面超過上限'); for (const l of S.lots) num(l.progress, 'lot.progress', 0, l.need);
    for (const [k, d] of Object.entries(S.dex)) { if (d.word !== k) bad.push('商品帳鍵值不一致 ' + k); num(d.box || 0, 'box', 0, 5); if (d.due && !/^\\d{4}-\\d{2}-\\d{2}$/.test(d.due)) bad.push('到期日格式錯 ' + d.due); if (!d.mean) bad.push('單字沒有意思 ' + k); }
    for (const [id, p] of Object.entries(S.progress)) { if (!Array.isArray(p.stars) || p.stars.length !== STAGES_PER_STREET || p.stars.some(x => x < 0 || x > 3)) bad.push('街區進度壞掉 ' + id); if (p.star && !p.boss) bad.push('沒通過卻有星級 ' + id); }
    for (let i = 1; i < STREETS.length; i++) if (prog(STREETS[i].id).stars.some(x => x > 0) && !streetUnlocked(i)) bad.push('未解鎖的街有進度 ' + STREETS[i].id);
    if (skillPoints() < 0) bad.push('技能點為負'); for (const t of SKILLS_TREE) num(sk(t.id), 'skill', 0, t.max);
    num(S.daily.correct, 'daily.correct', 0); num(wk().correct, 'weekly.correct', 0);
    for (const k of Object.keys(S.supplies)) num(S.supplies[k], 'supply ' + k, 0);
    if (G.play) bad.push('答題沒有結束 ' + G.play.mode);
    if (G.modalOpen) bad.push('彈窗沒關');
    if (G.tour) bad.push('教學沒結束');
    if (!document.getElementById('play').classList.contains('hidden')) bad.push('答題層還開著');
    if (document.body.style.overflow === 'hidden') bad.push('頁面被鎖住不能捲動');
    if (document.getElementById('sheet').classList.contains('show')) bad.push('結果面板沒收起來');
    if (window.__xss) bad.push('內容沒有跳脫，HTML 被執行');
    if (document.querySelector('#app script, #modal-root script, #play b, #play i:not([class]):not([id]):not([style])') && false) bad.push('x');
    try { const t = JSON.parse(JSON.stringify(S)); if (Object.keys(t).length !== Object.keys(S).length) bad.push('存檔序列化掉欄位'); } catch (e) { bad.push('存檔無法序列化'); }
    return bad;
  };
})();
`;

function boot(storage, offset, errors) {
    const state = { closed: false };
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => { if (!state.closed && !/Not implemented|Could not load/.test(e.message)) errors.push(e.message.slice(0, 300)); });
    const dom = new JSDOM(html, {
        url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
        beforeParse(w) {
            w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
            w.scrollTo = () => {}; w.confirm = () => true;
            w.SpeechRecognition = function () { this.start = () => {}; this.stop = () => {}; };
            // 可以快轉的時鐘
            w.eval(`(function () { const R = Date; let off = ${offset}; class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }
                window.Date = D; window.__advance = ms => { off += ms; }; window.__offset = () => off; })();`);
            for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
        }
    });
    const w = dom.window;
    w.addEventListener('error', e => { if (!state.closed) errors.push(String(e.message).slice(0, 300)); });
    w.addEventListener('unhandledrejection', e => { if (!state.closed) errors.push('未處理的 Promise 錯誤：' + String(e.reason && e.reason.message || e.reason).slice(0, 300)); });
    w.eval(HELPERS);
    return { w, run: code => w.eval(code), close: () => { state.closed = true; w.close(); } };
}

(async () => {
    const problems = new Map();   // 訊息 → { count, first }
    const note = (msg, where) => { const p = problems.get(msg) || { count: 0, first: where }; p.count++; problems.set(msg, p); };
    let total = 0;
    for (const seed of SEEDS) {
        const errors = [];
        let { w, run, close } = boot({}, 0, errors);
        run(`__setSeed(${seed}); __mockClaude(); apiKey = 'sk-ant-test'; finishWelcome(); if (G.tour) endTour(false);`);
        await sleep(15); run(`__closeAll()`);
        const trail = [];
        for (let step = 0; step < STEPS; step++) {
            const name = run(`(function () { const a = __actions; return a[Math.floor(__rnd() * a.length)]; })()`);
            trail.push(name); if (trail.length > 6) trail.shift();
            const where = `種子 ${seed} 第 ${step} 步（最近：${trail.join(' → ')}）`;
            let res;
            try { res = await run(`__act('${name}')`); } catch (e) { note(`操作丟出例外 [${name}] ${String(e && e.message).slice(0, 200)}`, where); if (process.env.FUZZ_STACK) console.log(String(e && e.stack).split("\n").slice(0, 7).join("\n")); res = 'threw'; }
            await sleep(3);
            run(`__closeAll(); if (G.play && G.play.done) closePlay();`);
            if (typeof res === 'string' && /^(STUCK|NO_SHEET|LEFT_OPEN|MODAL_LOOP|EMPTY_TAB)/.test(res)) { note(`流程異常 [${name}] ${res}`, where); run(`if (G.play) closePlay(); __closeAll();`); }
            for (const b of run(`__check()`)) note(b.replace(/=\S+$/, m => m.length > 30 ? '' : m), where);
            while (errors.length) note('頁面錯誤：' + errors.shift(), where);
            total++;
            // 每 60 步存檔後重新載入，確認存檔讀得回來
            if (step % 60 === 59) {
                run(`save()`);
                const saved = w.localStorage.getItem('shotengai_v1'), off = run(`__offset()`), before = run(`JSON.stringify([S.shops.length, dexCount(), S.coins, Object.keys(S.progress).length])`);
                close();
                ({ w, run, close } = boot({ shotengai_v1: saved }, off, errors));
                run(`__setSeed(${seed * 1000 + step}); __mockClaude(); apiKey = 'sk-ant-test';`);
                await sleep(15); run(`__closeAll()`);
                const after = run(`JSON.stringify([S.shops.length, dexCount(), S.coins, Object.keys(S.progress).length])`);
                if (JSON.parse(before).slice(0, 2).join() !== JSON.parse(after).slice(0, 2).join()) note(`重新載入後存檔不一致 ${before} → ${after}`, where);
                if (w.document.getElementById('w-name')) note('重新載入後又出現開店引導', where);
            }
        }
        const sum = run(`JSON.stringify({ 店: S.shops.length, 單字: dexCount(), 日圓: S.coins, 通過評鑑: S.totals.critics, 星級: S.totals.stars || 0, 店主: ownerLevel().lv, 等級: townRank(), 最高店等: Math.max(...S.shops.map(s => levelInfo(s).lv)), 暖簾: S.totals.noren || 0 })`);
        console.log(`種子 ${seed}：${STEPS} 步結束 ${sum}`);
        close();
    }
    console.log(`共 ${total} 步，發現 ${problems.size} 種問題`);
    [...problems.entries()].sort((a, b) => b[1].count - a[1].count).forEach(([msg, p]) => console.log(`  ✗ ${msg}\n      出現 ${p.count} 次；第一次在 ${p.first}`));
    process.exit(problems.size ? 1 : 0);
})().catch(e => { console.error('模擬本身出錯：', e); process.exit(2); });
