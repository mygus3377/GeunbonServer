const { app, BrowserWindow, ipcMain, shell, session, Tray, Menu, nativeImage, safeStorage } = require('electron');

// ---- 12-17 런처 설정 (시작 프로그램 · 창 닫을 때 · 게임 켤 때) ----
const SETTINGS_DEFAULT = { startup: false, startMin: false, onClose: 'exit', onLaunch: 'minimize', keepLogin: true };
function settingsPath() { return path.join(app.getPath('userData'), 'launcher_settings.json'); }
function loadSettings() { try { return { ...SETTINGS_DEFAULT, ...JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) }; } catch (e) { return { ...SETTINGS_DEFAULT }; } }
// [session] 12-26: 로그인 정보를 윈도우 계정으로 암호화해 저장 (파일만 가져가면 다른 PC에서 못 엶). 암호화가 안 되는 PC는 예전처럼 저장
function writeSession(file, profile) {
    const json = JSON.stringify(profile);
    let out = json;
    try { if (safeStorage.isEncryptionAvailable()) out = JSON.stringify({ v: 2, enc: safeStorage.encryptString(json).toString('base64') }); }
    catch (e) { console.warn('[Auth Session] 암호화 실패, 그대로 저장:', e.message); }
    fs.writeFileSync(file, out, 'utf8');
}
/** 못 읽거나 못 풀면 null. 예전(암호화 안 된) 파일은 읽고 바로 암호화해 다시 씀 */
function readSession(file) {
    try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (d && d.enc) return JSON.parse(safeStorage.decryptString(Buffer.from(d.enc, 'base64')));
        if (d && d.access_token) writeSession(file, d);
        return d;
    } catch (e) { console.warn('[Auth Session] 저장된 로그인을 못 읽음:', e.message); return null; }
}
// [/session]
function saveSettings(s) { try { fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2), 'utf8'); } catch (e) { console.warn('[Settings] save failed', e.message); } }
function applyLoginItem(s) {
    if (!app.isPackaged) return;   // 개발 실행(npm start)은 시작 프로그램에 안 넣음
    try { app.setLoginItemSettings({ openAtLogin: !!s.startup, args: s.startMin ? ['--minimized'] : [] }); } catch (e) { console.warn('[Settings] login item', e.message); }
}
let settings = null, tray = null, quitting = false;
function ensureTray() {
    if (tray) return tray;
    try {
        tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 }));
        tray.setToolTip('근본서버 런처');
        tray.setContextMenu(Menu.buildFromTemplate([
            { label: '런처 열기', click: () => showWindow() },
            { type: 'separator' },
            { label: '런처 끄기', click: () => { quitting = true; app.quit(); } }
        ]));
        tray.on('double-click', () => showWindow());
    } catch (e) { console.warn('[Tray]', e.message); }
    return tray;
}
function showWindow() { if (!mainWindow) return; mainWindow.show(); if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
function hideToTray() { if (!mainWindow) return; ensureTray(); mainWindow.hide(); }
const path = require('path');
const os = require('os');
const fs = require('fs');

// 🛡️ WebContents 안전 랩핑 (Object has been destroyed 오류 차단)
app.on('web-contents-created', (event, contents) => {
    const originalSend = contents.send;
    contents.send = function(...args) {
        if (!contents.isDestroyed()) {
            try {
                originalSend.apply(contents, args);
            } catch (err) {
                console.warn("[Safe IPC] Blocked sending message to a destroyed window:", err.message);
            }
        }
    };
});

const { Client } = require('minecraft-launcher-core');
const msmc = require('msmc');
const DEMO_MSG = '이 마이크로소프트 계정에는 마인크래프트 자바 에디션이 없습니다 (체험판으로만 켜져서 서버에 못 들어갑니다).\n'
    + '· 자바 에디션을 산 계정인지 확인해 주세요 (minecraft.net → 프로필).\n'
    + '· Xbox Game Pass 라면 공식 Minecraft 런처를 한 번 켜서 프로필(닉네임)을 만들어야 합니다.\n'
    + '· 다른 계정이면 로그아웃 후 맞는 계정으로 다시 로그인하세요.';
const axios = require('axios');
const config = require('./config');
const { ensureResourcePacks } = require('./resourcepacks');
const { ensureExtras, initIris, ensureConfigs, removeMods, shaderState, setShader } = require('./extras');
const { selfUpdate } = require('./self_update');
const { calculateHash, downloadGdriveZip, extractZip, syncModsFromGithub, backupUserData, listBackups, restoreBackup } = require('./github_sync');

let mainWindow;
const launcher = new Client();

// GitHub API 는 비로그인 시 시간당 60회 제한 → 확인한 커밋 주소를 2분간 재사용
let rawBaseCache = { at: 0, url: null };
async function getGithubRawBase() {
    if (rawBaseCache.url && Date.now() - rawBaseCache.at < 120000) return rawBaseCache.url;
    const url = await fetchGithubRawBase();
    if (!url.endsWith('/main')) rawBaseCache = { at: Date.now(), url };
    return url;
}

async function fetchGithubRawBase() {
    try {
        const res = await axios.get(`https://api.github.com/repos/${config.githubRepo}/commits/main`, {
            headers: {
                'User-Agent': config.userAgent,
                'Cache-Control': 'no-cache',
                'Pragma': 'no-cache'
            },
            timeout: 5000
        });
        if (res.data && res.data.sha) {
            const sha = res.data.sha;
            console.log(`[GitHub Sync] Successfully resolved latest commit SHA: ${sha}`);
            return `https://raw.githubusercontent.com/${config.githubRepo}/${sha}`;
        }
    } catch (err) {
        console.warn(`[GitHub Sync] Failed to fetch latest commit SHA, falling back to main branch: ${err.message}`);
    }
    return `https://raw.githubusercontent.com/${config.githubRepo}/main`;
}

// 마인크래프트가 설치되고 동기화될 전용 루트 경로 (%APPDATA%/config.dataFolder)
const minecraftDir = path.join(os.homedir(), 'AppData', 'Roaming', config.dataFolder);
const localModsPath = path.join(minecraftDir, 'mods');

// 자바 받을 곳. 위에서부터 시도하고, 막히면 다음 곳으로 (12-25: Adoptium API 가 403 을 돌려줘 새로 까는 사람이 못 들어옴)
const JAVA_SOURCES = [
    { name: 'Temurin (GitHub)', url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.5%2B11/OpenJDK21U-jre_x64_windows_hotspot_21.0.5_11.zip' },
    { name: 'Azul Zulu', url: 'https://cdn.azul.com/zulu/bin/zulu21.54.201-ca-jre21.0.13.1-win_x64.zip' },
    { name: 'Microsoft', url: 'https://aka.ms/download-jdk/microsoft-jdk-21-windows-x64.zip' },
    { name: 'Adoptium', url: `https://api.adoptium.net/v3/binary/latest/${config.javaMajor}/ga/windows/x64/jre/hotspot/normal/eclipse` }
];

async function downloadJavaZip(url, zipPath, onPercent) {
    const ctrl = new AbortController();
    let stall;
    const alive = () => { clearTimeout(stall); stall = setTimeout(() => ctrl.abort(), 30000); };   // 30초 동안 한 조각도 안 오면 포기
    alive();
    try {
        const res = await axios({ method: 'get', url, responseType: 'stream', signal: ctrl.signal, headers: { 'User-Agent': config.userAgent } });
        const total = Number(res.headers['content-length']) || 0;
        let got = 0;
        res.data.on('data', chunk => { got += chunk.length; alive(); if (total) onPercent(Math.round(got / total * 100)); });
        await require('stream/promises').pipeline(res.data, fs.createWriteStream(zipPath), { signal: ctrl.signal });
        if (total && got !== total) throw new Error(`받다가 끊김 (${got}/${total})`);
        if (got < 20 * 1024 * 1024) throw new Error(`파일이 너무 작음 (${got})`);
    } catch (err) {
        if (ctrl.signal.aborted) throw new Error('응답 없음 (30초)');
        throw err;
    } finally {
        clearTimeout(stall);
    }
}

/** 포터블 자바를 받아 풀고 java.exe 경로를 돌려준다. 모든 곳이 실패하면 이유를 모아 던진다 */
async function installPortableJava(zipPath, jreDirectory, status) {
    const fails = [];
    for (const src of JAVA_SOURCES) {
        try {
            console.log(`[Java Config] Downloading JRE from ${src.name}: ${src.url}`);
            await downloadJavaZip(src.url, zipPath, pct => status(`[자바 구성] 포터블 자바 JRE 21 다운로드 중... (${pct}%)`, 12));
            status('[자바 구성] 포터블 자바 환경 압축 해제 중...', 14);
            extractZip(zipPath, jreDirectory);
            const java = findJavaExecutable(jreDirectory);
            if (!java) throw new Error('압축 안에 java.exe 가 없음');
            return java;
        } catch (err) {
            console.warn(`[Java Config] ${src.name} failed: ${err.message}`);
            fails.push(`${src.name}: ${err.message}`);
        } finally {
            try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (e) { /* 다음 시도 때 덮어씀 */ }
        }
    }
    throw new Error(fails.join(' / '));
}

function findJavaExecutable(rootDir) {
    if (!fs.existsSync(rootDir)) {
        return null;
    }
    const pending = [rootDir];
    while (pending.length > 0) {
        const current = pending.pop();
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch (err) {
            continue;
        }
        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                pending.push(fullPath);
                continue;
            }
            if (entry.isFile() && entry.name.toLowerCase() === 'java.exe' && path.basename(current).toLowerCase() === 'bin') {
                return fullPath;
            }
        }
    }
    return null;
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1000,
        height: 620,
        resizable: false,
        frame: false, // 헥스테크 프리미엄 연출을 위한 타이틀바 제거
        show: false,  // 초기 화면 깜빡임 방지용 숨김 처리
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        }
    });

    mainWindow.loadFile('index.html');

    // 12-17: 창 닫기 = 설정에 따라 끄기 / 알림 영역(트레이)으로 숨기기
    mainWindow.on('close', (e) => {
        if (!quitting && settings && settings.onClose === 'tray') { e.preventDefault(); hideToTray(); }
    });

    // 윈도우 렌더링 준비 완료 시 확실히 화면 전면으로 끌어올리고 포커스 부여
    mainWindow.once('ready-to-show', () => {
        if (process.argv.includes('--minimized')) { mainWindow.showInactive(); mainWindow.minimize(); return; }   // 12-17: 시작 프로그램 + 최소화로 시작
        mainWindow.show();
        mainWindow.focus();
        // Windows OS 창 레이어 맨 위로 강제 인양 트릭
        mainWindow.setAlwaysOnTop(true);
        mainWindow.setAlwaysOnTop(false);
    });

    // 🛠️ 로그인 에러 디버깅을 위한 개발자 도구 자동 활성화 (테스트 후 주석 처리 완료)
    // mainWindow.webContents.openDevTools();
}

app.on('before-quit', () => { quitting = true; });

app.whenReady().then(async () => {
    if (await selfUpdate(getGithubRawBase, config.userAgent)) return;   // 런처 새 버전 받았으면 재시작
    settings = loadSettings();
    applyLoginItem(settings);
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// IPC 1: Microsoft 로그인 처리 (msmc v3 API 반영)
ipcMain.handle('auth:login', async () => {
    try {
        // MS 로그인 창 정리: 예전 실패 쿠키를 지우고, Electron 표시 없는 일반 크롬 UA로 보냄
        // ("Bad user credential or too many signin attempts" 오류 대응)
        try {
            await session.defaultSession.clearStorageData({ storages: ['cookies', 'localstorage', 'cachestorage'] });
            await session.defaultSession.clearCache();
            const ua = session.defaultSession.getUserAgent().replace(/\s*Electron\/\S+/, '').replace(/\s*\S*[Ll]auncher\/\S+/, '');
            session.defaultSession.setUserAgent(ua);
        } catch (e) { console.warn('[Auth] 로그인 창 정리 실패:', e.message); }
        // fastLaunch returns a promise that resolves to a result object
        const result = await msmc.fastLaunch("electron", (update) => {
            console.log("[MSMC Login Update]", update);
        }, "select_account");
        
        if (msmc.errorCheck(result)) {
            throw new Error(result.reason || "Microsoft Login failed");
        }
        // 12-16: 마인크래프트(자바 에디션)를 안 산 계정은 msmc 가 "DemoUser"(이름 Player)로 통과시켜서
        //        게임이 --demo 로 켜지고 서버 접속이 FORBIDDEN 으로 막혔음 → 여기서 바로 알려 줌
        if (msmc.isDemoUser(result)) {
            throw new Error(DEMO_MSG);
        }
        
        // Get MCLC-compatible profile format
        const profile = msmc.getMCLC().getAuth(result);
        
        // 세션 정보 캐싱 저장
        const sessionFilePath = path.join(minecraftDir, 'auth_session.json');
        if (!fs.existsSync(minecraftDir)) {
            fs.mkdirSync(minecraftDir, { recursive: true });
        }
        if (!settings || settings.keepLogin !== false) writeSession(sessionFilePath, profile);   // 12-17: 로그인 유지 끄면 저장 안 함
        console.log(`[Auth Session] Cached profile successfully: ${profile.name}`);
        
        return {
            success: true,
            profile: profile
        };
    } catch (err) {
        return {
            success: false,
            error: err.message
        };
    }
});

// IPC 2: 하이브리드(구글 최초설치 + 깃허브 무결성) 동기화 처리
ipcMain.on('game:sync', async (event) => {
    try {
        const GITHUB_RAW_BASE = await getGithubRawBase();
        const defaultFileId = config.gdriveFallbackId; // 기본 구글드라이브 폴백 ID
        
        event.sender.send('status:update', { 
            status: 'syncing', 
            message: '[설치 검증] 깃허브에서 서버 패치 설정 데이터를 조회 중...', 
            percent: 5 
        });

        // 1. 깃허브에서 실시간 manifest.json 수신하여 구글 드라이브 ID 동적 추출
        let dynamicFileId = defaultFileId;
        try {
            const res = await axios.get(`${GITHUB_RAW_BASE}/manifest.json?nocache=${Date.now()}`);
            if (res.data && res.data.gdrive_file_id) {
                dynamicFileId = res.data.gdrive_file_id;
                console.log(`[Dynamic Config] Loaded dynamic Google Drive file ID from GitHub: ${dynamicFileId}`);
            }
        } catch (manifestErr) {
            console.log(`[Dynamic Config Warning] Failed to load dynamic file ID, falling back to local default: ${manifestErr.message}`);
        }

        const tempZipPath = path.join(minecraftDir, 'modpack.zip');

        // 2단계: 로컬 mods 폴더가 없거나 모드 파일 개수가 비정상적으로 적은 경우 (예: 10개 미만) ➡️ 구글 드라이브 ZIP 최초 전체 설치
        const getLocalModCount = () => {
            if (!fs.existsSync(localModsPath)) return 0;
            try {
                return fs.readdirSync(localModsPath).filter(f => f.endsWith('.jar')).length;
            } catch (e) {
                return 0;
            }
        };
        const isFreshInstall = !!dynamicFileId && getLocalModCount() < 10; // 모드팩 zip 이 없으면 깃허브 mods 만으로 동기화

        if (isFreshInstall) {
            event.sender.send('status:update', { 
                status: 'downloading', 
                message: '[최초 설치] 구글 드라이브에서 모드팩 전체 패키지 수신 중...', 
                percent: 10 
            });
            
            if (!fs.existsSync(minecraftDir)) {
                fs.mkdirSync(minecraftDir, { recursive: true });
            }

            // 구글 드라이브에서 ZIP 받기
            await downloadGdriveZip(dynamicFileId, tempZipPath, (percent) => {
                event.sender.send('status:update', { 
                    status: 'downloading', 
                    message: `[최초 설치] 모드팩 다운로드 중... (${percent}%)`, 
                    percent 
                });
            });

            // 백업 실행
            event.sender.send('status:update', { 
                status: 'extracting', 
                message: '[최초 설치] 혹시 모를 상황에 대비해 기존 맵/세이브 데이터를 백업하는 중...', 
                percent: 85 
            });
            backupUserData(minecraftDir);

            // 압축 해제
            event.sender.send('status:update', { 
                status: 'extracting', 
                message: '[최초 설치] 모드팩 압축 해제 및 기반 환경 구축 중...', 
                percent: 90 
            });
            extractZip(tempZipPath, minecraftDir);

            // 임시 ZIP 제거
            if (fs.existsSync(tempZipPath)) {
                fs.unlinkSync(tempZipPath);
            }
            
            event.sender.send('status:update', { 
                status: 'extracting', 
                message: '최초 설치 성공! 이어서 깃허브 무결성 검증을 시작합니다.', 
                percent: 95 
            });
        }

        // 3단계: 깃허브 최신 manifest.json 기반 무결성 체크 및 핀셋 부분 패치 실행
        await syncModsFromGithub(localModsPath, (logMessage, logType = 'info') => {
            // 진행 로그를 렌더러(콘솔)로 실시간 송출
            event.sender.send('status:update', { 
                status: logType === 'error' ? 'error' : 'syncing', 
                message: logMessage,
                percent: logType === 'system' ? 100 : 95
            });
        }, GITHUB_RAW_BASE);

        // 4단계: 추가 모드·셰이더팩 (Lost Cities, Iris+Sodium, Complementary)
        const extraLog = (msg, type = 'info') => event.sender.send('status:update', { status: type === 'error' ? 'error' : 'syncing', message: msg, percent: 96 });
        removeMods(minecraftDir, config.removeMods, extraLog);
        const installed = await ensureExtras(minecraftDir, config.extras, config.mcVersion, config.userAgent, extraLog);
        initIris(minecraftDir, installed['complementary-reimagined']);
        // (12-15) Iris 는 Sodium 없이 켜면 게임이 시작도 못 함(NoClassDefFoundError sodium). 받기 실패로 Sodium 이 없으면 이번엔 Iris 를 꺼 둠 → 다음 실행 때 다시 받음
        try {
            const md = path.join(minecraftDir, 'mods');
            const fl = fs.readdirSync(md);
            const iris = fl.filter(f => /^iris-/i.test(f) && f.endsWith('.jar'));
            if (iris.length && !fl.some(f => /^sodium-/i.test(f) && f.endsWith('.jar'))) {
                for (const f of iris) fs.renameSync(path.join(md, f), path.join(md, f + '.disabled'));
                extraLog('[추가 설치] Sodium 을 못 받아서 이번엔 셰이더(Iris)를 끄고 시작합니다. 다음 실행 때 다시 받습니다.', 'error');
            }
        } catch (e) { /* 폴더 없음 등 — 무시 */ }
        await ensureConfigs(minecraftDir, GITHUB_RAW_BASE, config.configFiles, extraLog);

        // 5단계: 리소스팩 (Patrix 등)
        await ensureResourcePacks(minecraftDir, config.resourcePacks, config.mcVersion, config.userAgent, (msg, type = 'info') => {
            event.sender.send('status:update', { status: type === 'error' ? 'error' : 'syncing', message: msg, percent: 97 });
        });

        event.sender.send('status:update', { 
            status: 'ready', 
            message: '서버 연동 동기화 완료! 즐겁게 게임을 켜주세요.', 
            percent: 100 
        });

    } catch (err) {
        event.sender.send('status:update', { 
            status: 'error', 
            message: `동기화 실패: ${err.message}`, 
            percent: 0 
        });
    }
});

// IPC 3: 마인크래프트 NeoForge 실행 처리
ipcMain.on('game:launch', async (event, options) => {
    let { profile, maxMemory } = options;
    
    event.sender.send('status:update', { status: 'launching', message: '마인크래프트 실행 환경 준비 중...', percent: 10 });

    // 깃허브 manifest.json에서 서버 IP 및 포트 동적 수신 (하드코딩 방지 및 다이렉트 자동 접속 연계)
    let serverHost = null;
    let serverPort = 25565;
    try {
        const GITHUB_RAW_BASE = await getGithubRawBase();
        const res = await axios.get(`${GITHUB_RAW_BASE}/manifest.json?nocache=${Date.now()}`);
        if (res.data && res.data.server_ip) {
            serverHost = res.data.server_ip;
            serverPort = res.data.server_port || 25565;
            console.log(`[Launch Config] Resolved auto-connect server: ${serverHost}:${serverPort}`);
        }
    } catch (err) {
        console.warn(`[Launch Config Warning] Failed to fetch auto-connect server from GitHub: ${err.message}`);
    }

    const neoVersion = config.neoforgeVersion;
    const neoId = `neoforge-${neoVersion}`;
    const neoInstallerPath = path.join(minecraftDir, `${neoId}-installer.jar`);
    const neoVersionJson = path.join(minecraftDir, 'versions', neoId, `${neoId}.json`);

    // ☕ 100% 무설정 자동 자바 21 환경(JRE) 구축 검사 (최초 1회)
    const jreDirectory = path.join(minecraftDir, `jre${config.javaMajor}`);
    const localJavaPath = path.join(jreDirectory, 'bin', 'java.exe'); // 실제 경로는 findJavaExecutable 이 찾음
    const tempJreZipPath = path.join(minecraftDir, `jre${config.javaMajor}.zip`);
    let resolvedJavaPath = fs.existsSync(localJavaPath) ? localJavaPath : findJavaExecutable(jreDirectory);

    if (!resolvedJavaPath) {
        event.sender.send('status:update', { 
            status: 'launching', 
            message: '[자바 구성] 포터블 자바 JRE 21 환경이 없습니다. 자동 다운로드를 개시합니다... (최초 1회)', 
            percent: 12 
        });
        
        try {
            resolvedJavaPath = await installPortableJava(tempJreZipPath, jreDirectory, (message, percent) =>
                event.sender.send('status:update', { status: 'launching', message, percent }));
            console.log(`[Java Config] Portable JRE 21 configured successfully: ${resolvedJavaPath}`);
        } catch (jreErr) {
            event.sender.send('status:update', { 
                status: 'error', 
                message: `포터블 자바 환경 구성 실패: ${jreErr.message}. 수동 자바 설치가 필요할 수 있습니다.`, 
                percent: 0 
            });
            return;
        }
    }

    // Forge 인스톨러 JAR 자동 다운로드 로직 (최초 1회)
    resolvedJavaPath = resolvedJavaPath || (fs.existsSync(localJavaPath) ? localJavaPath : findJavaExecutable(jreDirectory));
    if (!resolvedJavaPath) {
        event.sender.send('status:update', {
            status: 'error',
            message: `Java executable was not found. Please run launcher reset/sync or remove this folder and try again: ${jreDirectory}`,
            percent: 0
        });
        return;
    }

    // 🖥️ 윈도우 환경인 경우, DirectX UserGpuPreferences 레지스트리에 JRE를 등록하여 외장 그래픽 카드(고성능 GPU) 사용을 강제합니다.
    if (process.platform === 'win32' && resolvedJavaPath) {
        const javawPath = resolvedJavaPath.replace(/java\.exe$/i, 'javaw.exe');
        if (fs.existsSync(javawPath)) {
            try {
                const { exec } = require('child_process');
                const regCmd = `reg add "HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences" /v "${javawPath}" /t REG_SZ /d "GpuPreference=2;" /f`;
                exec(regCmd, (err) => {
                    if (err) console.warn("[Registry Config] Failed to force high performance GPU:", err.message);
                });
            } catch (regErr) {
                console.warn("[Registry Config] Registry write failed:", regErr.message);
            }
        }
    }

    if (!fs.existsSync(neoVersionJson)) {
        try {
            if (!fs.existsSync(neoInstallerPath)) {
                event.sender.send('status:update', { status: 'launching', message: `[NeoForge] 설치 파일(${neoVersion}) 다운로드 중... (최초 1회)`, percent: 15 });
                const neoUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${neoVersion}/${neoId}-installer.jar`;
                const response = await axios({ method: 'get', url: neoUrl, responseType: 'stream' });
                const writer = fs.createWriteStream(neoInstallerPath);
                await new Promise((resolve, reject) => {
                    response.data.pipe(writer);
                    writer.on('finish', resolve);
                    writer.on('error', reject);
                });
            }
            // 인스톨러는 launcher_profiles.json 이 있어야 클라이언트 설치를 진행함
            const profilesPath = path.join(minecraftDir, 'launcher_profiles.json');
            if (!fs.existsSync(profilesPath)) fs.writeFileSync(profilesPath, JSON.stringify({ profiles: {} }), 'utf8');

            event.sender.send('status:update', { status: 'launching', message: '[NeoForge] 엔진 설치 중... (최초 1회, 몇 분 걸릴 수 있음)', percent: 18 });
            const { spawn } = require('child_process');
            await new Promise((resolve, reject) => {
                const proc = spawn(resolvedJavaPath, ['-jar', neoInstallerPath, '--install-client', minecraftDir], { cwd: minecraftDir });
                const relay = (d) => {
                    const line = d.toString().trim().split(/\r?\n/).pop();
                    if (line) event.sender.send('status:update', { status: 'launching', message: `[NeoForge] ${line}`, percent: undefined });
                };
                proc.stdout.on('data', relay);
                proc.stderr.on('data', relay);
                proc.on('error', reject);
                proc.on('close', (code) => code === 0 && fs.existsSync(neoVersionJson) ? resolve() : reject(new Error(`installer exit ${code}`)));
            });
        } catch (neoErr) {
            event.sender.send('status:update', { status: 'error', message: `NeoForge 설치 실패: ${neoErr.message}`, percent: 0 });
            return;
        }
    }

    // MCLC 이벤트 리스너: 로깅 처리
    // 실행 인수에 로그인 토큰(accessToken)·uuid 등이 그대로 찍히므로 가린다 (콘솔·화면·로그 공유 시 계정 탈취 위험)
    const maskSecrets = (s) => String(s).replace(/(--(?:accessToken|uuid|xuid|clientId)\s+)\S+/g, '$1***');
    launcher.on('debug', (raw) => {
        const e = maskSecrets(raw);
        if (/Launching with arguments/i.test(e)) { console.log('[MCLC DEBUG] Launching Minecraft...'); return; }   // 긴 인수 목록은 생략
        console.log(`[MCLC DEBUG] ${e}`);
        // MCLC 내부 디버그 로그(다운로드 시도, 체크 등)를 UI로 실시간 송출하여 멈춘 것처럼 보이는 현상 해소
        event.sender.send('status:update', { 
            status: 'launching', 
            message: e, 
            percent: undefined 
        });
    });
    launcher.on('data', (e) => {
        // 인게임 실시간 로그를 UI에 한 줄씩 던져줌
        event.sender.send('status:update', { status: 'running', message: maskSecrets(e).trim(), percent: 100 });
    });

    // 12-26: 파일마다(3,900번) 화면에 한 줄씩 써서, 검사가 끝나고 게임이 켜진 뒤에도 표시가 뒤처져 「받는 중」으로 보였음
    //        → 0.1초에 한 번만, 진행 기록엔 시작·끝만. 이미 있는 파일은 해시만 확인하고 다시 받지 않음
    let progAt = 0, progType = '';
    launcher.on('progress', (e) => {
        const now = Date.now(), first = e.type !== progType, last = e.task >= e.total;
        if (!first && !last && now - progAt < 100) return;
        progAt = now; progType = last ? '' : e.type;
        const what = { assets: '게임 파일', natives: '실행 파일', classes: '라이브러리', 'classes-custom': '모드 라이브러리', 'classes-maven-custom': '모드 라이브러리', forge: '모드 로더' }[e.type] || e.type;
        event.sender.send('status:update', {
            status: 'launching',
            message: last ? `${what} 확인 끝 (${e.total}개)` : `${what} 확인 중... (${e.task}/${e.total}) · 없는 것만 받음`,
            percent: Math.round((e.task / Math.max(1, e.total)) * 100),
            quiet: !last
        });
    });

    // MCLC 구동 옵션 빌드
    const launchOptions = {
        authorization: profile, // MS 로그인 프로필 주입
        root: minecraftDir,
        version: {
            number: config.mcVersion,
            type: "release",
            custom: neoId // 인스톨러가 만든 versions/neoforge-x/neoforge-x.json
        },
        memory: {
            max: maxMemory || "8G", // 기본값 8G로 상향하여 렉 방지
            min: "2G"
        },
        // 🚀 대규모 모드팩 프레임 드랍 및 메모리 렉(GC 스터터링) 방지를 위한 G1GC 최적화 JVM 인수 강제 주입
        customArgs: [
            "-XX:+UseG1GC",
            "-XX:+UnlockExperimentalVMOptions",
            "-XX:MaxGCPauseMillis=50",
            "-XX:+DisableExplicitGC",
            "-XX:G1NewSizePercent=30",
            "-XX:G1MaxNewSizePercent=40",
            "-XX:G1ReservePercent=15",
            "-XX:G1HeapRegionSize=32m",
            "-XX:G1MixedGCCountTarget=8",
            "-XX:InitiatingHeapOccupancyPercent=15",
            "-XX:G1MixedGCLiveThresholdPercent=90",
            "-XX:G1RSetUpdatingPauseTimePercent=5",
            "-XX:SurvivorRatio=32",
            "-XX:+PerfDisableSharedMem",
            "-XX:MaxTenuringThreshold=1"
        ]
    };

    // 깃허브 manifest.json에서 서버 정보가 성공적으로 수신되었다면 다이렉트 자동 접속 주입
    if (serverHost) {
        try { require('./extras').ensureServerEntry(minecraftDir, '근본서버', serverPort && serverPort !== 25565 ? `${serverHost}:${serverPort}` : serverHost, m => console.log(m)); } catch (e) { /* 무시 */ }   // (12-15) 멀티플레이 목록에 자동 추가
        launchOptions.server = {
            host: serverHost,
            port: serverPort
        };
    }

    // ☕ 로컬 포터블 JRE 21이 완비되어 있다면 MCLC에 강제 주입하여 무설정 기동!
    launchOptions.javaPath = resolvedJavaPath;

    // NeoForge 버전 json 의 JVM 인수(-p 모듈 경로, --add-opens 등)는 MCLC 가 custom 버전에서 넣어주지 않음 → 직접 주입
    try {
        const vj = JSON.parse(fs.readFileSync(neoVersionJson, 'utf8'));
        const libDir = path.join(minecraftDir, 'libraries');
        const jvmArgs = ((vj.arguments && vj.arguments.jvm) || [])
            .filter(a => typeof a === 'string')
            .map(a => a.replace(/\$\{library_directory\}/g, libDir)
                       .replace(/\$\{classpath_separator\}/g, path.delimiter)
                       .replace(/\$\{version_name\}/g, neoId));
        launchOptions.customArgs.push(...jvmArgs);
        console.log(`[NeoForge] Injected ${jvmArgs.length} JVM args from ${neoId}.json`);
    } catch (jvmErr) {
        console.warn(`[NeoForge] Failed to read JVM args: ${jvmErr.message}`);
    }
    console.log(`[Java Config] Using portable JRE 21: ${resolvedJavaPath}`);

    // NeoForge 초기 로딩창(여우 애니메이션) 끄기 → 처음부터 근본서버 로딩창(LoadingLogoMixin)
    try {
        const fmlPath = path.join(minecraftDir, 'config', 'fml.toml');
        fs.mkdirSync(path.dirname(fmlPath), { recursive: true });
        let fml = fs.existsSync(fmlPath) ? fs.readFileSync(fmlPath, 'utf8') : '';
        if (/earlyWindowControl\s*=/.test(fml)) fml = fml.replace(/earlyWindowControl\s*=\s*\w+/, 'earlyWindowControl = false');
        else fml += '\nearlyWindowControl = false\n';
        fs.writeFileSync(fmlPath, fml, 'utf8');
    } catch (err) {
        console.error("[fml.toml] Failed to disable early window:", err.message);
    }

    // 🛠️ 대규모 모드팩 지형 로딩 렉(청크 로딩 랙) 방지를 위한 options.txt 내 Mipmap level 자동 최적화 (0 설정)
    const optionsPath = path.join(minecraftDir, 'options.txt');
    try {
        if (fs.existsSync(optionsPath)) {
            let optionsContent = fs.readFileSync(optionsPath, 'utf8');
            // 로딩창 배경 검정 (근본서버 로고 — mod 의 LoadingLogoMixin)
            if (optionsContent.includes('darkMojangStudiosBackground:')) optionsContent = optionsContent.replace(/darkMojangStudiosBackground:\w+/g, 'darkMojangStudiosBackground:true');
            else optionsContent += '\ndarkMojangStudiosBackground:true\n';
            if (optionsContent.includes('mipmapLevels:')) {
                optionsContent = optionsContent.replace(/mipmapLevels:\d+/g, 'mipmapLevels:4');
            } else {
                optionsContent += '\nmipmapLevels:4\n';
            }
            fs.writeFileSync(optionsPath, optionsContent, 'utf8');
            console.log("[Optimize Options] Set mipmapLevels to 4 (32x 텍스처 지글거림 방지) in options.txt");
        } else {
            fs.writeFileSync(optionsPath, 'mipmapLevels:4\ndarkMojangStudiosBackground:true\n', 'utf8');
            console.log("[Optimize Options] Created options.txt with mipmapLevels:4");
        }
    } catch (err) {
        console.error("[Optimize Options] Failed to modify options.txt:", err.message);
    }

    try {
        launcher.launch(launchOptions);
        
        launcher.once('spawn', () => {
            console.log("[MCLC] Minecraft spawned successfully.");
            event.sender.send('game:launched');
            // 12-17: 게임 켤 때 — 그대로 / 최소화 / 트레이로 숨기기 / 런처 완전히 끄기 (게임은 따로 떨어진 프로세스라 같이 안 꺼짐)
            const act = (settings && settings.onLaunch) || 'minimize';
            if (act === 'minimize' && mainWindow) mainWindow.minimize();
            else if (act === 'tray') hideToTray();
            else if (act === 'exit') setTimeout(() => { quitting = true; app.quit(); }, 3000);
        });

        launcher.once('close', (code) => {
            console.log(`[MCLC] Minecraft process exited with code: ${code}`);
            event.sender.send('game:closed', code);
            if (settings && (settings.onLaunch === 'tray' || settings.onLaunch === 'minimize')) showWindow();   // 게임 끄면 런처 다시
        });
    } catch (err) {
        event.sender.send('status:update', { status: 'error', message: `구동 에러: ${err.message}`, percent: 0 });
    }
});

// 12-17: 런처 설정
ipcMain.handle('settings:get', async () => ({ ...(settings || loadSettings()), packaged: app.isPackaged }));
ipcMain.handle('settings:set', async (event, s) => {
    settings = { ...SETTINGS_DEFAULT, ...(settings || {}), ...s };
    delete settings.packaged;
    saveSettings(settings);
    applyLoginItem(settings);
    return settings;
});

// IPC 4: 윈도우 최소화 처리
ipcMain.on('window:minimize', () => {
    if (mainWindow) {
        mainWindow.minimize();
    }
});

// IPC 5: 폴더 열기 (게임 폴더, 크래시 폴더)
ipcMain.on('util:open-folder', (event, type) => {
    let targetPath = minecraftDir;
    if (type === 'crash_reports') {
        targetPath = path.join(minecraftDir, 'crash-reports');
    }
    
    if (!fs.existsSync(targetPath)) {
        fs.mkdirSync(targetPath, { recursive: true });
    }
    
    shell.openPath(targetPath)
        .then(err => {
            if (err) console.error("[Shell Open Path Error]", err);
        });
});

// IPC 6: 최신 로그 파일 읽기 (latest.log)
ipcMain.handle('util:read-log', async () => {
    const logPath = path.join(minecraftDir, 'logs', 'latest.log');
    try {
        if (!fs.existsSync(logPath)) {
            return { success: false, error: "최신 로그 파일이 아직 생성되지 않았습니다. 게임을 실행해 주세요." };
        }
        
        // 너무 큰 파일일 수 있으므로 마지막 100KB만 읽도록 안정장치 구현
        const stats = fs.statSync(logPath);
        const fileSize = stats.size;
        
        let logContent = "";
        if (fileSize > 100 * 1024) {
            const buffer = Buffer.alloc(100 * 1024);
            const fd = fs.openSync(logPath, 'r');
            fs.readSync(fd, buffer, 0, 100 * 1024, fileSize - 100 * 1024);
            fs.closeSync(fd);
            logContent = buffer.toString('utf8');
            logContent = "[일부 로그 생략됨 - 파일이 너무 큽니다]\n" + logContent;
        } else {
            logContent = fs.readFileSync(logPath, 'utf8');
        }
        
        return { success: true, content: logContent };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// IPC 7: 런처 안전 초기화 (데이터 및 세션 보존)
ipcMain.handle('util:reset', async () => {
    try {
        // 싱글 세이브 및 키설정 설정을 유지하고 꼬인 모드 파일만 리셋하기 위해 mods 폴더만 삭제
        const foldersToDelete = ['mods'];
        
        for (const folder of foldersToDelete) {
            const targetPath = path.join(minecraftDir, folder);
            if (fs.existsSync(targetPath)) {
                fs.rmSync(targetPath, { recursive: true, force: true });
            }
        }
        
        // zip 캐시도 있으면 지움
        const tempZipPath = path.join(minecraftDir, 'modpack.zip');
        if (fs.existsSync(tempZipPath)) {
            fs.unlinkSync(tempZipPath);
        }
        
        // 중요: auth_session.json(로그인 상태)은 절대 삭제하지 않고 유지함
        
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

// IPC 8: 실시간 모드 해시 자동 업데이트 감지 핸들러
ipcMain.handle('game:check-update', async () => {
    try {
        const GITHUB_RAW_BASE = await getGithubRawBase();
        
        // 1. 깃허브 최신 manifest.json 수신
        const res = await axios.get(`${GITHUB_RAW_BASE}/manifest.json?nocache=${Date.now()}`);
        const manifest = res.data;
        const serverMods = manifest.mods || [];

        // 2. 로컬에 mods 폴더가 아예 없거나 개수가 10개 미만이면 무조건 최초 설치/업데이트 필요
        if (!fs.existsSync(localModsPath)) {
            return { updateRequired: true, reason: "최초 전체 패키지 설치가 필요합니다." };
        }
        
        const getLocalModCount = () => {
            try {
                return fs.readdirSync(localModsPath).filter(f => f.endsWith('.jar')).length;
            } catch (e) {
                return 0;
            }
        };
        
        if (manifest.gdrive_file_id && getLocalModCount() < 10) { // 모드팩 zip 을 쓸 때만 개수 검사
            return { updateRequired: true, reason: "기본 모드팩 설치가 온전하지 않습니다." };
        }

        // 3. 서버 manifest.json 모드들과 로컬 파일들의 해시값 비교
        for (const serverMod of serverMods) {
            const localPath = path.join(localModsPath, serverMod.name);
            
            // 파일이 아예 없거나
            if (!fs.existsSync(localPath)) {
                return { 
                    updateRequired: true, 
                    reason: `신규 추가된 모듈이 누락되었습니다: ${serverMod.name}` 
                };
            }
            
            // 파일 해시(SHA-256)가 다르면 업데이트 필요
            const localHash = calculateHash(localPath);
            if (localHash !== serverMod.sha256.toLowerCase()) {
                return { 
                    updateRequired: true, 
                    reason: `모드 업데이트가 필요합니다: ${serverMod.name}` 
                };
            }
        }

        // 모든 모드의 파일 및 해시 일치 확인 완료
        return { updateRequired: false };
    } catch (err) {
        console.error("[Check Update Error]", err);
        // 네트워크 연결 등의 에러 시에는 안전을 위해 업데이트 동기화가 가능하도록 true 처리
        return { updateRequired: true, reason: `업데이트 검증 실패: ${err.message}` };
    }
});

// IPC 9: 깃허브 최신 patch.txt 네이티브 수신 채널 (CORS/CSP 방지 완벽 라우팅)
ipcMain.handle('util:read-patch', async () => {
    try {
        const GITHUB_RAW_BASE = await getGithubRawBase();
        const patchUrl = `${GITHUB_RAW_BASE}/patch.txt`;
        const response = await axios.get(`${patchUrl}?nocache=${Date.now()}`);
        return { success: true, content: response.data };
    } catch (err) {
        console.error("[Read Patch Error]", err);
        return { success: false, error: err.message };
    }
});

// IPC 9.5: 로그아웃 처리 (세션 파일 삭제)
ipcMain.handle('auth:logout', async () => {
    const sessionFilePath = path.join(minecraftDir, 'auth_session.json');
    try {
        if (fs.existsSync(sessionFilePath)) {
            fs.unlinkSync(sessionFilePath);
        }
        console.log("[Auth Session] Logged out successfully (session file deleted)");
        return { success: true };
    } catch (err) {
        console.error("[Auth Session Logout Error]", err);
        return { success: false, error: err.message };
    }
});

// IPC 10: 로컬 세션 기반 자동 로그인 및 만료 토큰 백그라운드 자동 재로그인 처리
ipcMain.handle('auth:auto-login', async () => {
    const sessionFilePath = path.join(minecraftDir, 'auth_session.json');
    if (settings && settings.keepLogin === false) return { success: false };   // 12-17: 로그인 유지 끔 → 매번 로그인
    try {
        if (!fs.existsSync(sessionFilePath)) {
            return { success: false };
        }
        
        const profile = readSession(sessionFilePath);
        if (!profile) return { success: false };   // 다른 PC에서 복사해 온 파일 등 → 로그인 버튼
        
        // 세션 데이터 구조 정밀 체크 (비정상 세션 예방)
        if (profile.meta && profile.meta.demo) {   // 12-16: 예전에 데모 계정으로 저장된 세션
            return { success: false, error: DEMO_MSG };
        }
        if (!profile.name || !profile.uuid || !profile.access_token) {
            if (fs.existsSync(sessionFilePath)) fs.unlinkSync(sessionFilePath); // 손상된 세션은 파괴
            return { success: false };
        }

        // MSMC 백그라운드 토큰 자동 갱신 (세션 만료 자동 갱신 및 재로그인 실체화)
        try {
            console.log(`[Auth Session] Checking session validity and refreshing Microsoft token for player: ${profile.name}...`);
            const refreshedProfile = await msmc.getMCLC().refresh(profile, (update) => {
                console.log("[MSMC Auto Login Status]", update);
            });
            
            // 갱신된 최신 토큰 정보를 다시 캐싱 저장
            writeSession(sessionFilePath, refreshedProfile);
            console.log(`[Auth Session] Auto login and token refresh successful for player: ${refreshedProfile.name}`);
            
            return {
                success: true,
                profile: refreshedProfile
            };
        } catch (refreshErr) {
            console.warn(`[Auth Session Refresh Failed] Token refresh expired or failed: ${refreshErr.message}`);
            // 세션이 완전히 만료된 경우 세션 파일을 삭제하여 재로그인을 유도
            if (fs.existsSync(sessionFilePath)) fs.unlinkSync(sessionFilePath);
            return { success: false, error: "Session expired. Please log in again." };
        }
    } catch (err) {
        console.error("[Auth Session Error]", err);
        return { success: false };
    }
});

// IPC 11: 런처 자체 업데이트 검증 및 다운로드/재시작 핸들러
ipcMain.handle('launcher:check-self-update', async (event) => {
    try {
        const GITHUB_RAW_BASE = await getGithubRawBase();
        const currentVersion = app.getVersion(); // package.json의 version (예: "1.0.0")

        // 1. 깃허브 최신 manifest.json 수신
        const res = await axios.get(`${GITHUB_RAW_BASE}/manifest.json?nocache=${Date.now()}`);
        const manifest = res.data;
        const latestVersion = manifest.launcher_version;
        const downloadUrl = manifest.launcher_url;
        const gdriveId = manifest.launcher_gdrive_id;

        if (!latestVersion) {
            return { updateRequired: false };
        }

        // 버전 비교 헬퍼 함수
        const isNewerVersion = (current, latest) => {
            const curParts = current.split('.').map(Number);
            const latParts = latest.split('.').map(Number);
            for (let i = 0; i < Math.max(curParts.length, latParts.length); i++) {
                const cur = curParts[i] || 0;
                const lat = latParts[i] || 0;
                if (lat > cur) return true;
                if (cur > lat) return false;
            }
            return false;
        };

        if (isNewerVersion(currentVersion, latestVersion)) {
            console.log(`[Self Update] Newer launcher version detected: ${latestVersion} (Current: ${currentVersion})`);
            event.sender.send('status:update', {
                status: 'updating_launcher',
                message: `[런처 패치] 런처의 새로운 버전(${latestVersion})이 발견되었습니다. 자동 업데이트를 시작합니다...`,
                percent: 0
            });

            // 2. 새로운 실행 파일 다운로드 (구글 드라이브 ID 우선 연동, 없으면 일반 URL 연동)
            const tempUpdatePath = path.join(minecraftDir, 'launcher_update.exe');
            
            if (gdriveId) {
                console.log(`[Self Update] Downloading update from Google Drive ID: ${gdriveId}`);
                await downloadGdriveZip(gdriveId, tempUpdatePath, (percent) => {
                    event.sender.send('status:update', {
                        status: 'updating_launcher',
                        message: `[런처 패치] 최신 버전 다운로드 중... (${percent}%)`,
                        percent
                    });
                });
            } else if (downloadUrl) {
                console.log(`[Self Update] Downloading update from direct URL: ${downloadUrl}`);
                const response = await axios({
                    method: 'get',
                    url: downloadUrl,
                    responseType: 'stream'
                });

                const totalLength = response.headers['content-length'];
                let downloadedLength = 0;
                const writer = fs.createWriteStream(tempUpdatePath);

                await new Promise((resolve, reject) => {
                    response.data.on('data', (chunk) => {
                        downloadedLength += chunk.length;
                        if (totalLength) {
                            const percent = Math.round((downloadedLength / totalLength) * 100);
                            event.sender.send('status:update', {
                                status: 'updating_launcher',
                                message: `[런처 패치] 최신 버전 다운로드 중... (${percent}%)`,
                                percent
                            });
                        }
                    });
                    response.data.pipe(writer);
                    writer.on('finish', () => resolve());
                    writer.on('error', (err) => reject(err));
                });
            } else {
                console.warn("[Self Update Warning] Launcher update required but no download source specified.");
                return { updateRequired: false };
            }

            event.sender.send('status:update', {
                status: 'updating_launcher',
                message: '[런처 패치] 다운로드 완료. 프로그램 교체 및 재시작 작업을 실행합니다...',
                percent: 100
            });

            // 3. 배치 파일 작성하여 런처 교체 후 자동 재시작
            const batPath = path.join(minecraftDir, 'update.bat');
            const winTempUpdatePath = tempUpdatePath.replace(/\//g, '\\');
            const winExecPath = process.execPath.replace(/\//g, '\\');
            const batContent = `@echo off
timeout /t 3 /nobreak > nul
:retry
copy /y "${winTempUpdatePath}" "${winExecPath}"
if errorlevel 1 (
    echo [Geunbon Launcher] Waiting for old process to close...
    timeout /t 1 /nobreak > nul
    goto retry
)
start "" "${winExecPath}"
exit
`;
            fs.writeFileSync(batPath, batContent, 'utf8');

            // 배치 파일 실행 및 앱 즉시 종료
            const spawn = require('child_process').spawn;
            const child = spawn('cmd.exe', ['/c', batPath], {
                detached: true,
                stdio: 'ignore'
            });
            child.unref();

            setTimeout(() => {
                app.quit();
            }, 500);

            return { updateRequired: true };
        }

        return { updateRequired: false };
    } catch (err) {
        console.error("[Self Update Error]", err);
        return { updateRequired: false, error: err.message };
    }
});

// 순수 Node.js TCP 소켓 기반 마인크래프트 서버 상태 쿼리 및 Ping 헬퍼
const net = require('net');
function pingMinecraftServer(host, port = 25565, timeout = 3000) {
    return new Promise((resolve) => {
        const socket = net.createConnection(port, host);
        socket.setTimeout(timeout);
        
        let startTime = Date.now();
        
        socket.on('connect', () => {
            // 마인크래프트 Handshake & Status List Request 패킷 작성
            const packet = Buffer.concat([
                Buffer.from([0x00]), // Packet ID
                Buffer.from([0xff, 0x05]), // Protocol Version (767 for 1.21.1, VarInt)
                Buffer.from([host.length]), Buffer.from(host, 'utf-8'),
                Buffer.from([port >> 8, port & 0xFF]), // Port
                Buffer.from([0x01]), // Next State (1 for Status)
            ]);
            
            const handshakeFrame = Buffer.concat([Buffer.from([packet.length]), packet]);
            const requestFrame = Buffer.from([0x01, 0x00]); // Length 1, ID 0
            
            socket.write(handshakeFrame);
            socket.write(requestFrame);
        });
        
        let responseData = Buffer.alloc(0);
        socket.on('data', (data) => {
            responseData = Buffer.concat([responseData, data]);
            if (responseData.length > 5) {
                try {
                    const str = responseData.toString('utf-8');
                    const jsonStart = str.indexOf('{');
                    if (jsonStart !== -1) {
                        const jsonStr = str.substring(jsonStart);
                        const parsed = JSON.parse(jsonStr);
                        socket.end();
                        resolve({
                            online: true,
                            ping: Date.now() - startTime,
                            players: parsed.players ? parsed.players.online : 0,
                            maxPlayers: parsed.players ? parsed.players.max : 20
                        });
                        return;
                    }
                } catch (e) {
                    // JSON 파싱 에러 발생 시 단순 연결 성공 처리로 폴백
                }
            }
        });
        
        socket.on('timeout', () => {
            socket.destroy();
            resolve({ online: false, ping: 999, players: 0, maxPlayers: 0 });
        });
        
        socket.on('error', () => {
            socket.destroy();
            resolve({ online: false, ping: 999, players: 0, maxPlayers: 0 });
        });
    });
}

// IPC 12: 실시간 서버 상태 및 동접자 정보 가져오기 핸들러
// (12-15) 셰이더 켜기/끄기 버튼
ipcMain.handle('shader:get', async () => shaderState(minecraftDir));
ipcMain.handle('shader:toggle', async () => setShader(minecraftDir, !shaderState(minecraftDir)));

ipcMain.handle('server:ping', async () => {
    try {
        const GITHUB_RAW_BASE = await getGithubRawBase();
        const res = await axios.get(`${GITHUB_RAW_BASE}/manifest.json?nocache=${Date.now()}`);
        const manifest = res.data;
        
        // manifest.json에 설정된 server_ip 및 server_port 사용 (없을 시 기본 로컬폴백)
        const host = manifest.server_ip || "127.0.0.1";
        const port = manifest.server_port || 25565;
        
        console.log(`[Server Status Query] Pinging Minecraft server at ${host}:${port}...`);
        const status = await pingMinecraftServer(host, port);
        return { success: true, ...status };
    } catch (err) {
        console.error("[Server Status Query Error]", err);
        return { success: false, online: false, ping: 999, players: 0, maxPlayers: 0 };
    }
});

// IPC 13: 백업 리스트 조회
ipcMain.handle('backup:list', async () => {
    return listBackups(minecraftDir);
});

// IPC 14: 백업 복원 실행
ipcMain.handle('backup:restore', async (event, folderName) => {
    return restoreBackup(minecraftDir, folderName);
});
