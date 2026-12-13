// 冒煙測試：在 jsdom 裡載入 index.html，用假資料把主要流程跑一遍。
// 不呼叫 Claude、不需要網路。執行：npm install && npm test
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const pageErrors = [];

function boot(storage = {}) {
    // 每次載入各自一個主控台；頁面關閉後才冒出來的錯誤（計時器還在跑）不算
    const state = { closed: false };
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => { if (!state.closed && !/Not implemented|Could not load/.test(e.message)) pageErrors.push(e.message); });
    const dom = new JSDOM(html, {
        url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
        beforeParse(w) {
            w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
            w.scrollTo = () => {};
            w.confirm = () => true;
            // 可以快轉的時鐘：__advance(毫秒)
            w.eval('(function () { const R = Date; let off = 0; class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } } window.Date = D; window.__advance = ms => { off += ms; }; })();');
            for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
        }
    });
    const w = dom.window;
    w.addEventListener('error', e => { if (!state.closed) pageErrors.push(e.message); });
    return { w, run: code => w.eval(code), close: () => { state.closed = true; w.close(); } };
}

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
    if (cond) passed++; else failures.push(`${name}${detail ? ' → ' + detail : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 測試用的假單字
const WORDS = `[
  ['領収書','りょうしゅうしょ','ryoushuusho','收據',['領収書を','お願い','します。']],
  ['お茶','おちゃ','ocha','茶',['お茶を','飲み','ます。']],
  ['袋','ふくろ','fukuro','袋子',['袋は','いり','ません。']],
  ['薬','くすり','kusuri','藥',['薬を','飲み','ます。']],
  ['切符','きっぷ','kippu','車票',['切符を','買い','ます。']],
  ['弁当','べんとう','bentou','便當',['弁当を','食べ','ます。']],
  ['学生','がくせい','gakusei','學生',['私は','学生','です。']]
].map(a => ({ word: a[0], kana: a[1], romaji: a[2], pos: '名詞', mean: a[3], example: a[4].join(''), trans: '例句：' + a[3], distractors: ['錯一', '錯二', '錯三'], rarity: 1, chunks: a[4] }))`;

// 把目前這一輪全部答對（wrongFirst 為 true 時先故意答錯一題）
const AUTOPLAY = `(function autoplay(wrongFirst) {
  let guard = 0, wronged = !wrongFirst; const seen = [];
  while (G.play && !G.play.done && G.play.queue && G.play.queue.length && guard++ < 80) {
    const p = G.play, ch = p.queue[p.pos]; seen.push(ch.type || ch.kind);
    if (ch.kind === 'build') { ch.target.forEach(c => pickTile(ch.tiles.findIndex((t, j) => t === c && !ch.picked.includes(j)))); submitBuild(); }
    else if (ch.kind === 'type') { document.getElementById('type-in').value = ch.w.kana; submitType(); }
    else if (ch.kind === 'speak') { speakResult(ch.w.word); }
    else { let i = ch.options.findIndex(o => o.ok); if (!wronged) { i = ch.options.findIndex(o => !o.ok); wronged = true; } answerOption(i); }
    if (p.mode === 'rush') break;
    if (!document.getElementById('sheet').classList.contains('show')) { seen.push('NO_SHEET'); break; }
    nextChallenge();
  }
  return seen.join(',');
})`;

(async () => {
    // ---------- 1. 全新開始 ----------
    let { w, run, close } = boot();
    check('開店引導出現', !!w.document.getElementById('w-name'));
    run(`finishWelcome(); if (G.tour) endTour(false);`);
    await sleep(30);
    run(`while (G.modalOpen) closeModal();`);
    check('開店後有一間屋台', run(`S.shops.length === 1 && S.shops[0].type === 'yatai'`));
    check('存檔寫入', !!w.localStorage.getItem('shotengai_v1'));

    // ---------- 2. 進貨關卡 ----------
    run(`apiKey = 'sk-ant-test'; G.prefetch.aisatsu = Promise.resolve(cleanWords(${WORDS}).slice(0, 5));`);
    await run(`startStage('aisatsu', 0)`);
    check('進貨載入後進入商品卡', run(`G.play && G.play.mode === 'stage' && G.play.words.length === 5`));
    run(`for (let i = 0; i < 5; i++) nextIntro();`);
    const stageTypes = run(`${AUTOPLAY}(true)`);
    check('進貨答題流程完成', !stageTypes.includes('NO_SHEET') && run(`!G.play`), stageTypes);
    check('進貨後單字進商品帳', run(`dexCount() === 5`));
    check('進貨記錄星數（答錯一題為二星）', run(`S.progress.aisatsu.stars[0] === 2`));
    check('進貨發日圓與食材', run(`S.coins > 300 && S.supplies.rice >= 8`));
    run(`while (G.modalOpen) closeModal();`);

    // ---------- 3. 題型產生 ----------
    run(`cleanWords(${WORDS}).forEach(w => { if (!S.dex[w.word]) S.dex[w.word] = { ...w, street: 'aisatsu', caught: dateStr(), correct: 1, wrong: 0, box: 1, due: addDays(-1) }; }); Object.values(S.dex).forEach(d => d.due = addDays(-1));`);
    const types = run(`typesFor(S.dex['領収書'], wordPool([])).join(',')`);
    for (const t of ['mean', 'listen', 'reverse', 'reading', 'exlisten', 'type', 'sentence']) check(`題型可用：${t}`, types.split(',').includes(t), types);
    check('每種題型都能建立', run(`typesFor(S.dex['領収書'], wordPool([])).every(t => { const c = makeChallenge(S.dex['領収書'], t, wordPool([])); return c && c.kind && c.title; })`));
    check('例句分段不符會被丟掉', run(`!cleanWords([{ word: 'テスト', kana: 'てすと', mean: '測試', example: 'テストです。', chunks: ['x', 'y', 'z'] }])[0].chunks`));

    // ---------- 4. 盤點、五十音、評論家 ----------
    run(`startReview('due')`);
    const rv = run(`${AUTOPLAY}(false)`);
    check('盤點流程完成', !rv.includes('NO_SHEET') && run(`!G.play`), rv);
    check('盤點後熟練度上升', run(`Object.values(S.dex).some(d => d.box >= 2)`));
    run(`while (G.modalOpen) closeModal();`);

    run(`startKana('hiragana')`);
    const kn = run(`${AUTOPLAY}(false)`);
    check('五十音道場完成', !kn.includes('NO_SHEET') && run(`!G.play && S.totals.kana === 10`), kn);
    run(`while (G.modalOpen) closeModal();`);

    run(`S.progress.aisatsu.stars = [3, 3, 3, 3, 3]; startCritic('aisatsu'); renderChallenge();`);
    const cr = run(`${AUTOPLAY}(false)`);
    check('評論家評鑑通過', run(`S.progress.aisatsu.boss === true && S.totals.critics === 1`), cr);
    check('評鑑送空店面並解鎖下一條街', run(`S.lots.length === 1 && streetUnlocked(1)`));
    run(`while (G.modalOpen) closeModal();`);

    run(`startCritic('aisatsu', true); renderChallenge();`);
    const hard = run(`${AUTOPLAY}(false)`);
    check('星級評鑑只出自己作答的題型', hard.split(',').every(t => ['build', 'type', 'sentence', 'speak'].includes(t)), hard);
    check('星級評鑑通過', run(`S.progress.aisatsu.star === true`));
    run(`while (G.modalOpen) closeModal();`);

    // ---------- 5. 接單、陳列配對、叫賣 ----------
    run(`startOrder()`);
    for (let i = 0; i < 40 && run(`!!G.play && G.play.mode === 'order'`); i++) {
        if (run(`G.play.locked`)) { await sleep(950); continue; }
        run(`(function () { const c = G.play.cur; pickOrder(c.shelf.findIndex((x, i) => c.want.includes(x) && !c.got.includes(i))); })()`);
    }
    check('接單五位客人全部接待', run(`!G.play && S.totals.orders === 5`));
    run(`while (G.modalOpen) closeModal();`);

    run(`startMatch()`);
    for (let i = 0; i < 20 && run(`!!G.play && G.play.mode === 'match' && G.play.doneIdx.length < 12`); i++) {
        run(`(function () { const p = G.play; const a = p.cards.findIndex((_, k) => !p.doneIdx.includes(k)); const b = p.cards.findIndex((c, k) => k !== a && c.id === p.cards[a].id); flipMatch(a); flipMatch(b); })()`);
    }
    await sleep(800);
    check('陳列配對完成', run(`!G.play && S.totals.matches === 1`));
    run(`while (G.modalOpen) closeModal();`);

    run(`startRush(); answerOption(G.play.queue[0].options.findIndex(o => o.ok));`);
    await sleep(300);
    run(`endRush()`);
    check('叫賣結算', run(`!G.play && S.best.rush >= 1`));
    run(`while (G.modalOpen) closeModal();`);

    // ---------- 6. 店鋪經營 ----------
    run(`S.coins = 50000; const s = S.shops[0]; window.__s = s;`);
    check('補貨提高新鮮度', run(`(function () { setFresh(__s, 10); useSupply('rice'); return freshness(__s) > 10; })()`));
    check('打掃提高人氣', run(`(function () { S.lastClean = 0; setPop(__s, 10); cleanShop(); return popularity(__s) > 10; })()`));
    check('設備升級', run(`(function () { buyUpgrade(__s.id, 'seat'); return upLv(__s, 'seat') === 1; })()`));
    check('設備第二級要等改裝', run(`(function () { __s.xp = 0; buyUpgrade(__s.id, 'seat'); return upLv(__s, 'seat') === 1; })()`));
    check('派店員', run(`(function () { assignStaff(__s.id, 'aisatsu'); return staffOf(__s) && staffOf(__s).id === 'aisatsu'; })()`));
    check('選店址', run(`(function () { assignLoc(__s.id, 'aisatsu'); return __s.loc === 'aisatsu' && locBonus(__s) > 0; })()`));
    check('上架商品有加成、貨架有上限', run(`(function () { openGoodsPicker(__s.id); [0, 1, 2].forEach(i => toggleGood(__s.id, i)); return shopGoods(__s).length === goodsSlots(__s) && goodsBonus(__s) >= 0; })()`));
    check('空店面開張', run(`(function () { S.lots[0].progress = S.lots[0].need; const id = S.lots[0].id; openLot(id); confirmLot(id); return S.shops.length === 2 && S.lots.length === 0; })()`));
    check('改裝到最終階段後可選路線', run(`(function () { __s.xp = 3000; setBranch(__s.id, 'shinise'); return __s.branch === 'shinise' && tierIndex(__s) === 2; })()`));
    check('暖簾分け', run(`(function () { __s.xp = 4400; doNoren(__s.id); return __s.noren === 1 && levelInfo(__s).lv === 1; })()`));
    check('營業額可收款', run(`(function () { S.lastCollect = Date.now() - 5 * 3.6e6; const c = S.coins; collectIncome(); return S.coins > c; })()`));
    check('單店每小時營業額在合理範圍', run(`S.shops.every(s => shopIncome(s) > 5 && shopIncome(s) < 1500)`), String(run(`S.shops.map(s => Math.round(shopIncome(s))).join('/')`)));
    check('店主技能', run(`(function () { S.totals.correct = 300; save(); const p = skillPoints(); learnSkill('hint'); return p > 0 && sk('hint') === 1; })()`));
    check('每日任務與本週目標可領', run(`(function () { ensureDaily(); S.daily.correct = 20; const c = S.coins; claimQuest('correct'); wk().orders = 25; claimWeekly('orders'); return S.coins > c + 400; })()`));
    await sleep(30);
    run(`while (G.modalOpen) closeModal();`);

    // ---------- 7. 各分頁與彈窗都畫得出來 ----------
    for (const tab of ['home', 'map', 'dex', 'chat', 'me']) {
        run(`switchTab('${tab}')`);
        check(`分頁可顯示：${tab}`, w.document.getElementById('tab-' + tab).innerHTML.length > 200);
    }
    check('五十音表', run(`(function () { G.dexView = 'kana'; switchTab('dex'); return document.querySelectorAll('.kana-cell:not(.empty)').length > 100; })()`));
    for (const fn of ['openShop()', 'openRestock()', 'openKana()', 'openSkills()', 'resetData()', 'openKeyModal()', `openShopInfo(S.shops[0].id)`, `openStaffPicker(S.shops[0].id)`, `openLocPicker(S.shops[0].id)`, `openGoodsPicker(S.shops[0].id)`]) {
        run(`${fn}`);
        check(`彈窗可顯示：${fn}`, !!w.document.querySelector('.modal'));
        run(`while (G.modalOpen) closeModal();`);
    }
    check('新手教學每一步都找得到目標', run(`(function () { startTour(); let ok = true; for (let i = 0; i < TOUR.length; i++) { G.tour.i = i; showTourStep(); if (!document.querySelector(TOUR[i].sel)) ok = false; } endTour(false); return ok; })()`));

    // ---------- 8. 設定 ----------
    check('羅馬拼音：N5 自動顯示、N3 不顯示', run(`(function () { S.romaji = 'auto'; S.level = 'N5'; const a = showRomaji(); S.level = 'N3'; const b = showRomaji(); S.level = 'N5'; return a && !b; })()`));
    check('風格會寫進出題提示', run(`(function () { S.style = 'biz'; const a = vocabPrompt(STREETS[0], []).includes('Style focus'); S.style = 'general'; return a && !vocabPrompt(STREETS[0], []).includes('Style focus'); })()`));
    check('離線時擋下進貨', await run(`(async function () { Object.defineProperty(navigator, 'onLine', { get: () => false, configurable: true }); await startStage('aisatsu', 1); const blocked = !G.play; delete navigator.onLine; return blocked; })()`));
    run(`save()`);
    const saved = w.localStorage.getItem('shotengai_v1');
    close();

    // ---------- 9. 重新載入存檔 ----------
    ({ w, run, close } = boot({ shotengai_v1: saved }));
    await sleep(30);
    check('重新載入後存檔完整', run(`S.shops.length === 2 && dexCount() === 7 && S.progress.aisatsu.star === true`));
    check('重新載入不再出現開店引導', !w.document.getElementById('w-name'));
    close();

    // ---------- 10. 舊版存檔相容 ----------
    ({ w, run, close } = boot({ shotengai_v1: JSON.stringify({ v: 1, level: 'N4', coins: 900, shops: [{ id: 's1', type: 'ramen', name: '舊店', xp: 120, fresh: 50, freshAt: Date.now(), pop: 50, popAt: Date.now(), bond: 10 }], active: 's1', dex: {}, progress: {} }) }));
    await sleep(30);
    run(`while (G.modalOpen) closeModal(); switchTab('home'); switchTab('me'); openShopInfo('s1');`);
    check('最早期的存檔可以直接開啟', run(`S.shops[0].name === '舊店' && S.level === 'N4'`) && !!w.document.querySelector('.modal'));
    close();

    // ---------- 11. 舊版 LinguaMax 進度轉移 ----------
    ({ w, run, close } = boot({ linguamax_user: JSON.stringify({ xp: 500, wordsLearned: ['ねこ', 'いぬ'], streak: 3 }) }));
    check('LinguaMax 經驗值轉成日圓、單字列入排除', run(`S.coins === 800 && S.legacy.length === 2`));
    close();

    // ---------- 12. 新玩家：逐步解鎖與新手教學 ----------
    ({ w, run, close } = boot());
    run(`finishWelcome();`);
    check('新玩家的新手教學每一步都找得到目標', run(`(function () { let ok = !!G.tour; for (let i = 0; i < TOUR.length; i++) { G.tour.i = i; showTourStep(); if (!document.querySelector(TOUR[i].sel)) ok = false; } endTour(false); return ok; })()`));
    await sleep(30);
    run(`while (G.modalOpen) closeModal();`);
    check('剛開店時進階功能還沒開放', run(`!has('open') && !has('goods') && !has('staff') && !document.getElementById('home-open')`));
    check('店鋪頁一開始只有概況和經營', run(`(function () { openShopInfo(S.shops[0].id); const n = document.querySelectorAll('.modal .chip').length; closeModal(); return n === 2; })()`));
    run(`S.totals.stages = 1; cleanWords(${WORDS}).forEach(w => { S.dex[w.word] = { ...w, street: 'aisatsu', box: 1, due: addDays(3) }; }); save();`);
    await sleep(30);
    check('達成條件後跳出解鎖說明', run(`G.modalOpen && document.querySelector('.modal').textContent.includes('新功能開放')`));
    run(`while (G.modalOpen) closeModal(); switchTab('home');`);
    check('解鎖後首頁出現今日營業、店鋪頁多了貨架', run(`(function () { const a = !!document.getElementById('home-open'); openShopInfo(S.shops[0].id, 'goods'); const b = document.querySelectorAll('.modal .chip').length === 3; closeModal(); return a && b && has('open') && has('goods'); })()`));
    check('舊存檔不會補跳解鎖說明', run(`(function () { S.seen = null; S.totals.critics = 2; checkUnlocks(); return has('staff') && G.modalQueue.length === 0; })()`));

    // ---------- 13. 假名標註 ----------
    check('單字假名標註：整個漢字', run(`wordRuby('領収書', 'りょうしゅうしょ') === '<ruby>領収書<rt>りょうしゅうしょ</rt></ruby>'`));
    check('單字假名標註：前後相同的假名不重複', run(`wordRuby('お茶', 'おちゃ') === 'お<ruby>茶<rt>ちゃ</rt></ruby>' && wordRuby('食べる', 'たべる') === '<ruby>食<rt>た</rt></ruby>べる'`));
    check('純假名的字不加標註', run(`wordRuby('ありがとう', 'ありがとう') === 'ありがとう'`));
    check('句子假名標註要和原句一致才採用', run(`validRuby('お名前[なまえ]は何[なん]ですか。', 'お名前は何ですか。') && !validRuby('お名前[なまえ]です。', 'お名前は何ですか。') && rubyText('何[なん]ですか').includes('<rt>なん</rt>')`));

    // ---------- 14. 口說跟讀 ----------
    w.SpeechRecognition = function () { this.start = () => {}; this.stop = () => {}; };
    check('支援語音辨識時會出口說題', run(`canSpeak() && typesFor(S.dex['領収書'], wordPool([])).includes('speak')`));
    check('口說比對：漢字、假名、些微誤差都算對', run(`speakMatch('領収書', S.dex['領収書']) && speakMatch('りょうしゅうしょ', S.dex['領収書']) && speakMatch('りょうしゅしょ', S.dex['領収書']) && !speakMatch('おちゃ', S.dex['領収書'])`));
    check('口說題：唸錯留在原題、唸對過關、可以換題', run(`(function () {
        Object.values(S.dex).forEach(d => d.due = addDays(-1)); startReview('due'); const p = G.play;
        p.queue[0] = withSay(makeChallenge(S.dex['領収書'], 'speak', p.pool)); renderChallenge();
        speakResult('ぜんぜんちがう'); const stay = !p.locked && p.queue[0].tries === 1;
        skipSpeak(); const swapped = p.queue[0].kind === 'choice';
        p.queue[0] = withSay(makeChallenge(S.dex['領収書'], 'speak', p.pool)); renderChallenge();
        speakResult('領収書'); const ok = p.locked && document.getElementById('sheet').classList.contains('good');
        closePlay(); return stay && swapped && ok; })()`));
    check('關掉口說題後不再出現', run(`(function () { S.speakOn = false; const r = !typesFor(S.dex['領収書'], wordPool([])).includes('speak'); S.speakOn = true; return r; })()`));

    // ---------- 15. 街景地圖、學習紀錄、外觀 ----------
    check('地圖是街景：五間店加一個評鑑席', run(`(function () { switchTab('map'); return document.querySelectorAll('#map-street .stall').length === 5 && document.querySelectorAll('#map-street .critic-seat').length === 1 && !document.querySelector('.node'); })()`));
    check('學習紀錄會累計並顯示', run(`(function () { histAdd('c', 12); histAdd('n', 5); switchTab('me'); const t = S.hist[dateStr()]; return t.c >= 12 && t.n >= 5 && document.querySelectorAll('.heatmap .heat').length === 84; })()`));
    check('外觀可切換成深色', run(`(function () { S.theme = 'dark'; applyTheme(); const d = document.documentElement.dataset.theme === 'dark'; S.theme = 'light'; applyTheme(); return d && document.documentElement.dataset.theme === 'light'; })()`));

    // ---------- 16. 雲端備份（GitHub API 以假資料代替） ----------
    const cloud = await run(`(async function () {
        const calls = []; let stored = null;
        const realFetch = window.fetch;
        window.fetch = async (url, opts = {}) => {
            calls.push((opts.method || 'GET') + ' ' + String(url).replace('https://api.github.com', ''));
            const json = body => ({ ok: true, status: 200, json: async () => body });
            if (/\\/gists\\?per_page/.test(url)) return json(stored ? [{ id: 'g1', files: { [GH_FILE]: {} } }] : []);
            if (opts.method === 'POST') { stored = JSON.parse(opts.body).files[GH_FILE].content; return json({ id: 'g1' }); }
            if (opts.method === 'PATCH') { stored = JSON.parse(opts.body).files[GH_FILE].content; return json({ id: 'g1' }); }
            return json({ files: { [GH_FILE]: { content: stored } } });
        };
        localStorage.setItem(GH_TOKEN, 'ghp_test');
        await cloudUpload(true); await cloudUpload(true);
        const saved = JSON.parse(stored);
        await cloudDownload();
        const modal = document.querySelector('.modal')?.textContent || '';
        closeModal(); window.fetch = realFetch;
        localStorage.removeItem(GH_TOKEN); localStorage.removeItem(GH_GIST); localStorage.removeItem(GH_AT);
        return { calls: calls.join(' | '), shops: saved.shops.length, hasKey: stored.includes('sk-ant'), modal: modal.includes('雲端備份') };
    })()`);
    check('雲端備份：第一次建立、第二次更新', /POST \/gists/.test(cloud.calls) && /PATCH \/gists\/g1/.test(cloud.calls), cloud.calls);
    check('雲端備份內容正確且不含 API Key', cloud.shops === 1 && !cloud.hasKey);
    check('下載前會先比較雲端與本機進度', cloud.modal);

    // ---------- 17. 會話任務（Claude 以假資料代替） ----------
    const mission = await run(`(async function () {
        const real = callClaudeJSON, realC = callClaude;
        callClaudeJSON = async () => ({ goals: ['點一碗拉麵', '要求加麵', '說要結帳'] });
        apiKey = 'sk-ant-test';
        startChat(1); await new Promise(r => setTimeout(r, 30));
        const c = G.chat, loaded = c.goals && c.goals.length === 3, inPrompt = missionLine(c).includes('點一碗拉麵');
        let n = 0; const coins = S.coins;
        callClaude = async () => { n++; const d = { reply: 'はい。', kana: 'はい。', chinese: '好的。', score: 90, feedback: '很好', corrections: [], done: n === 1 ? [true, false, false] : [true, true, true] }; return { text: JSON.stringify(d), content: [{ type: 'text', text: JSON.stringify(d) }] }; };
        switchTab('chat');
        document.getElementById('chat-in').value = 'ラーメンをください'; await sendChat();
        const first = c.goals.filter(g => g.done).length;
        document.getElementById('chat-in').value = 'かえだまをおねがいします'; await sendChat();
        const all = c.goals.every(g => g.done) && c.missionDone;
        callClaudeJSON = real; callClaude = realC; endChat();
        return { loaded, inPrompt, first, all, gained: S.coins - coins, missions: S.totals.missions };
    })()`);
    check('會話任務：載入三個目標並寫進提示', mission.loaded && mission.inPrompt);
    check('會話任務：逐步達成並發獎勵', mission.first === 1 && mission.all && mission.missions === 1 && mission.gained >= 540, JSON.stringify(mission));
    close();

    // ---------- 18. 時間：連續天數、跨日跨週、數值下降、離線營業額 ----------
    ({ w, run, close } = boot());
    run(`finishWelcome(); if (G.tour) endTour(false);`);
    await sleep(30);
    run(`while (G.modalOpen) closeModal(); cleanWords(${WORDS}).forEach(w => { S.dex[w.word] = { ...w, street: 'aisatsu', box: 1, correct: 1, wrong: 0, due: addDays(0) }; }); window.__DAY = 864e5;`);
    const one = `(function () { startReview('due'); const p = G.play; if (!p) return false; p.queue = [withSay(makeChallenge(p.queue[0].w, 'mean', p.pool))]; renderChallenge(); answerOption(p.queue[0].options.findIndex(o => o.ok)); nextChallenge(); while (G.modalOpen) closeModal(); return true; })()`;
    run(one);
    check('今天第一次答題：連續 1 天', run(`S.streak === 1 && S.lastActive === dateStr()`));
    run(`__advance(__DAY); ensureDaily(); Object.values(S.dex).forEach(d => d.due = addDays(0));`); run(one);
    check('隔天再答：連續 2 天', run(`S.streak === 2`));
    check('跨日後每日任務歸零重算', run(`S.daily.date === dateStr() && S.daily.correct === 1`));
    run(`__advance(3 * __DAY); ensureDaily();`);
    check('中斷三天：連續天數歸零', run(`S.streak === 0`));
    run(`Object.values(S.dex).forEach(d => d.due = addDays(0));`); run(one);
    check('中斷後再答：從 1 天重新算', run(`S.streak === 1`));
    check('到期的單字答對：熟練度 +1，下次複習排到之後', run(`Object.values(S.dex).some(d => d.box >= 2 && d.due === addDays(SRS_DAYS[d.box]))`));
    check('新鮮度每小時 -2、人氣每小時 -3', run(`(function () { const s = S.shops[0]; setFresh(s, 80); setPop(s, 70); __advance(10 * 3.6e6); return freshness(s) === 60 && popularity(s) === 40; })()`), String(run(`freshness(S.shops[0]) + '/' + popularity(S.shops[0])`)));
    check('離開很久：新鮮度與人氣不會低於 0', run(`(function () { __advance(30 * __DAY); const s = S.shops[0]; return freshness(s) === 0 && popularity(s) === 0; })()`));
    check('離線營業額最多累積 8 小時', run(`(function () { const s = S.shops[0]; setFresh(s, 100); setPop(s, 100); S.lastCollect = Date.now() - 3 * 3.6e6; const a = pendingIncome(); S.lastCollect = Date.now() - 8 * 3.6e6; const b = pendingIncome(); S.lastCollect = Date.now() - 50 * 3.6e6; const c = pendingIncome(); return a > 0 && b > a && b === c; })()`));
    check('本週目標跨週重置', run(`(function () { wk().correct = 99; const id = wk().id; __advance(8 * __DAY); const w2 = wk(); return w2.id !== id && w2.correct === 0; })()`));
    check('每日開店獎勵一天只發一次', run(`(function () { ensureDaily(); S.daily.login = false; const c = S.coins; checkLogin(); const a = S.coins - c; checkLogin(); return a >= 70 && S.coins - c === a; })()`));
    await sleep(20); run(`while (G.modalOpen) closeModal();`);
    check('今天已答過題再重開：開店獎勵沿用目前的連續天數', run(`(function () { S.lastActive = dateStr(); S.streak = 5; S.daily.login = false; S.ach = ACHIEVEMENTS.map(a => a.id); const c = S.coins; checkLogin(); return S.coins - c === 50 + 5 * 20; })()`));
    await sleep(20); run(`while (G.modalOpen) closeModal();`);
    check('App 在背景過夜後回到前景：自動換日並發獎勵', run(`(function () { S.daily.login = true; const c = S.coins; __advance(__DAY); Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); return S.daily.date === dateStr() && S.coins > c; })()`));
    await sleep(20); run(`while (G.modalOpen) closeModal();`);

    // ---------- 19. 這一輪找到並修好的問題（回歸測試） ----------
    check('還沒到期的單字拿來練習：不會把複習往後推', run(`(function () { Object.values(S.dex).forEach(d => { d.box = 2; d.due = addDays(5); }); startReview(); const p = G.play; p.queue = [withSay(makeChallenge(p.queue[0].w, 'mean', p.pool))]; const d = S.dex[p.queue[0].w.word]; renderChallenge(); answerOption(p.queue[0].options.findIndex(o => o.ok)); nextChallenge(); while (G.modalOpen) closeModal(); return d.box === 2 && d.due === addDays(5); })()`));
    check('叫賣答錯不會重置熟練度', run(`(function () { Object.values(S.dex).forEach(d => d.box = 4); startRush(); const p = G.play, ch = p.queue[0], d = ch.w && S.dex[ch.w.word]; answerOption(ch.options.findIndex(o => !o.ok)); endRush(); while (G.modalOpen) closeModal(); return !d || d.box === 4; })()`));
    check('評鑑開場畫面按數字鍵不會盲答', run(`(function () { S.progress.aisatsu = { stars: [3, 3, 3, 3, 3], boss: false }; startCritic('aisatsu'); const p = G.play, h = p.hearts; document.dispatchEvent(new KeyboardEvent('keydown', { key: '1' })); const ok = !p.locked && p.hearts === h && p.pos === 0; closePlay(); return ok; })()`));
    check('商品卡第二張按 Enter 是前進不是後退', run(`(function () { G.play = makeRun('stage', { street: STREETS[0], idx: 0, words: Object.values(S.dex).slice(0, 4), intro: 1, pool: wordPool([]) }); openPlay(); renderIntro(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); const r = G.play.intro === 2; closePlay(); return r; })()`));
    check('按住 Enter 不放不會連續觸發', run(`(function () { G.play = makeRun('stage', { street: STREETS[0], idx: 0, words: Object.values(S.dex).slice(0, 4), intro: 0, pool: wordPool([]) }); openPlay(); renderIntro(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true })); const r = G.play.intro === 0; closePlay(); return r; })()`));
    check('「再來一次」會等其他彈窗關掉才開始', run(`(function () { startKana('hiragana'); const p = G.play; p.queue = [p.queue[0]]; renderChallenge(); answerOption(p.queue[0].options.findIndex(o => o.ok)); G.modalQueue.push(() => showModal('<p id="pending">等待中的彈窗</p>')); nextChallenge(); document.querySelector('.modal .btn.white').click(); const waiting = !G.play && !!document.getElementById('pending'); closeModal(); const started = !!G.play && G.play.mode === 'kana'; closePlay(); return waiting && started; })()`));
    const chatFix = await run(`(async function () {
        const realC = callClaude, realJ = callClaudeJSON; apiKey = 'sk-ant-test';
        let resolveGoals; callClaudeJSON = () => new Promise(r => { resolveGoals = () => r({ goals: ['一', '二', '三'] }); });
        callClaude = async () => { const d = { reply: 'はい。', chinese: '好', score: 80, teaching: { meaning: 'x', expressions: [null, { japanese: 'これ' }] } }; return { text: JSON.stringify(d), content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: JSON.stringify(d) }] }; };
        switchTab('chat'); startChat(0);
        document.getElementById('chat-in').value = '打到一半';
        resolveGoals(); await new Promise(r => setTimeout(r, 20));
        const kept = document.getElementById('chat-in').value === '打到一半';
        document.getElementById('chat-in').value = 'これをください'; await sendChat();
        const c = G.chat, last = c.history[c.history.length - 1];
        const r = { kept, textOnly: typeof last.content === 'string', cleared: document.getElementById('chat-in').value === '', teach: c.msgs[c.msgs.length - 1].teaching.expressions.length === 1, msgs: c.msgs.length };
        callClaude = realC; callClaudeJSON = realJ; endChat(); return r;
    })()`);
    check('會話：任務載入時不會清掉正在打的字', chatFix.kept);
    check('會話：歷史只存文字、送出後清空輸入框、壞掉的教學內容不會讓訊息消失', chatFix.textOnly && chatFix.cleared && chatFix.teach && chatFix.msgs === 3, JSON.stringify(chatFix));
    check('句子拼音補齊：試過沒成功的不再重問', await run(`(async function () { const realJ = callClaudeJSON; let calls = 0; callClaudeJSON = async () => { calls++; return { items: [] }; }; Object.values(S.dex).forEach(d => { delete d.chunkRomaji; delete d.romajiTried; }); S.romaji = 'on'; await backfillRomaji(); await backfillRomaji(); callClaudeJSON = realJ; return calls === 1; })()`));
    close();

    // 壞掉或被動過手腳的存檔：讀得進來、不出錯、內容不會被當成 HTML 執行
    const evil = { v: 1, level: 'N5', coins: '<img src=x onerror="window.__xss=1">', streak: 'abc',
        shops: [{ id: `x');window.__xss=1;//`, type: '<b>', name: '<img src=x onerror=window.__xss=1>', xp: 'NaN', fresh: 999, pop: -5, bond: null, noren: 99, up: { seat: 50 }, loc: 'nowhere', branch: 'evil', goods: ['不存在', 3] }, null, 'x'],
        active: 'ghost', lots: [{ id: '"><img src=x onerror=window.__xss=1>', progress: 'x', need: 0 }], staff: { aisatsu: 'ghost', nowhere: 'x' },
        dex: { a: { word: '字<b>', kana: null, mean: '<img src=x onerror=window.__xss=1>', box: -3, due: 'tomorrow', distractors: 'no', chunks: ['a'] }, b: { word: 5 }, c: null },
        progress: { aisatsu: { stars: 'x', boss: false, star: true }, evil: { stars: [9, 9] } }, supplies: { rice: -4, hack: 9 }, totals: { correct: 'many' }, daily: null, skills: { hint: 99 }, hist: { bad: 1 }, ach: ['nope'], bgs: ['evil'], bg: 'evil' };
    ({ w, run, close } = boot({ shotengai_v1: JSON.stringify(evil) }));
    await sleep(30);
    run(`while (G.modalOpen) closeModal(); for (const t of ['home', 'map', 'dex', 'chat', 'me']) switchTab(t); openShopInfo(S.shops[0].id, 'manage'); closeModal(); openShop(); closeModal(); G.dexView = 'words'; switchTab('dex'); openWord(0); closeModal(); switchTab('home');`);
    check('壞存檔：數值都整理成正常範圍', run(`(function () { const s = S.shops[0], d = Object.values(S.dex)[0]; return S.shops.length === 1 && Number.isInteger(S.coins) && S.coins < 1000 && S.streak === 0 && /^[A-Za-z0-9_-]+$/.test(s.id) && s.type === 'yatai' && s.xp === 0 && s.fresh === 100 && s.pop === 0 && s.noren === 5 && s.up.seat === 3 && !s.loc && !s.branch && S.active === s.id && Object.keys(S.staff).length === 0 && d.box === 0 && /^\\d{4}-/.test(d.due) && S.progress.aisatsu.stars.length === 5 && !S.progress.aisatsu.star && !S.progress.evil && Number.isInteger(S.supplies.rice) && S.supplies.rice >= 0 && S.supplies.rice <= 1 && !('hack' in S.supplies) && S.skills.hint === 3 && S.bg === 'sunny' && S.ach.length === 0; })()`), JSON.stringify(run(`(function () { const s = S.shops[0], d = Object.values(S.dex)[0]; return { coins: S.coins, streak: S.streak, type: s.type, xp: s.xp, fresh: s.fresh, pop: s.pop, noren: s.noren, up: s.up, loc: s.loc, branch: s.branch, active: S.active === s.id, staff: S.staff, box: d && d.box, due: d && d.due, prog: S.progress, sup: S.supplies, skills: S.skills, bg: S.bg, ach: S.ach }; })()`)));
    await sleep(60);
    check('壞存檔：夾帶的 HTML 沒有被執行', run(`!window.__xss && !document.querySelector('#app img[src="x"], #modal-root img[src="x"]')`));
    close();
    const swText = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
    check('service worker 不快取 GitHub 與 Claude 的回應', /NEVER_CACHE = \[[^\]]*api\.github\.com[^\]]*\]/.test(swText) && /CDN_HOSTS\.includes\(url\.hostname\)/.test(swText));

    check('頁面沒有丟出錯誤', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    console.log(`通過 ${passed} 項，失敗 ${failures.length} 項`);
    if (failures.length) { failures.forEach(f => console.log('  ✗ ' + f)); process.exit(1); }
})().catch(e => { console.error('測試本身出錯：', e); process.exit(1); });
