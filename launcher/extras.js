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
    const mark = path.join(minecraftDir, 'config', 'geunbon_shader_v3.txt');
    if (fs.existsSync(p)) {
        // 12-18 3차: 무기 효과가 근본 셰이더에 맞춰짐 → 한 번만 근본 셰이더로 바꿔 켬 (그 뒤엔 사용자가 끄면 그대로)
        if (!fs.existsSync(mark) && fs.existsSync(path.join(minecraftDir, 'shaderpacks', 'GeunbonShaders.zip'))) {
            let s = fs.readFileSync(p, 'utf8');
            s = /shaderPack\s*=/.test(s) ? s.replace(/shaderPack\s*=.*/, 'shaderPack=GeunbonShaders.zip') : s + 'shaderPack=GeunbonShaders.zip\n';
            s = /enableShaders\s*=/.test(s) ? s.replace(/enableShaders\s*=\s*\w+/, 'enableShaders=true') : 'enableShaders=true\n' + s;
            fs.writeFileSync(p, s, 'utf8');
            lowProfile(minecraftDir);
            try { fs.writeFileSync(mark, 'done\n'); } catch (e) {}
        }
        return;
    }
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


// ------------------------------------------------------------ (12-15) 서버 목록(servers.dat)에 우리 서버 자동 추가
// 아주 작은 NBT 읽기·쓰기 (servers.dat 는 압축 안 된 NBT: { servers: [ {name, ip, ...}, ... ] })
function nbtRead(buf) {
    let o = 0;
    const u8 = () => buf.readUInt8(o++);
    const i16 = () => { const v = buf.readInt16BE(o); o += 2; return v; };
    const i32 = () => { const v = buf.readInt32BE(o); o += 4; return v; };
    const str = () => { const n = buf.readUInt16BE(o); o += 2; const v = buf.toString('utf8', o, o + n); o += n; return v; };
    function payload(t) {
        switch (t) {
            case 1: return { t, v: buf.readInt8(o++) };
            case 2: return { t, v: i16() };
            case 3: return { t, v: i32() };
            case 4: { const v = buf.subarray(o, o + 8); o += 8; return { t, raw: Buffer.from(v) }; }
            case 5: { const v = buf.readFloatBE(o); o += 4; return { t, v }; }
            case 6: { const v = buf.readDoubleBE(o); o += 8; return { t, v }; }
            case 7: { const n = i32(); const v = Buffer.from(buf.subarray(o, o + n)); o += n; return { t, raw: v }; }
            case 8: return { t, v: str() };
            case 9: { const et = u8(); const n = i32(); const items = []; for (let i = 0; i < n; i++) items.push(payload(et)); return { t, et, items }; }
            case 10: { const m = []; for (;;) { const ct = u8(); if (ct === 0) break; const name = str(); m.push([name, payload(ct)]); } return { t, m }; }
            case 11: { const n = i32(); const v = Buffer.from(buf.subarray(o, o + n * 4)); o += n * 4; return { t, n, raw: v }; }
            case 12: { const n = i32(); const v = Buffer.from(buf.subarray(o, o + n * 8)); o += n * 8; return { t, n, raw: v }; }
            default: throw new Error('NBT 형식 ' + t);
        }
    }
    const rt = u8(); if (rt !== 10) throw new Error('루트가 compound 아님');
    str();
    return payload(10);
}
function nbtWrite(root) {
    const parts = [];
    const b = n => { const x = Buffer.alloc(n); parts.push(x); return x; };
    const s = v => { const d = Buffer.from(v, 'utf8'); b(2).writeUInt16BE(d.length); parts.push(d); };
    function payload(p) {
        switch (p.t) {
            case 1: b(1).writeInt8(p.v); break;
            case 2: b(2).writeInt16BE(p.v); break;
            case 3: b(4).writeInt32BE(p.v); break;
            case 4: parts.push(p.raw); break;
            case 5: b(4).writeFloatBE(p.v); break;
            case 6: b(8).writeDoubleBE(p.v); break;
            case 7: b(4).writeInt32BE(p.raw.length); parts.push(p.raw); break;
            case 8: s(p.v); break;
            case 9: b(1).writeUInt8(p.items.length ? p.et : (p.et || 0)); b(4).writeInt32BE(p.items.length); p.items.forEach(payload); break;
            case 10: for (const [k, v] of p.m) { b(1).writeUInt8(v.t); s(k); payload(v); } b(1).writeUInt8(0); break;
            case 11: case 12: b(4).writeInt32BE(p.n); parts.push(p.raw); break;
        }
    }
    b(1).writeUInt8(10); s(''); payload(root);
    return Buffer.concat(parts);
}
/** servers.dat 맨 앞에 우리 서버를 넣음 (이미 같은 주소가 있으면 그대로, 주소가 바뀌었으면 고침). 실패해도 게임 실행엔 영향 없음 */
function ensureServerEntry(minecraftDir, name, addr, onLog) {
    try {
        const p = path.join(minecraftDir, 'servers.dat');
        let root = { t: 10, m: [] };
        if (fs.existsSync(p)) root = nbtRead(fs.readFileSync(p));
        let list = root.m.find(([k]) => k === 'servers');
        if (!list) { list = ['servers', { t: 9, et: 10, items: [] }]; root.m.push(list); }
        const items = list[1].items;
        const get = (c, k) => { const e = c.m.find(([n]) => n === k); return e ? e[1].v : undefined; };
        const ours = items.find(c => get(c, 'name') === name);
        if (items.some(c => get(c, 'ip') === addr) && (!ours || get(ours, 'ip') === addr)) return;
        if (ours) { const e = ours.m.find(([n]) => n === 'ip'); if (e) e[1].v = addr; else ours.m.push(['ip', { t: 8, v: addr }]); }
        else items.unshift({ t: 10, m: [['name', { t: 8, v: name }], ['ip', { t: 8, v: addr }]] });
        list[1].et = 10;
        if (fs.existsSync(p)) fs.copyFileSync(p, p + '.bak');
        fs.writeFileSync(p, nbtWrite(root));
        onLog && onLog(`[서버 목록] ${name} (${addr}) 추가`);
    } catch (e) { onLog && onLog(`[서버 목록] 추가 실패: ${e.message}`, 'error'); }
}

module.exports = { removeMods, ensureExtras, initIris, shaderState, setShader, ensureServerEntry };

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
