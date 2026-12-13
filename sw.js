// 商店街物語 LinguaMachi - Service Worker
// 讓 App 可以安裝到手機，並在沒有網路時也能開啟（盤點、接單、陳列配對、五十音、叫賣不需要 API）
// 改了 SHELL 或 OPTIONAL 清單時把 VERSION 加一，舊快取會自動清掉
const VERSION = 'shotengai-v4';
const SHELL = ['./', './index.html', './tailwind.css', './manifest.webmanifest'];
// 圖示與美術：有就預先快取，缺檔不影響安裝
const OPTIONAL = [
    './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png', './icons/favicon-64.png',
    ...['yatai', 'konbini', 'ramen', 'cafe', 'sushi', 'drug', 'ekiben', 'ryokan'].flatMap(t => [1, 2, 3].map(n => `./art/shop_${t}_${n}.webp`)),
    ...['aisatsu', 'kazu', 'konbini', 'gurume', 'eki', 'kaimono', 'yado', 'kusuri', 'kurashi', 'kisetsu', 'tomodachi', 'izakaya', 'kuukou', 'asobi', 'bijinesu', 'kinkyuu'].map(id => `./art/critic_${id}.webp`)
];
// 立體圖示（icons/fe/*.webp）：這份清單由圖示資料夾的檔名產生
const FE = "1st_place_medal a_button_blood_type abacus adhesive_bandage airplane alarm_clock alien_monster artist_palette backhand_index_pointing_right_default balance_scale bank baseball basket beach_with_umbrella bear beer_mug bell bellhop_bell bento_box bicycle billed_cap bird birthday_cake blossom blue_book boar books briefcase broccoli broom bubbles bug bullseye bust_in_silhouette butterfly calendar candy card_index_dividers carp_streamer castle cat cat_face chair check_mark_button cherry_blossom chestnut christmas_tree cityscape clapper_board classical_building clinking_beer_mugs closed_book cloud clown_face coin collision compass convenience_store counterclockwise_arrows_button crab crescent_moon crocodile cross_mark crossed_swords crown crying_face cut_of_meat dagger dango deciduous_tree department_store derelict_house dizzy dolphin doughnut down_arrow dragon dragon_face dress droplet eagle ear_default egg evergreen_tree eyes face_savoring_food face_with_spiral_eyes fallen_leaf fire fireworks fish flamingo flexed_biceps_default fork_and_knife four_leaf_clover fox framed_picture gear gem_stone ghost glasses glowing_star graduation_cap green_book green_heart green_square growing_heart hatching_chick headphone herb high_voltage hospital hot_beverage hot_springs hotel house house_with_garden houses hundred_points ice input_numbers jack-o-lantern japanese_castle japanese_here_button joker key knocked-out_face lab_coat lady_beetle leaf_fluttering_in_wind ledger light_bulb lion lizard locked lollipop luggage magnifying_glass_tilted_left map_of_japan maple_leaf meat_on_bone megaphone memo microbe microphone microscope mobile_phone money_bag mountain mouse_face mushroom musical_note necktie newspaper notebook notebook_with_decorative_cover octopus oncoming_fist_default open_book orange_book owl package palm_tree parrot party_popper paw_prints peacock pencil penguin persevering_face person_bowing_default person_getting_haircut_default person_lifting_weights_default pill placard pleading_face police_car_light postbox puzzle_piece rabbit rabbit_face raccoon rainbow raised_back_of_hand_default red_apple red_heart red_paper_lantern red_question_mark repeat_button revolving_hearts ribbon rice_ball ringed_planet robot rock round_pushpin sauropod scarf seedling shark shaved_ice sheaf_of_rice shield shopping_bags shopping_cart shortcake smiling_face_with_smiling_eyes snail snow-capped_mountain snowflake snowman_without_snow sparkles speaker_high_volume speaking_head speech_balloon spider_web spiral_calendar spiral_shell sports_medal spouting_whale squid star station steaming_bowl stopwatch straight_ruler sunglasses sushi sweat_droplets t-rex t-shirt taxi telephone_receiver tennis thought_balloon ticket tokyo_tower top_hat tornado train triangular_flag triangular_ruler trophy tulip turtle two_hearts umbrella umbrella_on_ground unicorn unlocked up_arrow video_game volcano warning wastebasket waving_hand_default white_heart white_large_square wind_chime wolf world_map wrapped_gift wrench yen_banknote zzz".split(' ').map(n => `./icons/fe/${n}.webp`);
// 第一次安裝就先抓好的外部資源（字型樣式、彩帶特效），之後離線也能正常顯示
const CDN = [
    'https://fonts.googleapis.com/css2?family=Nunito:wght@600;700;800;900&family=Noto+Sans+TC:wght@500;700;900&family=Noto+Sans+JP:wght@500;700;900&display=swap',
    'https://cdn.jsdelivr.net/npm/canvas-confetti@1.6.0/dist/confetti.browser.min.js'
];
const RUNTIME = `${VERSION}-runtime`;
const NEVER_CACHE = ['api.anthropic.com', 'api.github.com', 'gist.githubusercontent.com'];
// 只有這些外部網域的靜態資源會被快取；其他跨網域請求一律直接走網路
const CDN_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net'];

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const c = await caches.open(VERSION);
        await c.addAll(SHELL);
        await Promise.allSettled([...OPTIONAL, ...FE].map(u => c.add(u)));
        const rt = await caches.open(RUNTIME);
        await Promise.allSettled(CDN.map(u => fetch(u, { mode: 'no-cors' }).then(res => rt.put(u, res))));
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => !k.startsWith(VERSION)).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (NEVER_CACHE.includes(url.hostname)) return;

    // 自己網域的圖片（插圖、圖示）很少變動：先用快取，沒有才抓網路
    if (url.origin === self.location.origin && /\/(art|icons)\//.test(url.pathname)) {
        event.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); } return res; })));
        return;
    }
    // 自己的頁面：先抓網路（拿到最新版），失敗再用快取
    if (url.origin === self.location.origin) {
        event.respondWith(
            fetch(req)
                .then(res => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); } return res; })
                .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error())))
        );
        return;
    }

    if (!CDN_HOSTS.includes(url.hostname)) return;

    // CDN（字型、彩帶特效）：先用快取，背景再更新
    event.respondWith(
        caches.open(RUNTIME).then(cache => cache.match(req).then(hit => {
            const net = fetch(req).then(res => {
                if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
                return res;
            }).catch(() => hit || Response.error());
            return hit || net;
        }))
    );
});
