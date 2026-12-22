import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {describeCodec} from './protocol.js';

const BLUEZ = 'org.bluez';
const PROFILE_PATH = '/org/gnome/shell/extensions/edifiercontrol/profile';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const TRANSPORT = 'org.bluez.MediaTransport1';
// Tempo para o fone desligar, voltar e (se preciso) ser posto em modo de pareamento.
const SEARCH_TIMEOUT = 120;
const EDIFIER_COMPANY_ID = 0x07E0;
const WATCHED = ['Connected', 'UUIDs', 'Alias', 'ServicesResolved', 'Codec', 'Configuration', 'State'];

export const CONTROL_UUID = 'edf00000-edfe-dfed-fedf-edfedfedfedf';

const PROFILE_XML = `<node><interface name="org.bluez.Profile1">
  <method name="Release"/>
  <method name="NewConnection">
    <arg type="o" direction="in"/><arg type="h" direction="in"/><arg type="a{sv}" direction="in"/>
  </method>
  <method name="RequestDisconnection"><arg type="o" direction="in"/></method>
</interface></node>`;

Gio._promisify(Gio.DBusConnection.prototype, 'call', 'call_finish');

// Acompanha o fone Edifier conectado e abre o canal RFCOMM de controle por meio do BlueZ.
// Codec negociado com o computador, ou null se não houver áudio.
function codecOf(objects, path) {
    const t = objects.map(([, ifaces]) => ifaces[TRANSPORT])
        .find(x => x?.Device === path && /^0000110[ab]/i.test(x.UUID ?? ''));
    return t ? describeCodec(t.Codec, Array.from(t.Configuration ?? [])) : null;
}

export class Bluez {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._bus = Gio.DBus.system;
        this._cancellable = new Gio.Cancellable();
        this._waiting = null;
        this._profile = null;
        this._refreshId = 0;
        this._sleeps = new Map();
        this.trace = [];     // últimos comandos e eventos, para o diagnóstico

        this._objectId = this._bus.register_object(PROFILE_PATH,
            Gio.DBusNodeInfo.new_for_xml(PROFILE_XML).interfaces[0],
            this._onProfileCall.bind(this), null, null);

        const watch = (iface, signal, arg0, cb) => this._bus.signal_subscribe(
            BLUEZ, iface, signal, null, arg0, Gio.DBusSignalFlags.NONE, cb);
        const queue = () => this.queueRefresh();
        const onProps = (_c, _s, _p, _i, _n, params) => {
            const changed = params.get_child_value(1);
            if (WATCHED.some(k => changed.lookup_value(k, null)))
                queue();
        };
        this._subs = [
            watch(PROPERTIES, 'PropertiesChanged', DEVICE, onProps),
            watch(PROPERTIES, 'PropertiesChanged', TRANSPORT, onProps),
            watch(OBJECT_MANAGER, 'InterfacesAdded', null, queue),
            watch(OBJECT_MANAGER, 'InterfacesRemoved', null, queue),
        ];
        this._watchId = Gio.bus_watch_name_on_connection(this._bus, BLUEZ,
            Gio.BusNameWatcherFlags.NONE, queue, () => {
                this._profile = null;
                this._onChanged(null);
            });
    }

    _call(path, iface, method, params = null, timeout = -1) {
        return this._bus.call(BLUEZ, path, iface, method, params, null,
            Gio.DBusCallFlags.NONE, timeout, this._cancellable);
    }

    log(text) {
        this.trace.push(`${new Date().toTimeString().slice(0, 8)} ${text}`);
        this.trace.splice(0, this.trace.length - 60);
    }

    async _objects() {
        const reply = await this._call('/', OBJECT_MANAGER, 'GetManagedObjects');
        return reply.recursiveUnpack()[0];
    }

    queueRefresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._refreshId = 0;
            this._refresh().catch(e => {
                if (!this._cancellable.is_cancelled())
                    console.warn(`Edifier Control: ${e.message}`);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh() {
        const objects = Object.entries(await this._objects());

        let device = null;
        for (const [path, ifaces] of objects) {
            const d = ifaces[DEVICE];
            if (!d?.Connected)
                continue;
            const uuids = (d.UUIDs ?? []).map(u => u.toLowerCase());
            const hasControl = uuids.includes(CONTROL_UUID);
            const isEdifier = hasControl || /edifier/i.test(d.Name ?? d.Alias ?? '');
            // Prefere o dispositivo com o canal de controle (o par BLE do fone pode aparecer à parte).
            if (isEdifier && (!device || hasControl && !device.hasControl)) {
                device = {
                    path, uuids, hasControl,
                    address: d.Address,
                    pcAddress: objects.find(([p]) => p === d.Adapter)?.[1][ADAPTER]?.Address ?? null,
                    name: d.Alias ?? d.Name ?? 'Edifier',
                    codec: null,
                    advertisedVersion: null,
                };
            }
        }

        if (device)
            device.codec = codecOf(objects, device.path);
        const summary = device ? `conectado, áudio ${device.codec ?? '-'}` : 'desconectado';
        if (summary !== this._summary)
            this.log(summary);
        this._summary = summary;

        for (const [, ifaces] of device ? objects : []) {
            // Anúncio BLE do fone: MAC clássico[6] … versão, criptografia.
            const ad = ifaces[DEVICE]?.ManufacturerData?.[EDIFIER_COMPANY_ID];
            const bytes = ad ? Array.from(ad.recursiveUnpack?.() ?? ad) : [];
            const mac = bytes.slice(0, 6).map(b => b.toString(16).padStart(2, '0')).join(':');
            if (bytes.length >= 8 && mac.toUpperCase() === device.address)
                device.advertisedVersion = bytes.at(-2) <= 1 ? 1 : 2;
        }
        this._onChanged(device);
    }

    async _registerProfile() {
        this._profile ??= this._call('/org/bluez', 'org.bluez.ProfileManager1', 'RegisterProfile',
            new GLib.Variant('(osa{sv})', [PROFILE_PATH, CONTROL_UUID, {
                Name: new GLib.Variant('s', 'Edifier Control'),
                Role: new GLib.Variant('s', 'client'),
                AutoConnect: new GLib.Variant('b', false),
            }]));
        try {
            await this._profile;
        } catch (e) {
            this._profile = null;
            throw e;
        }
    }

    // Devolve o descritor do socket RFCOMM de controle.
    async openControl(path) {
        await this._registerProfile();
        this._waiting?.reject(new Error('substituído por nova conexão'));
        const fd = new Promise((resolve, reject) => {
            this._waiting = {path, resolve, reject};
        });
        fd.catch(() => {});
        try {
            await this._call(path, DEVICE, 'ConnectProfile',
                new GLib.Variant('(s)', [CONTROL_UUID]), 15000);
        } catch (e) {
            this._waiting?.reject(e);
            this._waiting = null;
        }
        return fd;
    }

    closeControl(path) {
        this._call(path, DEVICE, 'DisconnectProfile',
            new GLib.Variant('(s)', [CONTROL_UUID])).catch(() => {});
    }

    _sleep(ms) {
        return new Promise((resolve, reject) => {
            const id = setTimeout(() => {
                this._sleeps.delete(id);
                resolve();
            }, ms);
            this._sleeps.set(id, reject);
        });
    }

    // Consulta o dispositivo a cada segundo até `test` valer; false se o tempo acabar.
    async _until(path, seconds, test) {
        for (let i = 0; i < seconds; i++) {
            const device = (await this._objects())[path]?.[DEVICE];
            if (test(device))
                return true;
            await this._sleep(1000);
        }
        return false;
    }

    async _tryConnect(path) {
        try {
            await this._call(path, DEVICE, 'Connect', null, 30000);
        } catch (e) {
            this.log(`Connect: ${e.message}`);
        }
        // Com a chave recusada, a conexão pode subir e cair logo depois.
        await this._sleep(3000);
        return this._until(path, 1, d => d?.Connected);
    }

    // Trocar o codec faz o fone reiniciar e esquecer o computador. Tenta reconectar e, se não der,
    // refaz o pareamento. O antigo só é removido depois de o fone aparecer numa busca, isto é,
    // quando já está em modo de pareamento; sem isso, nada é apagado.
    // Devolve 'kept' | 'reconnected' | 'paired' | 'not-found' | 'failed'.
    // `codecOk` diz se o codec negociado já serve; se o fone não cair e não servir, reconecta,
    // porque o codec só é negociado de novo na conexão.
    async recover(path, codecOk, onStep) {
        if (!await this._until(path, 10, d => !d?.Connected)) {
            const codec = codecOf(Object.entries(await this._objects()), path);
            this.log(`fone não caiu, áudio ${codec ?? '-'}`);
            if (codecOk(codec))
                return 'kept';
            await this._call(path, DEVICE, 'Disconnect', null, 15000);
        }
        this.log('fone desconectou');
        for (const delay of [5000, 4000]) {
            await this._sleep(delay);
            if (await this._until(path, 1, d => d?.Connected) || await this._tryConnect(path))
                return 'reconnected';
        }

        onStep();
        const adapter = path.slice(0, path.lastIndexOf('/'));
        let alias = null;
        await this._call(adapter, ADAPTER, 'SetDiscoveryFilter',
            new GLib.Variant('(a{sv})', [{Transport: new GLib.Variant('s', 'bredr')}]));
        await this._call(adapter, ADAPTER, 'StartDiscovery');
        try {
            let found = null;
            await this._until(path, SEARCH_TIMEOUT, d => {
                found = d?.Connected || d?.RSSI !== undefined ? d : null;
                return found;
            });
            if (!found)
                return 'not-found';
            if (found.Connected)
                return 'reconnected';
            this.log(`fone encontrado, pareado=${found.Paired}`);
            if (found.Paired) {
                alias = found.Alias !== found.Name ? found.Alias : null;
                await this._call(adapter, ADAPTER, 'RemoveDevice', new GLib.Variant('(o)', [path]));
                if (!await this._until(path, 60, d => d))
                    return 'failed';
            }
        } finally {
            // Sem o cancelável: a busca não pode ficar ligada depois que a extensão sair.
            this._bus.call(BLUEZ, adapter, ADAPTER, 'StopDiscovery', null, null,
                Gio.DBusCallFlags.NONE, -1, null).catch(() => {});
        }

        try {
            await this._call(path, DEVICE, 'Pair', null, 60000);
        } catch (e) {
            this.log(`Pair: ${e.message}`);
            return 'failed';
        }
        const set = (key, value) => this._call(path, PROPERTIES, 'Set',
            new GLib.Variant('(ssv)', [DEVICE, key, value]));
        await set('Trusted', new GLib.Variant('b', true));
        if (alias)
            await set('Alias', new GLib.Variant('s', alias));
        return await this._tryConnect(path) ? 'paired' : 'failed';
    }

    _onProfileCall(_conn, _sender, _path, _iface, method, params, invocation) {
        if (method === 'NewConnection') {
            const [path, index] = params.deepUnpack();
            const fd = invocation.get_message().get_unix_fd_list().get(index);
            if (this._waiting?.path === path) {
                this._waiting.resolve(fd);
                this._waiting = null;
            } else {
                GLib.close(fd);
            }
        }
        // RequestDisconnection: o BlueZ fecha o socket em seguida e a leitura termina sozinha.
        invocation.return_value(null);
    }

    destroy() {
        this._cancellable.cancel();
        for (const [id, reject] of this._sleeps) {
            clearTimeout(id);
            reject(new Error('encerrado'));
        }
        this._sleeps.clear();
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        this._subs.forEach(id => this._bus.signal_unsubscribe(id));
        Gio.bus_unwatch_name(this._watchId);
        this._waiting?.reject(new Error('encerrado'));
        this._waiting = null;
        if (this._profile) {
            this._bus.call(BLUEZ, '/org/bluez', 'org.bluez.ProfileManager1', 'UnregisterProfile',
                new GLib.Variant('(o)', [PROFILE_PATH]), null, Gio.DBusCallFlags.NONE, -1, null)
                .catch(() => {});
        }
        this._bus.unregister_object(this._objectId);
        this._onChanged = () => {};
    }
}
