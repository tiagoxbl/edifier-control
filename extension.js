import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Bluez} from './lib/bluez.js';
import {Headset} from './lib/headset.js';
import {LDAC_MODES, codecMatches} from './lib/protocol.js';
import {EdifierIndicator} from './lib/panel.js';

const RECOVER_TEXT = {
    'not-found': 'O fone não apareceu para parear. O pareamento antigo não foi alterado: coloque o fone ' +
        'em modo de pareamento e conecte-o nas configurações de Bluetooth.',
    'failed': 'Não foi possível parear o fone de novo. Remova-o e pareie nas configurações de Bluetooth.',
};

export default class EdifierControl extends Extension {
    enable() {
        this._recovering = false;
        this._ldacTarget = null;
        this._bluez = new Bluez(device => this._onDevice(device));
    }

    _onDevice(device) {
        // Durante a troca do LDAC o fone some e reaparece várias vezes.
        if (this._recovering)
            return;
        const current = this._headset?.device;
        if (current && device && current.path === device.path &&
            current.hasControl === device.hasControl) {
            Object.assign(current, device);
            this._indicator.sync();
            return;
        }
        if (!current && !device)
            return;

        this._drop();
        if (device) {
            this._headset = new Headset(this._bluez, device, () => this._onState());
            this._indicator = new EdifierIndicator(this, this._headset);
        }
    }

    _onState() {
        this._indicator?.sync();
        if (this._ldacTarget === null || this._headset?.state.status !== 'ready')
            return;
        const label = id => LDAC_MODES.find(m => m.id === id)?.label ?? '96 kHz';
        const {ldac} = this._headset.state;
        Main.notify('LDAC do fone', ldac === this._ldacTarget
            ? `Agora em: ${label(ldac)}`
            : `O fone não aceitou ${label(this._ldacTarget)} e segue em: ${label(ldac)}`);
        this._ldacTarget = null;
    }

    async changeLdac(mode) {
        if (this._recovering)
            return;
        const bluez = this._bluez;
        const headset = this._headset;
        this._recovering = true;
        let result;
        try {
            await headset.setLdac(mode);
            headset.suspend('O fone está reiniciando. Se ele desligar, ligue-o de novo.');
            result = await bluez.recover(headset.device.path, c => codecMatches(mode, c), () => headset.suspend(
                'Procurando o fone para parear de novo. Se demorar, coloque-o em modo de ' +
                'pareamento: com ele desligado, segure o botão de ligar por uns 6 segundos.'));
        } catch (e) {
            result = 'failed';
            bluez.log(`recuperação: ${e.message}`);
        }
        if (this._bluez !== bluez)
            return;     // desativada no meio do caminho
        bluez.log(`resultado: ${result}`);
        this._recovering = false;
        this._drop();
        if (RECOVER_TEXT[result])
            Main.notify('LDAC do fone', RECOVER_TEXT[result]);
        else
            this._ldacTarget = mode;
        bluez.queueRefresh();
    }

    _drop() {
        this._headset?.destroy();
        this._headset = null;
        this._indicator?.destroy();
        this._indicator = null;
    }

    disable() {
        this._recovering = false;
        this._drop();
        this._bluez.destroy();
        this._bluez = null;
    }
}
