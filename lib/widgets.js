import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

export const vertical = parseInt(Config.PACKAGE_VERSION) >= 48
    ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true};

// Botões mutuamente exclusivos, em linhas de `perRow`.
export const ButtonGrid = GObject.registerClass(
class EdifierButtonGrid extends St.BoxLayout {
    _init({options, perRow, title, onSelect}) {
        super._init({...vertical, x_expand: true, style_class: 'edifier-grid'});
        this._buttons = new Map();
        for (let i = 0; i < options.length; i += perRow) {
            const row = new St.Widget({
                layout_manager: new Clutter.BoxLayout({homogeneous: true}),
                x_expand: true,
                style_class: 'edifier-row',
            });
            for (const {id, label, gicon} of options.slice(i, i + perRow)) {
                const text = new St.Label({text: label, x_align: Clutter.ActorAlign.CENTER});
                text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                const content = new St.BoxLayout({...vertical, x_expand: true});
                if (gicon)
                    content.add_child(new St.Icon({gicon, style_class: 'popup-menu-icon'}));
                content.add_child(text);
                const button = new St.Button({
                    child: content,
                    can_focus: true,
                    x_expand: true,
                    style_class: `button edifier-button${gicon ? ' edifier-icon-button' : ''}`,
                    accessible_name: `${title}: ${label}`,
                });
                button.connect('clicked', () => onSelect(id));
                this._buttons.set(id, button);
                row.add_child(button);
            }
            this.add_child(row);
        }
    }

    setActive(id) {
        for (const [key, button] of this._buttons)
            button.checked = key === id;
    }
});

// Controle deslizante de valores inteiros. `onCommit` só é chamado quando o valor assenta.
export const LevelSlider = GObject.registerClass(
class EdifierLevelSlider extends St.BoxLayout {
    _init({min, max, title, start, format, onCommit}) {
        super._init({x_expand: true, style_class: 'edifier-slider'});
        Object.assign(this, {_min: min, _max: max, _format: format, _onCommit: onCommit});
        this._value = null;
        this._timeoutId = 0;

        this.add_child(new St.Label({
            text: start, style_class: 'edifier-slider-start', y_align: Clutter.ActorAlign.CENTER,
        }));
        this._slider = new Slider(0);
        this._slider.set({
            x_expand: true, y_align: Clutter.ActorAlign.CENTER, accessible_name: title,
        });
        this.add_child(this._slider);
        this._label = new St.Label({
            style_class: 'edifier-slider-value', y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);

        this._slider.connect('notify::value', () => {
            if (this._updating)
                return;
            this._label.text = this._format(this._current());
            this._schedule();
        });
        this._slider.connect('drag-begin', () => {
            this._dragging = true;
        });
        this._slider.connect('drag-end', () => {
            this._dragging = false;
            this._schedule();
        });
        this.connect('destroy', () => this._clear());
    }

    _current() {
        return Math.round(this._min + this._slider.value * (this._max - this._min));
    }

    _clear() {
        if (this._timeoutId)
            clearTimeout(this._timeoutId);
        this._timeoutId = 0;
    }

    _schedule() {
        this._clear();
        this._timeoutId = setTimeout(() => {
            this._timeoutId = 0;
            if (this._dragging)
                return;
            const value = this._current();
            if (value !== this._value)
                this._onCommit(value);
            this._value = value;
        }, 350);
    }

    setValue(value) {
        // Não puxa o controle da mão de quem está mexendo nele.
        if (this._dragging || this._timeoutId)
            return;
        this._value = value;
        this._updating = true;
        this._slider.value = (Math.max(this._min, Math.min(this._max, value)) - this._min) /
            (this._max - this._min);
        this._updating = false;
        this._label.text = this._format(value);
    }
});
