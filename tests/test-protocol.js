// gjs -m tests/test-protocol.js
import System from 'system';
import * as P from '../lib/protocol.js';

let failed = 0;
const eq = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
        failed++;
        print(`FALHOU ${name}\n  obtido   ${JSON.stringify(got)}\n  esperado ${JSON.stringify(want)}`);
    }
};
const bytes = h => h.replace(/ /g, '').match(/../g).map(x => parseInt(x, 16));
const V1 = {version: 1, xor: false};
const V2 = {version: 2, xor: false};

// Capturas reais do W820NB Double Gold (mEDIFIER/doc/KnownCommands).
eq('v1 anc', P.encode(V1, 0xC1, [2]), bytes('AA02C1022188'));
eq('v1 ambiente', P.encode(V1, 0xC1, P.ancSetPayload(1, 3, 3, 9)), bytes('AA03C103092193'));
eq('v1 ldac 96k', P.encode(V1, 0x49, [2]), bytes('AA0249022110'));
eq('v1 consulta ldac', P.encode(V1, 0x48), bytes('AA0148210C'));
eq('v1 eq rock', P.encode(V1, 0xC4, [3]), bytes('AA02C403218C'));
// Exemplo do EdifierReverse, conferido em aparelho V2.
eq('v2 consulta ldac', P.encode(V2, 0x48), bytes('AAEC480000DE'));

const d1 = new P.Decoder(1);
eq('v1 fragmentado', d1.feed(bytes('00 BB03CC01')), []);
eq('v1 remontado + colado', d1.feed(bytes('0621AA BB024801211F CC02C40321AE')), [
    {cmd: 0xCC, payload: [1, 6], ack: false},
    {cmd: 0x48, payload: [1], ack: false},
    {cmd: 0xC4, payload: [3], ack: true},
]);
eq('v1 soma errada', d1.feed(bytes('BB0248012120 BB024801211F')).length, 1);

const reply2 = (cmd, payload, xor) => {
    const f = P.encode({version: 2, xor}, cmd, payload);
    f[0] = 0xBB;
    f[f.length - 1] = f[f.length - 1] + 0x11 & 0xFF;
    return f;
};
const d2 = new P.Decoder(2);
eq('v2 ida e volta', d2.feed([...reply2(0xCC, [16, 4, 6], false), ...reply2(0xD0, [80], true)]), [
    {cmd: 0xCC, payload: [16, 4, 6], ack: false},
    {cmd: 0xD0, payload: [80 ^ 0xA5], ack: false},
]);

const mac = [0xAA, 0xBB, 0xCC, 1, 2, 3];
eq('xor não', P.detectXor('AA:BB:CC:01:02:03', mac, null), false);
eq('xor sim', P.detectXor('AA:BB:CC:01:02:03', P.xorBytes(mac), null), true);
eq('xor pelo d8', P.detectXor('AA:BB:CC:01:02:03', null, [0xA5, 0xA5, 0xA4, 0]), true);

eq('grupo 16', P.ancModes(16).map(m => m.label), ['Alto', 'Médio', 'Vento', 'Ambiente', 'Desligado']);
eq('grupo desconhecido', P.ancModes(200), []);
for (let g = 1; g <= 51; g++)
    P.ancModes(g);
eq('anc v2', P.parseAnc(2, [16, 1], []), {group: 16, mode: 1, level: null});
eq('anc v1', P.parseAnc(1, [3, 9], null), {group: 3, mode: 3, level: 9});

// Resposta de fábrica do ES850NB: 100/2000/4000/8000 Hz, ganho 6.
const factory = bytes('08 04 000000640607 010007D00607 02000FA00607 03001F400607');
const bands = P.parseCustomEq(2, factory);
eq('bandas', bands.map(b => [b.freq, b.gain]), [[100, 6], [2000, 6], [4000, 6], [8000, 6]]);
eq('grava banda', P.bandSetPayload(bands[1], 20), bytes('010007D00C07'));
eq('bandas curtas', P.parseCustomEq(2, factory.slice(0, 20)), null);

// Diagnóstico real de um W820NB Plus V25, firmware 1.0.5.
const d8 = bytes('01010104010101010003010100370100 1f7000009400210000 0000');
eq('v25 hd', P.hasHdCodec(d8), true);
eq('v25 ldac', P.parseHdCodec([8, 1]), {index: 8, ldac: 1, lhdc: 0xFF});
eq('v25 eq 3', P.eqGroup(d8).names[3], 'Graves');
eq('v25 bandas', P.parseCustomEq(2, bytes(
    '0a04000000640607010003e80607 02000bb80607030017700607 00000000')).map(b => b.freq),
[100, 1000, 3000, 6000]);
// Gravação do M90 (edifier-speakers-ble), mesma família de comando.
eq('hd set', P.encode(V2, 0x92, [0x0E, 1, 0xFF]), bytes('AAEC9200030E01FF39'));

eq('aparelhos sem dados pessoais', P.maskDevices(
    [2, 1, 0x7F, 0xAB, 0xCD, 0xEF, 0x99, 0x88, 5, ...Array.from('Fone1', c => c.charCodeAt(0)), 0, 0xF1, 9],
    '7F:AB:CD:EF:99:88'), '02 01 <pc> 05 <nome 5> 00 xx 09');
eq('v25 dois aparelhos', P.hasMultipoint(d8), true);
eq('codec ldac', P.describeCodec(0xFF, [0x2D, 1, 0, 0, 0xAA, 0, 0x04, 1]), 'LDAC 96 kHz');
eq('codec sbc', P.describeCodec(0), 'SBC');

print(failed ? `${failed} falha(s)` : 'ok');
System.exit(failed ? 1 : 0);
