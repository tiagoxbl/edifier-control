import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import * as P from './protocol.js';
import {ButtonGrid, LevelSlider, vertical} from './widgets.js';

const STATUS_TEXT = {
    connecting: 'Conectando ao controle do fone…',
    failed: 'Não foi possível controlar o fone. Se o app Edifier ConneX estiver aberto no celular, feche-o e tente de novo.',
    unsupported: 'Este fone não anuncia o canal de controle da Edifier.',
};

// Cabeçalho e margens do menu em volta da área com rolagem.
const MENU_CHROME = 130;
const MENU_MIN_HEIGHT = 220;

const isOff = mode => mode.icon === 'anc-off';

const TILE_TEXT = {connecting: 'Conectando…', recovering: 'Trocando LDAC…'};

const formatFreq = f => f >= 1000 ? `${+(f / 1000).toFixed(1)}k`.replace('.', ',') : `${f}`;
const formatGain = g => {
    const db = g - P.GAIN_FLAT;
    return db > 0 ? `+${db}` : `${db}`.replace('-', '−');
};

const EdifierToggle = GObject.registerClass(
class EdifierToggle extends QuickMenuToggle {
    _init(extension, headset) {
        super._init({
            title: headset.device.name,
            toggleMode: false,
        });
        this._extension = extension;
        this._settings = extension.getSettings();
        this._headset = headset;
        this._signature = null;
        this._refs = {};
        this._lastMode = null;

        const gear = new St.Button({
            child: new St.Icon({gicon: this._gicon('settings'), icon_size: 14}),
            style_class: 'button edifier-settings',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
            accessible_name: 'Configurações',
        });
        gear.connect('clicked', () => {
            Main.panel.closeQuickSettings();
            this._extension.openPreferences();
        });
        this.menu.addHeaderSuffix(gear);

        // Os controles podem passar da altura da tela: ficam numa área com rolagem.
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);
        this.menu.box.remove_child(this._section.actor);
        this._scroll = new St.ScrollView({
            child: this._section.actor,
            hscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
        });
        this.menu.box.add_child(this._scroll);
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._limitHeight();
        });

        this.connect('clicked', () => this._toggleAnc());
        this._settings.connectObject('changed::eq-names', () => {
            this._signature = null;
            this.sync();
        }, this);
        this.sync();
    }

    _limitHeight() {
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const bottom = this.get_transformed_position()[1] + this.height;
        const free = (area.y + area.height - bottom) / scaleFactor - MENU_CHROME;
        // Sem posição ainda (central abrindo neste instante): fica sem limite.
        if (!Number.isFinite(free))
            return;
        this._scroll.style = `max-height: ${Math.max(MENU_MIN_HEIGHT, Math.floor(free))}px;`;
    }

    // O clique no bloco alterna entre desligado e o último modo usado.
    _toggleAnc() {
        const {status, anc} = this._headset.state;
        const modes = status === 'ready' && anc ? P.ancModes(anc.group) : [];
        const off = modes.find(isOff);
        if (!off) {
            this.menu.open(true);
            return;
        }
        const on = modes.find(m => m.id === this._lastMode) ?? modes.find(m => !isOff(m));
        this._headset.setAnc(anc.mode === off.id ? on.id : off.id);
    }

    _gicon(name) {
        return Gio.icon_new_for_string(`${this._extension.path}/icons/bbm-${name}-symbolic.svg`);
    }

    _eqNames() {
        const custom = this._settings.get_strv('eq-names').filter(Boolean);
        return custom.length ? custom : P.eqGroup(this._headset.state.functions).names;
    }

    // Recria os controles só quando muda o que o fone oferece; no resto, atualiza os valores.
    sync() {
        const s = this._headset.state;
        const signature = JSON.stringify([
            s.status, s.anc?.group,
            s.ldac !== null, s.eq !== null, s.bands?.map(b => b.freq),
        ]);
        if (signature !== this._signature) {
            this._signature = signature;
            this._build();
        }
        this._update();
    }

    _addBox(title) {
        const item = new PopupMenu.PopupBaseMenuItem({
            activate: false, hover: false, can_focus: false, style_class: 'edifier-item',
        });
        const box = new St.BoxLayout({...vertical, x_expand: true, style_class: 'edifier-box'});
        item.add_child(box);
        this._section.addMenuItem(item);
        if (title) {
            box.add_child(new St.Label({
                text: title, style_class: 'edifier-title', x_align: Clutter.ActorAlign.CENTER,
            }));
        }
        return box;
    }

    _note(box, text = '') {
        const label = new St.Label({
            text, style_class: 'edifier-note', x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.set({
            line_wrap: true,
            ellipsize: Pango.EllipsizeMode.NONE,
            line_alignment: Pango.Alignment.CENTER,
        });
        box.add_child(label);
        return label;
    }

    _build() {
        this._section.removeAll();
        this._refs = {};
        this._ldacPending = null;
        const s = this._headset.state;

        if (s.status === 'ready') {
            if (s.anc)
                this._buildAnc(s);
            if (s.ldac !== null)
                this._buildLdac();
            if (s.eq !== null || s.bands)
                this._buildEq(s);
            if (!s.anc && s.ldac === null && s.eq === null && !s.bands)
                this._note(this._addBox(), 'O fone respondeu, mas não informou nenhum controle conhecido.');
        } else {
            this._refs.message = this._note(this._addBox(), s.message ?? STATUS_TEXT[s.status]);
            if (s.status === 'failed')
                this._section.addAction('Tentar de novo', () => this._headset.retry());
        }

        this._section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._section.addAction('Copiar diagnóstico', () => this._copyDiagnostics());
    }

    _buildAnc(s) {
        const box = this._addBox('Controle de ruído');
        const modes = P.ancModes(s.anc.group);
        if (!modes.length) {
            this._note(box, `Conjunto de modos desconhecido (${s.anc.group}).`);
            return;
        }
        this._refs.anc = new ButtonGrid({
            title: 'Controle de ruído',
            perRow: modes.length > 4 ? 3 : modes.length,
            options: modes.map(m => ({...m, gicon: this._gicon(m.icon)})),
            onSelect: id => this._headset.setAnc(id),
        });
        box.add_child(this._refs.anc);
        this._refs.rejected = this._note(box);
        if (modes.some(m => m.adjustable)) {
            this._refs.level = new LevelSlider({
                min: P.AMBIENT_MIN, max: P.AMBIENT_MAX, title: 'Nível do som ambiente',
                start: 'Nível', format: formatGain,
                onCommit: v => this._headset.setAnc(this._headset.state.anc.mode, v),
            });
            box.add_child(this._refs.level);
        }
    }

    _buildLdac() {
        const box = this._addBox('LDAC');
        this._refs.ldac = new ButtonGrid({
            title: 'LDAC', perRow: 2, options: P.LDAC_MODES,
            onSelect: id => {
                this._ldacPending = id === this._headset.state.ldac ? null : id;
                this._update();
            },
        });
        box.add_child(this._refs.ldac);
        this._refs.ldac96 = this._note(box, 'O fone está em 96 kHz. Escolha 48 kHz para trocar.');

        const confirm = new St.BoxLayout({...vertical, x_expand: true, style_class: 'edifier-bands'});
        this._refs.ldacConfirm = confirm;
        this._note(confirm, 'O som para e o fone reconecta. Se ele esquecer este computador, ' +
            'a extensão pareia de novo; pode levar um minuto.');
        confirm.add_child(new ButtonGrid({
            title: 'Confirmar LDAC', perRow: 2,
            options: [{id: false, label: 'Cancelar'}, {id: true, label: 'Trocar'}],
            onSelect: ok => {
                const mode = this._ldacPending;
                this._ldacPending = null;
                this._update();
                if (ok && mode !== null)
                    this._extension.changeLdac(mode);
            },
        }));
        box.add_child(confirm);
    }

    _buildEq(s) {
        const box = this._addBox('Equalizador');
        if (s.eq !== null) {
            const names = this._eqNames();
            this._refs.eq = new ButtonGrid({
                title: 'Equalizador', perRow: names.length === 4 ? 2 : 3,
                options: names.map((label, id) => ({id, label})),
                onSelect: id => this._headset.setEq(id),
            });
            box.add_child(this._refs.eq);
        }
        if (s.bands) {
            const bands = new St.BoxLayout({...vertical, x_expand: true, style_class: 'edifier-bands'});
            box.add_child(bands);
            this._refs.bandsBox = bands;
            this._note(bands, 'Ajuste personalizado');
            this._refs.bands = s.bands.map((band, i) => {
                const slider = new LevelSlider({
                    min: P.GAIN_MIN, max: P.GAIN_MAX, title: `${band.freq} Hz`,
                    start: formatFreq(band.freq), format: formatGain,
                    onCommit: v => this._headset.setBand(i, v),
                });
                bands.add_child(slider);
                return slider;
            });
        }
    }

    _update() {
        const s = this._headset.state;
        const r = this._refs;
        const {codec, name} = this._headset.device;
        const ready = s.status === 'ready';
        const mode = ready && s.anc
            ? P.ancModes(s.anc.group).find(m => m.id === s.anc.mode) : null;
        if (mode && !isOff(mode))
            this._lastMode = mode.id;

        const gicon = this._gicon(mode?.icon ?? 'headphone1');
        const battery = s.battery === null ? '' : `${s.battery}% · `;
        const audio = codec && s.status !== 'recovering' ? `Áudio em ${codec}` : 'Sem áudio neste computador';
        this.set({
            gicon,
            title: name,
            subtitle: mode?.label ?? TILE_TEXT[s.status] ?? null,
            checked: !!mode && !isOff(mode),
        });
        this.menu.setHeader(gicon, name, battery + audio);

        r.anc?.setActive(s.anc.mode);
        if (r.level) {
            r.level.visible = !!P.ancModes(s.anc.group).find(m => m.id === s.anc.mode)?.adjustable;
            r.level.setValue(s.anc.level);
        }
        if (r.rejected) {
            const label = P.ancModes(s.anc.group).find(m => m.id === s.rejectedMode)?.label;
            r.rejected.visible = !!label;
            r.rejected.text = `O fone não aceitou o modo ${label}.`;
        }
        r.ldac?.setActive(this._ldacPending ?? s.ldac);
        if (r.ldac96)
            r.ldac96.visible = this._ldacPending === null && s.ldac === P.LDAC_96;
        if (r.ldacConfirm)
            r.ldacConfirm.visible = this._ldacPending !== null;
        if (r.message)
            r.message.text = s.message ?? STATUS_TEXT[s.status];
        r.eq?.setActive(s.eq);
        if (r.bandsBox) {
            // As bandas só têm efeito no preset personalizado.
            const {custom} = P.eqGroup(s.functions);
            r.bandsBox.visible = custom === null || s.eq === null || s.eq === custom;
        }
        r.bands?.forEach((slider, i) => slider.setValue(s.bands[i].gain));
    }

    async _copyDiagnostics() {
        const text = await this._headset.diagnostics();
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        Main.notify('Edifier Control', 'Diagnóstico copiado para a área de transferência.');
    }
});

// Só o bloco nos Ajustes rápidos; nenhum ícone na barra superior.
export const EdifierIndicator = GObject.registerClass(
class EdifierIndicator extends SystemIndicator {
    _init(extension, headset) {
        super._init();
        this._toggle = new EdifierToggle(extension, headset);
        this.quickSettingsItems.push(this._toggle);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this);
    }

    sync() {
        this._toggle.sync();
    }

    destroy() {
        // O Shell não destrói o menu junto com o bloco; aberto, ele ficaria preso na tela.
        const {menu} = this._toggle;
        menu.close(PopupAnimation.NONE);
        menu.destroy();
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});
