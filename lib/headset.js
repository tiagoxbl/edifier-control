import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as P from './protocol.js';

const {Cmd} = P;
const SETTERS = new Set(Object.keys(Cmd).filter(k => k.endsWith('_SET')).map(k => Cmd[k]));
const REPLY_TIMEOUT = 1200;
// O fone ignora em silêncio dois C1 com menos de ~1,25 s entre eles.
const ANC_INTERVAL = 1400;
const BATTERY_INTERVAL = 300;
const RETRY_DELAYS = [1500, 3000, 5000, 10000, 20000];

Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async', 'write_bytes_finish');

// Uma sessão de controle com o fone. Estado público em `state`; `onChanged` avisa a interface.
export class Headset {
    constructor(bluez, device, onChanged) {
        this._bluez = bluez;
        this.device = device;
        this._onChanged = onChanged;
        this._timers = new Set();
        this._latest = new Map();
        this._firstVersion = device.advertisedVersion ?? 1;
        this._reset('connecting');
        this._run();
    }

    _reset(status) {
        this.state = {
            status,             // connecting | ready | failed | unsupported | recovering
            message: null,
            rejectedMode: null, // modo de ruído que o fone não aceitou
            error: null,
            battery: null,
            firmware: null,
            anc: null,          // {group, mode, level}
            ldac: null,
            hdCodec: null,      // {index, lhdc} quando o LDAC é controlado por 0x91/0x92
            eq: null,
            bands: null,
            functions: null,
            version: null,
            xor: false,
        };
        this._raw = new Map();
    }

    _notify() {
        if (!this._destroyed)
            this._onChanged();
    }

    _sleep(ms) {
        if (this._destroyed)
            return Promise.resolve();
        return new Promise(resolve => {
            const timer = {resolve};
            timer.id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._timers.delete(timer);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            this._timers.add(timer);
        });
    }

    // ---------------------------------------------------------------------- conexão

    async _run() {
        if (!this.device.hasControl) {
            this._reset('unsupported');
            this._notify();
            return;
        }
        for (let attempt = 0; !this._destroyed; attempt++) {
            let error = null;
            try {
                await this._openAndServe(() => (attempt = 0));
            } catch (e) {
                error = e;
            }
            this._close();
            if (this._destroyed)
                return;
            if (attempt >= RETRY_DELAYS.length) {
                this._reset('failed');
                this.state.error = error?.message ?? null;
                this._notify();
                return;
            }
            this._reset('connecting');
            this._notify();
            await this._sleep(RETRY_DELAYS[attempt]);
        }
    }

    retry() {
        if (this.state.status !== 'failed')
            return;
        this._reset('connecting');
        this._notify();
        this._run();
    }

    // Só retorna (ou lança) quando a conexão termina.
    async _openAndServe(onReady) {
        const fd = await this._bluez.openControl(this.device.path);
        if (this._destroyed) {
            GLib.close(fd);
            return;
        }
        const socket = Gio.Socket.new_from_fd(fd);
        const link = {
            socket,
            stream: socket.connection_factory_create_connection(),
            cancellable: new Gio.Cancellable(),
            pending: null,
            chain: Promise.resolve(),
            decoder: new P.Decoder(this._firstVersion),
        };
        this._link = link;

        const reading = this._readLoop(link);
        reading.catch(() => {});
        await Promise.race([this._handshake(link), reading.then(() => {
            throw new Error('o fone encerrou o canal de controle');
        })]);
        onReady();
        this.state.status = 'ready';
        this._notify();
        this._pollBattery(link);
        await reading;
    }

    _close() {
        const link = this._link;
        if (!link)
            return;
        this._link = null;
        link.cancellable.cancel();
        link.pending?.(null);
        try {
            link.stream.close(null);
        } catch {
            // já fechado
        }
        this._bluez.closeControl(this.device.path);
    }

    async _readLoop(link) {
        const input = link.stream.get_input_stream();
        for (;;) {
            const bytes = await input.read_bytes_async(1024, GLib.PRIORITY_DEFAULT, link.cancellable);
            if (bytes.get_size() === 0)
                return;
            for (const frame of link.decoder.feed(bytes.toArray()))
                this._onFrame(link, frame);
        }
    }

    _onFrame(link, {cmd, payload, ack}) {
        const data = this.state.xor ? P.xorBytes(payload) : payload;
        this._raw.set(cmd, data);
        if (cmd === Cmd.DEVICES_QUERY)
            this._bluez.log(`← ad: ${P.maskDevices(data, this.device.pcAddress)}`);
        else if (Date.now() < (this._traceUntil ?? 0) && cmd !== Cmd.MAC_QUERY)
            this._bluez.log(`← ${P.hex([cmd])}${ack ? ' (ack)' : ''}: ${P.hex(data)}`);
        if (this.state.version && !ack && this._apply(cmd, data))
            this._notify();
        link.pending?.(data, cmd);
    }

    // Uma requisição por vez: o protocolo não tem identificador. Resolve null se não houver resposta.
    _request(cmd, payload = []) {
        const link = this._link;
        if (!link)
            return Promise.resolve(null);
        const result = link.chain.then(() => this._exchange(link, cmd, payload));
        link.chain = result.catch(() => {});
        return result;
    }

    async _exchange(link, cmd, payload) {
        if (link !== this._link)
            return null;
        const reply = new Promise(resolve => {
            const finish = value => {
                link.pending = null;
                GLib.source_remove(timer.id);
                this._timers.delete(timer);
                resolve(value);
            };
            const timer = {resolve: () => resolve(null)};
            timer.id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPLY_TIMEOUT, () => {
                link.pending = null;
                this._timers.delete(timer);
                resolve(null);
                return GLib.SOURCE_REMOVE;
            });
            this._timers.add(timer);
            link.pending = (data, replyCmd) => {
                if (data === null || replyCmd === cmd)
                    finish(data);
            };
        });
        if (SETTERS.has(cmd)) {
            this._traceUntil = Date.now() + 4000;
            this._bluez.log(`→ ${P.hex([cmd])}: ${P.hex(payload)}`);
        }
        const frame = P.encode({version: link.decoder.version, xor: this.state.xor}, cmd, payload);
        await link.stream.get_output_stream().write_bytes_async(
            new GLib.Bytes(Uint8Array.from(frame)), GLib.PRIORITY_DEFAULT, link.cancellable);
        return reply;
    }

    async _handshake(link) {
        // As consultas não têm payload, então servem para achar a versão antes de saber do XOR.
        const other = this._firstVersion === 1 ? 2 : 1;
        let functions = null;
        for (const version of [this._firstVersion, other]) {
            link.decoder = new P.Decoder(version);
            functions = await this._request(Cmd.FUNCTION_QUERY);
            if (functions)
                break;
        }
        if (!functions) {
            // Uma tentativa malsucedida pode travar o fone à espera de bytes; inverte na próxima.
            this._firstVersion = other;
            throw new Error('o fone não respondeu ao protocolo da Edifier');
        }
        this._firstVersion = link.decoder.version;

        const mac = await this._request(Cmd.MAC_QUERY);
        const xor = P.detectXor(this.device.address, mac, functions);
        Object.assign(this.state, {
            xor,
            version: link.decoder.version,
            functions: xor ? P.xorBytes(functions) : functions,
        });
        this._raw.set(Cmd.FUNCTION_QUERY, this.state.functions);

        const ldacQuery = P.hasHdCodec(this.state.functions) ? Cmd.HD_CODEC_QUERY : Cmd.LDAC_QUERY;
        for (const cmd of [Cmd.BATTERY_QUERY, Cmd.VERSION_QUERY, Cmd.ANC_QUERY, ldacQuery,
            Cmd.EQ_QUERY, Cmd.CUSTOM_EQ_QUERY])
            await this._request(cmd);
    }

    async _pollBattery(link) {
        for (;;) {
            await this._sleep(BATTERY_INTERVAL * 1000);
            if (this._destroyed || link !== this._link)
                return;
            await this._request(Cmd.BATTERY_QUERY).catch(() => {});
        }
    }

    _apply(cmd, p) {
        const s = this.state;
        switch (cmd) {
        case Cmd.BATTERY_QUERY:
            if (p.length && (p[0] & 0x7F) <= 100)
                s.battery = p[0] & 0x7F;
            return true;
        case Cmd.VERSION_QUERY:
            s.firmware = p.join('.');
            return true;
        case Cmd.ANC_QUERY: {
            const anc = P.parseAnc(s.version, p, s.functions);
            if (!anc)
                return false;
            // Fora do modo ambiente o V2 não informa o nível; mantém o último conhecido.
            anc.level ??= s.anc?.level ?? P.AMBIENT_DEFAULT;
            s.anc = anc;
            return true;
        }
        case Cmd.LDAC_QUERY:
            if (p.length)
                s.ldac = p[0];
            return true;
        case Cmd.HD_CODEC_QUERY:
            s.hdCodec = P.parseHdCodec(p);
            s.ldac = s.hdCodec?.ldac ?? null;
            return true;
        case Cmd.EQ_QUERY:
            if (p.length)
                s.eq = p[0];
            return true;
        case Cmd.CUSTOM_EQ_QUERY:
            s.bands = P.parseCustomEq(s.version, p);
            return true;
        }
        return false;
    }

    // ---------------------------------------------------------------------- comandos

    // Enquanto uma alteração está em andamento, guarda só a mais recente de cada tipo.
    async _applyLatest(key, task) {
        const busy = this._latest.has(key);
        this._latest.set(key, task);
        if (busy)
            return;
        try {
            for (let next = task; next;) {
                await next();
                const queued = this._latest.get(key);
                next = queued === next ? null : queued;
            }
        } catch (e) {
            if (!this._destroyed)
                console.warn(`Edifier Control: ${e.message}`);
        } finally {
            this._latest.delete(key);
        }
    }

    // Envia e relê até o fone aceitar: ele ignora comandos de vez em quando.
    async _set(key, setCmd, payload, queryCmd, accepted) {
        const last = this._latest.get(key);
        for (let i = 0; i < 3; i++) {
            if (i)
                await this._sleep(500);
            await this._request(setCmd, payload);
            await this._request(queryCmd);
            if (accepted())
                break;
            if (this._latest.get(key) !== last)
                return;     // já há outro pedido na fila
        }
        this._notify();
    }

    setAnc(mode, level = null) {
        this._applyLatest('anc', async () => {
            const {version, anc} = this.state;
            if (!anc)
                return;
            const adjustable = P.ancModes(anc.group).find(m => m.id === mode)?.adjustable;
            this.state.rejectedMode = null;
            // O fone ignora comandos de vez em quando, por isso insiste. O V25 só entra no modo
            // ambiente sem o nível; já dentro dele, aceita o nível.
            const l = adjustable ? level ?? anc.level : null;
            const levels = !adjustable ? [null, null, null]
                : anc.mode === mode ? [l, l, l]
                    : version === 1 ? [l, null, l] : [null, null, l];
            const last = this._latest.get('anc');
            for (const value of levels) {
                await this._sleep(Math.max(1, (this._ancReady ?? 0) - Date.now()));
                await this._request(Cmd.ANC_SET, P.ancSetPayload(version, anc.group, mode, value));
                await this._request(Cmd.ANC_QUERY);
                this._ancReady = Date.now() + ANC_INTERVAL;
                const now = this.state.anc;
                if (now?.mode === mode && (level === null || now.level === level)) {
                    this._notify();
                    return;
                }
                if (this._latest.get('anc') !== last)
                    return;     // já há outro pedido na fila
            }
            this._notify();
            if (this.state.anc?.mode === mode)
                return;
            if (this.state.status === 'ready') {
                this.state.rejectedMode = mode;
                this._notify();
            }
        });
    }

    // O fone reinicia ao receber isto; quem chama cuida da reconexão (Bluez.recover).
    async setLdac(mode) {
        const hd = this.state.hdCodec;
        try {
            for (let i = 0; i < 3 && this._link; i++) {
                const reply = await (hd
                    ? this._request(Cmd.HD_CODEC_SET, [hd.index, mode, hd.lhdc])
                    : this._request(Cmd.LDAC_SET, [mode]));
                if (reply)
                    break;
            }
        } catch {
            // A conexão pode cair antes da resposta.
        }
    }

    // Encerra a sessão, mas mantém o objeto para a interface mostrar o andamento.
    suspend(message) {
        this._stop();
        this._reset('recovering');
        this.state.message = message;
        this._onChanged();
    }

    setEq(preset) {
        this._applyLatest('eq', async () => {
            await this._set('eq', Cmd.EQ_SET, [preset], Cmd.EQ_QUERY,
                () => this.state.eq === preset);
            if (this.state.bands)
                await this._request(Cmd.CUSTOM_EQ_QUERY);
        });
    }

    setBand(index, gain) {
        this._applyLatest(`band${index}`, async () => {
            const band = this.state.bands?.[index];
            if (band)
                {
                await this._set(`band${index}`, Cmd.CUSTOM_EQ_SET, P.bandSetPayload(band, gain),
                    Cmd.CUSTOM_EQ_QUERY, () => this.state.bands?.[index].gain === gain);
            }
        });
    }

    // Texto para relatar problemas. Só consultas; MAC e nome do fone ficam de fora.
    async diagnostics() {
        const s = this.state;
        const lines = [
            'Edifier Control 0.6',
            `estado: ${s.status}${s.error ? ` (${s.error})` : ''}`,
            `protocolo: V${s.version ?? '?'} xor=${s.xor} firmware=${s.firmware ?? '?'}`,
            `codec no PC: ${this.device.codec ?? '?'}`,
            'respostas:',
        ];
        if (this._link && P.hasMultipoint(s.functions)) {
            await this._request(Cmd.MULTIPOINT_QUERY).catch(() => {});
            await this._request(Cmd.DEVICES_QUERY).catch(() => {});
            await this._sleep(700).catch(() => {});     // a lista pode vir em várias respostas
        }
        for (const [name, cmd] of Object.entries(Cmd)) {
            if (name.endsWith('_QUERY') && cmd !== Cmd.MAC_QUERY && cmd !== Cmd.DEVICES_QUERY) {
                const raw = this._raw.get(cmd);
                // Depois das bandas vem o nome que o usuário deu ao EQ.
                lines.push(`  ${name}: ${raw ? P.hex(raw.slice(0, 42)) : 'sem resposta'}`);
            }
        }
        lines.push('registro:', ...this._bluez.trace.map(t => `  ${t}`));
        lines.push('serviços:', ...this.device.uuids.map(u => `  ${u}`));
        return lines.join('\n');
    }

    destroy() {
        this._stop();
        this._onChanged = () => {};
    }

    _stop() {
        this._destroyed = true;
        this._close();
        for (const timer of this._timers) {
            GLib.source_remove(timer.id);
            timer.resolve();
        }
        this._timers.clear();
    }
}
