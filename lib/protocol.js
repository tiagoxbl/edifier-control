// Protocolo de controle dos fones Edifier. Módulo puro (sem GLib/Shell), testável com gjs.
//
// Fontes: mEDIFIER (capturas do W820NB), EdifierReverse e BudsLink (app ConneX).
//
//   V1: AA len cmd payload… soma16      len = 1 + payload; soma16 = 0x2019 + bytes
//   V2: AA EC cmd len16 payload… soma8  payload opcionalmente em XOR 0xA5
//
// Respostas começam com BB (valor) ou CC (confirmação).

export const Cmd = {
    CUSTOM_EQ_QUERY: 0x43,
    CUSTOM_EQ_SET: 0x44,
    LDAC_QUERY: 0x48,
    LDAC_SET: 0x49,
    ANC_SET: 0xC1,
    EQ_SET: 0xC4,
    VERSION_QUERY: 0xC6,
    MAC_QUERY: 0xC8,
    ANC_QUERY: 0xCC,
    BATTERY_QUERY: 0xD0,
    EQ_QUERY: 0xD5,
    FUNCTION_QUERY: 0xD8,
    HD_CODEC_QUERY: 0x91,
    HD_CODEC_SET: 0x92,
    MULTIPOINT_QUERY: 0x7C,
    DEVICES_QUERY: 0xAD,
};

const SEND = 0xAA;
const REPLY = 0xBB;
const ACK = 0xCC;
const APP_CODE = 0xEC;
const V1_SEED = 0x2019;
const XOR_KEY = 0xA5;

const sum = (bytes, seed = 0) => bytes.reduce((a, b) => a + b, seed);

export const xorBytes = bytes => bytes.map(b => b ^ XOR_KEY);

export function encode({version, xor}, cmd, payload = []) {
    const data = xor ? xorBytes(payload) : payload;
    if (version === 1) {
        const f = [SEND, data.length + 1, cmd, ...data];
        const s = sum(f, V1_SEED);
        return [...f, s >> 8 & 0xFF, s & 0xFF];
    }
    const f = [SEND, APP_CODE, cmd, data.length >> 8 & 0xFF, data.length & 0xFF, ...data];
    return [...f, sum(f) & 0xFF];
}

// Remonta quadros a partir de um fluxo de bytes. O payload sai como veio, sem desfazer o XOR.
export class Decoder {
    constructor(version) {
        this.version = version;
        this._buf = [];
    }

    feed(bytes) {
        this._buf.push(...bytes);
        const frames = [];
        for (;;) {
            const buf = this._buf;
            const start = buf.findIndex(b => b === REPLY || b === ACK);
            if (start < 0) {
                this._buf = [];
                return frames;
            }
            buf.splice(0, start);

            const v1 = this.version === 1;
            if (buf.length < (v1 ? 5 : 6))
                return frames;
            if (v1 ? buf[1] < 1 : buf[1] !== APP_CODE || buf[3] > 3) {
                buf.shift();
                continue;
            }

            const head = v1 ? 3 : 5;
            const end = v1 ? 2 + buf[1] : 5 + (buf[3] << 8 | buf[4]);
            const total = end + (v1 ? 2 : 1);
            if (buf.length < total)
                return frames;

            const body = buf.slice(0, end);
            const ok = v1
                ? (sum(body, V1_SEED) & 0xFFFF) === (buf[end] << 8 | buf[end + 1])
                : (sum(body) & 0xFF) === buf[end];
            if (!ok) {
                buf.shift();
                continue;
            }
            buf.splice(0, total);
            frames.push({cmd: body[2], payload: body.slice(head), ack: body[0] === ACK});
        }
    }
}

// O app oficial descobre o XOR pelo anúncio BLE, que o BlueZ nem sempre tem. Aqui a resposta
// do MAC (endereço já conhecido) decide; sem ela, um D8 em claro tem muito mais 0x00 que 0xA5.
export function detectXor(address, macReply, functionReply) {
    const mac = address.split(':').map(h => parseInt(h, 16));
    const same = bytes => bytes.length === 6 && bytes.every((b, i) => b === mac[i]);
    if (macReply) {
        if (same(macReply))
            return false;
        if (same(xorBytes(macReply)))
            return true;
    }
    const count = v => (functionReply ?? []).filter(b => b === v).length;
    return count(XOR_KEY) > count(0);
}

// ---------------------------------------------------------------------------- ruído

const M = {
    off: ['Desligado', 'anc-off'],
    std: ['Padrão', 'anc-off'],
    on: ['Ligado', 'anc-on'],
    nc: ['Cancelar', 'anc-on'],
    high: ['Alto', 'anc-on'],
    med: ['Médio', 'anc-on'],
    low: ['Baixo', 'anc-on'],
    broad: ['Amplo', 'anc-on'],
    adapt: ['Adaptativo', 'adaptive'],
    wind: ['Vento', 'anc-wind'],
    amb: ['Ambiente', 'transperancy'],
    ambAdj: ['Ambiente', 'transperancy', true],
    voice: ['Voz', 'transperancy'],
    voiceAdj: ['Voz', 'transperancy', true],
};

// Tabela do app ConneX (EdifierReverse/docs/anc-groups.json). O modo é a posição, a partir de 1.
const ANC_GROUPS = {
    1: 'off nc amb', 2: 'off amb', 3: 'off nc ambAdj', 4: 'amb off',
    5: 'off high med ambAdj', 6: 'std high med ambAdj', 7: 'off on',
    8: 'std high med amb voiceAdj wind', 9: 'std nc', 10: 'std high med amb wind',
    11: 'std med', 12: 'off nc ambAdj', 13: 'std nc ambAdj voice',
    14: 'off voiceAdj med high adapt', 15: 'high med ambAdj std wind',
    16: 'high med wind ambAdj off', 17: 'adapt ambAdj off', 18: 'high med ambAdj off',
    19: 'high med low amb wind off', 20: 'high broad ambAdj off', 21: 'med ambAdj wind',
    22: 'high broad wind ambAdj off', 23: 'on ambAdj off', 24: 'nc ambAdj wind',
    25: 'high med adapt wind ambAdj off', 26: 'high low wind ambAdj off',
    27: 'high med broad wind ambAdj off', 28: 'nc ambAdj off',
    29: 'adapt high med amb wind off', 31: 'high med low ambAdj wind off',
    32: 'adapt high med amb wind off', 33: 'low amb', 34: 'high med wind amb off',
    35: 'nc amb', 36: 'adapt nc amb wind off', 37: 'low off', 38: 'nc off',
    39: 'adapt off', 40: 'on amb off', 41: 'adapt med amb wind off', 42: 'med off',
    43: 'nc amb wind off', 44: 'high med wind amb off', 45: 'high med adapt amb off',
    46: 'adapt high med wind amb off', 47: 'high med wind amb off',
    48: 'adapt high med wind amb off', 49: 'nc adapt amb off', 50: 'nc adapt amb off',
    51: 'high med wind amb off',
};

export const AMBIENT_MIN = 3;
export const AMBIENT_MAX = 9;
export const AMBIENT_DEFAULT = 6;

export function ancModes(group) {
    return (ANC_GROUPS[group] ?? '').split(' ').filter(Boolean).map((key, i) => {
        const [label, icon, adjustable = false] = M[key];
        return {id: i + 1, label, icon, adjustable};
    });
}

// V2 responde [grupo, modo, nível?]; V1 responde [modo, nível?] e o grupo vem do byte 0 do D8.
export function parseAnc(version, payload, functions) {
    if (payload.length < (version === 1 ? 1 : 2))
        return null;
    if (version === 1) {
        // Grupo 3 = desligado / cancelar / ambiente ajustável, o do W820NB capturado.
        const group = (functions?.[0] ?? 0) & 0x0F || 3;
        return {group, mode: payload[0], level: payload[1] ?? null};
    }
    return {group: payload[0], mode: payload[1], level: payload[2] ?? null};
}

export function ancSetPayload(version, group, mode, level = null) {
    const p = version === 1 ? [mode] : [group, mode];
    return level === null ? p : [...p, level];
}

// ---------------------------------------------------------------------- equalização

// Tabela do app ConneX (edifier-connect-next/core/src/tables.rs), pelo byte 13 do D8.
// O código do preset é a posição; `custom` é o que usa as bandas ajustáveis.
const EQ_GROUPS = {
    1: {names: ['Clássico', 'Pop', 'Erudito', 'Rock'], custom: null},
    33: {names: ['Pop', 'Erudito', 'Rock', 'Personalizado'], custom: 3},
    34: {names: ['Clássico', 'Graves', 'Vocal', 'Personalizado'], custom: 3},
    // W820NB Plus V25
    55: {names: ['Clássico', 'Dinâmico', 'Vocal', 'Graves', 'Agudos', 'Personalizado'], custom: 5},
};

export function eqGroup(functions) {
    return EQ_GROUPS[functions?.[13]] ??
        {names: [1, 2, 3, 4].map(n => `Preset ${n}`), custom: null};
}

export const GAIN_MIN = 0;
export const GAIN_MAX = 12;
export const GAIN_FLAT = 6;

// eqIndex → [bandas, bytes por banda, tem byte0]; os demais índices usam 4 bandas de 6 bytes.
const EQ_LAYOUTS = {
    2: [6, 4, false], 3: [6, 6, false], 7: [6, 4, true],
    12: [9, 4, true], 16: [9, 4, false], 17: [10, 4, false],
};

export function parseCustomEq(version, payload) {
    const index = version === 1 ? 1 : payload[0];
    const [count, size, hasByte0] = EQ_LAYOUTS[index] ?? [4, 6, false];
    let pos = version === 1 ? 0 : 2;
    const prefix = hasByte0 ? [payload[pos++]] : [];
    if (payload.length < pos + count * size)
        return null;

    const bands = [];
    for (let i = 0; i < count; i++, pos += size) {
        const raw = payload.slice(pos, pos + size);
        const f = size === 6 ? 2 : 1;
        const freq = raw[f] << 8 | raw[f + 1];
        if (freq < 10 || freq > 24000)
            return null;
        const gain = raw[f + 2] > 127 ? raw[f + 2] - 256 : raw[f + 2];
        bands.push({raw, prefix, freq, gain, gainPos: f + 2});
    }
    return bands;
}

// Reenvia a banda como o fone a informou, trocando só o ganho.
export function bandSetPayload(band, gain) {
    const raw = [...band.raw];
    raw[band.gainPos] = Math.max(GAIN_MIN, Math.min(GAIN_MAX, Math.round(gain)));
    return [...band.prefix, ...raw];
}

// ------------------------------------------------------------------------------ LDAC

// O modo 2 (96 kHz) existe no fone, mas fica fora do menu: não há ganho audível e exige mais do sinal.
export const LDAC_96 = 2;
export const LDAC_MODES = [
    {id: 0, label: 'Desligado'},
    {id: 1, label: '48 kHz'},
];

// Modelos recentes (D8 byte 22, bit 0) trocam 0x48/0x49 por 0x91/0x92: [índice, ldac, lhdc?].
export const hasHdCodec = functions => ((functions?.[22] ?? 0) & 1) === 1;

export function parseHdCodec(p) {
    // Nestes índices a resposta de 2 bytes traz LHDC, não LDAC.
    if (p.length < 2 || p[1] === 0xFF || p.length === 2 && [7, 10, 13].includes(p[0]))
        return null;
    return {index: p[0], ldac: p[1], lhdc: p[2] ?? 0xFF};
}

// Codec que o PipeWire negociou, lido de org.bluez.MediaTransport1.
export function describeCodec(codec, config = []) {
    if (codec === 0x00)
        return 'SBC';
    if (codec === 0x02)
        return 'AAC';
    if (codec !== 0xFF || config.length < 6)
        return null;
    const vendor = config[0] | config[1] << 8 | config[2] << 16 | config[3] << 24;
    const id = config[4] | config[5] << 8;
    if (vendor === 0x012D && id === 0xAA) {
        const rate = {0x20: '44,1', 0x10: '48', 0x08: '88,2', 0x04: '96'}[config[6]];
        return rate ? `LDAC ${rate} kHz` : 'LDAC';
    }
    if (vendor === 0x4F && id === 0x01)
        return 'aptX';
    if (vendor === 0xD7 && id === 0x24)
        return 'aptX HD';
    return 'outro';
}

// O codec negociado corresponde ao modo de LDAC escolhido no fone?
export function codecMatches(mode, codec) {
    if (mode === 0)
        return !codec?.startsWith('LDAC');
    return /^LDAC 4/.test(codec ?? '');
}

// Dois aparelhos ao mesmo tempo (D8 byte 20, bit 7).
export const hasMultipoint = functions => ((functions?.[20] ?? 0) & 0x80) !== 0;

// Lista de aparelhos do fone sem dados pessoais: nomes viram <nome N>, o endereço deste computador
// vira <pc>, e os demais bytes altos (parte dos outros endereços) viram "xx".
export function maskDevices(data, pcAddress) {
    const mac = (pcAddress ?? '').split(':').map(x => parseInt(x, 16));
    const at = (i, m) => m.length === 6 && m.every((b, k) => data[i + k] === b);
    const out = [];
    for (let i = 0; i < data.length;) {
        if (at(i, mac) || at(i, mac.toReversed())) {
            out.push(at(i, mac) ? '<pc>' : '<pc invertido>');
            i += 6;
            continue;
        }
        let end = i;
        while (data[end] >= 0x20 && data[end] <= 0x7E)
            end++;
        if (end - i >= 4) {
            out.push(`<nome ${end - i}>`);
            i = end;
        } else {
            out.push(data[i] <= 0x20 ? hex([data[i]]) : 'xx');
            i++;
        }
    }
    return out.join(' ');
}

export const hex = bytes => bytes.map(b => b.toString(16).padStart(2, '0')).join(' ');
