// 근본서버 런처 설정. 서버가 바뀌면 이 파일만 고친다.
module.exports = {
    serverName: '근본서버',
    // TODO: 근본서버용 GitHub 저장소를 만들면 이름 수정 (manifest.json, patch.txt, mods 해시를 여기서 받음)
    githubRepo: 'mygus3377/GeunbonServer',
    // TODO: 모드팩 zip 구글 드라이브 ID (manifest.json 의 gdrive_file_id 가 우선)
    gdriveFallbackId: '',
    dataFolder: '.geunbon_launcher',      // %APPDATA% 아래 설치 폴더
    mcVersion: '1.21.1',
    neoforgeVersion: '21.1.265',
    javaMajor: 21,
    protocol: 767,                         // 1.21.1 서버 핑 프로토콜
    mainModPrefix: 'geunbon',              // 우리 모드 jar 이름 앞부분 (구버전 정리용)
    userAgent: 'mygus3377/GeunbonLauncher',
    // 리소스팩: 아래 순서대로 위에 덮임. modrinth 는 원본에서 직접 받음(재배포 금지 팩 대응)
    // 추가 모드·셰이더팩: Modrinth 원본에서 받음. 테스트 후 문제 없으면 version 으로 고정할 것
    extras: [
        // (12-05) Lost Cities 뺌 — 자체 월드 생성(docs/26)으로 교체. 아래 removeMods 로 이미 깔린 것도 지움
        { modrinth: 'tacz-1.21.1', version: '62q6mB5Q', dir: 'mods', loader: 'neoforge', prefix: 'tacz', deps: true },          // 총기 (비공식 1.21.1 이식판) — docs/16_총기.md
        { modrinth: 'BCzBuhJ5', version: 'B9xnlDrC', dir: 'mods', loader: 'neoforge', prefix: 'Immersive Vehicles' },   // 운전되는 차 (코어) — docs/14_차량_폐차.md
        { modrinth: 'C7TiPPJz', version: 'f4rn8RAt', dir: 'mods', loader: 'neoforge', prefix: 'MTS Official Pack' },  // 공식 차량 팩 (ARR → 원본에서 직접 받음)
        { modrinth: 'iris', dir: 'mods', loader: 'neoforge', prefix: 'iris-neoforge', deps: true },          // Sodium 자동 동반
        // (11-20) complementary-reimagined 셰이더팩 뺌 — 자체 셰이더(GeunbonShaders)로 결정
        { modrinth: 'brewin-and-chewin', version: 'MbcR48Ou', dir: 'mods', loader: 'neoforge', prefix: 'BrewinAndChewin', deps: true },        // 술·치즈 (FD 애드온)
        { modrinth: 'rustic-delight', version: 'sAaG4pSA', dir: 'mods', loader: 'neoforge', prefix: 'rusticdelight', deps: true },            // 커피·면·피망 (FD 애드온) — 설정 configs/rusticdelight-common.toml
        { modrinth: 'modernfix', version: 'bxqTIGhS', dir: 'mods', loader: 'neoforge', prefix: 'modernfix', deps: true },                     // 성능 (서버·클라)
        { modrinth: 'ferrite-core', version: 'x7kQWVju', dir: 'mods', loader: 'neoforge', prefix: 'ferritecore', deps: true },                // 메모리 (서버·클라)
        { modrinth: 'lithium', version: 'DDUrRVCA', dir: 'mods', loader: 'neoforge', prefix: 'lithium', deps: true },                         // 서버 틱 (서버·클라)
        { modrinth: 'spark', version: 'v5qtqRQi', dir: 'mods', loader: 'neoforge', prefix: 'spark', deps: true },                             // 렉 측정
        { modrinth: 'sound-physics-remastered', version: 'FzWntP3D', dir: 'mods', loader: 'neoforge', prefix: 'sound-physics-remastered', deps: true },   // 클라 전용 (메아리·막힘) — 1.21.1은 beta 판
        // (12-05) entityculling 뺌 — 상자·침대(블록 엔티티)가 투명하게 안 그려지는 문제. 아래 removeMods 로 이미 깔린 것도 지움
        { modrinth: 'naturalist', version: '9Yn8ig4c', dir: 'mods', loader: 'neoforge', prefix: 'naturalist' },                              // (12-05) 야생 동물 47종 — 좀비 동물은 자체 제작 (docs/27)
        { modrinth: 'immediatelyfast', dir: 'mods', loader: 'neoforge', prefix: 'ImmediatelyFast', deps: true },         // 클라 전용
        { modrinth: 'dynamic-fps', dir: 'mods', loader: 'neoforge', prefix: 'dynamic-fps', deps: true },                 // (12-13) 클라 전용 — 창을 안 볼 때 FPS 낮춤 (CPU·GPU·발열)
        { modrinth: 'clumps', version: 'jo7lDoK4', dir: 'mods', loader: 'neoforge', prefix: 'Clumps', deps: true },                           // (12-13) 경험치 구슬 합치기 (좀비 잡을 때 엔티티 수 줄임, 서버만 필요)
        { modrinth: 'chunky', version: 'LuFhm4eU', dir: 'mods', loader: 'neoforge', prefix: 'Chunky', deps: true }                            // (12-13) 땅 미리 생성 (/chunky) — 서버 열기 전 시작 도시 둘레를 미리 만들어 두기
    ],
    // 빼기로 한 모드: mods/ 에서 이 이름으로 시작하는 jar 를 지움 (extras 에서 빼도 이미 받은 파일은 남으므로)
    removeMods: ['entityculling', 'lostcities'],
    // 저장소 configs/ 아래에서 받아 게임 config/ 에 덮어쓸 파일
    configFiles: ['rusticdelight-common.toml'],
    resourcePacks: [
        { modrinth: 'patrix-32x', prefix: 'Patrix' },
        { modrinth: 'patrix-ctm-compatibility-override', prefix: 'Patrix_32x_CTMOverride' }   // CTM 없는 NeoForge에서 "ENABLE CONNECT TEXTURE" 자리 텍스처를 진짜 텍스처로 (Patrix 위에 깔림)
        // TODO: 근본서버 블록 덧씌우기 팩 { url, sha1, filename, prefix: 'geunbon_' }
    ]
};
