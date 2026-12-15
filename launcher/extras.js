// Modrinth 에서 직접 받는 추가 모드·셰이더팩 (Lost Cities, Iris+Sodium, 셰이더팩).
// 버전은 실행 시점 최신 호환판을 고르되, config 에 version(버전 번호 또는 id)을 적으면 고정된다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');

const API = 'https://api.modrinth.com/v2';

function sha1(p) {
    return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
}

async function api(url, ua, params) {
    const res = await axios.get(API + url, { params, headers: { 'User-Agent': ua }, timeout: 15000 });
    return res.data;
}

/** 프로젝트에서 조건에 맞는 버전 하나 고르기. */
async function pickVersion(project, { loader, version }, mcVersion, ua) {
    const params = { game_versions: JSON.stringify([mcVersion]) };
    if (loader) params.loaders = JSON.stringify([loader]);
    const list = await api(`/project/${project}/version`, ua, params);
    if (!list.length) throw new Error(`${mcVersion}${loader ? '/' + loader : ''} 버전 없음`);
    if (version) {
        const v = list.find(x => x.id === version || x.version_number === version);
        if (!v) throw new Error(`고정 버전 ${version} 을 찾을 수 없음`);
        return v;
    }
    return list.find(x => x.version_type === 'release') || list[0];
}

function primaryFile(v) {
    return v.files.find(f => f.primary) || v.files[0];
}

async function download(url, dest, onLog, label) {
    const res = await axios({ method: 'get', url, responseType: 'stream', timeout: 30000 });
    const total = Number(res.headers['content-length']) || 0;
    let got = 0, last = -1;
    const tmp = dest + '.part';
    await new Promise((resolve, reject) => {
        const w = fs.createWriteStream(tmp);
        res.data.on('data', c => {
            got += c.length;
            const pct = total ? Math.floor(got / total * 100) : 0;
            if (pct % 25 === 0 && pct !== last) { last = pct; onLog(`[추가 설치] ${label} ${pct}%`); }
        });
        res.data.pipe(w);
        w.on('finish', resolve);
        w.on('error', reject);
    });
    fs.renameSync(tmp, dest);
}

/** 같은 프로젝트의 옛 버전 파일 정리 (prefix 로 시작하고 새 파일이 아닌 것). */
function removeOld(dir, prefix, keep, onLog) {
    if (!prefix) return;
    for (const f of fs.readdirSync(dir)) {
        if (f !== keep && f.toLowerCase().startsWith(prefix.toLowerCase())) {
            try { fs.unlinkSync(path.join(dir, f)); onLog(`[추가 설치] 옛 버전 제거: ${f}`); } catch (e) { /* 사용 중이면 다음에 */ }
        }
    }
}

async function installVersion(v, dir, prefix, onLog) {
    const f = primaryFile(v);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, f.filename);
    const want = f.hashes && f.hashes.sha1;
    if (!(fs.existsSync(dest) && (!want || sha1(dest) === want))) {
        await download(f.url, dest, onLog, f.filename);
        if (want && sha1(dest) !== want) throw new Error(`${f.filename} 해시 불일치`);
    }
    removeOld(dir, prefix, f.filename, onLog);
    return f.filename;
}

/**
 * extras: [{ modrinth, dir: 'mods'|'shaderpacks'|..., loader, version, prefix, deps }]
 * deps=true 면 필수 의존 모드(예: Iris → Sodium)를 같은 mods 폴더에 함께 설치. 의존이 버전 id 를 지정하면 그 버전으로.
 * 반환: { [modrinth]: 설치된 파일명 }
 */
/** 빼기로 한 모드 jar 지우기 (prefix 로 시작하는 것) */
function removeMods(minecraftDir, prefixes, onLog) {
    const dir = path.join(minecraftDir, 'mods');
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir))
        for (const pre of prefixes || [])
            if (f.toLowerCase().startsWith(pre.toLowerCase()) && f.toLowerCase().endsWith('.jar')) {
                try { fs.unlinkSync(path.join(dir, f)); onLog(`[추가 설치] 뺀 모드 제거: ${f}`); } catch (e) { /* 사용 중이면 다음에 */ }
            }
}

async function ensureExtras(minecraftDir, extras, mcVersion, ua, onLog) {
    const installed = {};
    for (const e of extras || []) {
        try {
            const v = await pickVersion(e.modrinth, e, mcVersion, ua);
            const dir = path.join(minecraftDir, e.dir);
            installed[e.modrinth] = await installVersion(v, dir, e.prefix, onLog);
            onLog(`[추가 설치] ${installed[e.modrinth]} 준비 완료`);
            if (e.deps) {
                for (const d of (v.dependencies || []).filter(d => d.dependency_type === 'required' && d.project_id)) {
                    const dv = d.version_id
                        ? await api(`/version/${d.version_id}`, ua)
                        : await pickVersion(d.project_id, { loader: e.loader }, mcVersion, ua);
                    const name = await installVersion(dv, path.join(minecraftDir, 'mods'), null, onLog);
                    onLog(`[추가 설치] 의존 모드 ${name} 준비 완료`);
                }
            }
        } catch (err) {
            onLog(`[추가 설치] ${e.modrinth} 실패: ${err.message}`, 'error');
        }
    }
    return installed;
}

/**
 * Iris 첫 설정: 근본 셰이더(우리 팩, 저장소에서 동기화)가 있으면 그걸 켜고, 없으면 받은 팩을 골라두되 꺼둠.
 * 이미 iris.properties 가 있으면(사용자가 고른 설정) 건드리지 않는다.
 */
function initIris(minecraftDir, shaderFile) {
    const p = path.join(minecraftDir, 'config', 'iris.properties');
    if (fs.existsSync(p)) return;
    const ours = 'GeunbonShaders.zip';
    const hasOurs = fs.existsSync(path.join(minecraftDir, 'shaderpacks', ours));
    if (!hasOurs && !shaderFile) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, hasOurs ? `enableShaders=true\nshaderPack=${ours}\n` : `enableShaders=false\nshaderPack=${shaderFile}\n`, 'utf8');
    if (hasOurs) lowProfile(minecraftDir);
}

/** (12-15) 근본 셰이더 첫 설정을 '낮음'으로: 그림자 1024, 대기 안개 끔 등. 사양 좋은 사람은 게임 안 셰이더 설정에서 올리면 됨. 이미 설정이 있으면 안 건드림 */
const LOW = {
    INFO: '0', shadowMapResolution: '1024', SHADOW_PCF: 'true', SHADOW_COLOR: 'false', SHADOW_VPS: 'false', ENTITY_SHADOWS: 'false',
    BLOCK_ENTITY_SHADOWS: 'false', ENVIRONMENT_REFLECTIONS: 'false', SHADER_AO: 'SHADER_AO_SSAO', VL: 'false', AIR_FOG_COLORED_LIGHT_SHAFTS: 'false',
    WATER_CAUSTICS: 'false', WATER_PARALLAX: 'false', COLORED_LIGHTS: 'false', SHADOW_SSRT: 'false',
};
function lowProfile(minecraftDir) {
    const t = path.join(minecraftDir, 'shaderpacks', 'GeunbonShaders.zip.txt');
    if (fs.existsSync(t)) return;
    try { fs.writeFileSync(t, Object.entries(LOW).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', 'utf8'); } catch (e) {}
}

/** (12-15) 런처 버튼: 셰이더 켜기/끄기. iris.properties 의 enableShaders 만 바꿈 (없으면 근본 셰이더로 새로 씀) */
function shaderState(minecraftDir) {
    const p = path.join(minecraftDir, 'config', 'iris.properties');
    if (!fs.existsSync(p)) return false;
    return /enableShaders\s*=\s*true/.test(fs.readFileSync(p, 'utf8'));
}
function setShader(minecraftDir, on) {
    const p = path.join(minecraftDir, 'config', 'iris.properties');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let s = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : 'shaderPack=GeunbonShaders.zip\n';
    if (/enableShaders\s*=/.test(s)) s = s.replace(/enableShaders\s*=\s*\w+/, `enableShaders=${on}`);
    else s = `enableShaders=${on}\n` + s;
    if (on && !/shaderPack\s*=/.test(s)) s += 'shaderPack=GeunbonShaders.zip\n';
    fs.writeFileSync(p, s, 'utf8');
    if (on) lowProfile(minecraftDir);
    return on;
}

module.exports = { removeMods, ensureExtras, initIris, shaderState, setShader };

/** 깃허브 저장소의 configs/<경로> 를 게임 config/<경로> 로 받아 덮어씀 (Lost Cities 프로필 등, 작은 파일). */
async function ensureConfigs(minecraftDir, rawBase, files, onLog) {
    for (const rel of files || []) {
        try {
            const res = await axios.get(`${rawBase}/configs/${rel}?nocache=${Date.now()}`, { responseType: 'text', timeout: 10000 });
            const dest = path.join(minecraftDir, 'config', ...rel.split('/'));
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2);
            fs.writeFileSync(dest, body, 'utf8');
            onLog(`[설정] ${rel} 적용`);
        } catch (e) {
            onLog(`[설정] ${rel} 실패: ${e.message}`, 'error');
        }
    }
}

module.exports.ensureConfigs = ensureConfigs;
