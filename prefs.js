import Adw from 'gi://Adw';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const MAX_PRESETS = 8;

export default class EdifierPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: 'Nomes dos presets do equalizador',
            description: 'Se um botão do equalizador ativar um som diferente do nome, escreva aqui ' +
                'os nomes na ordem dos botões. Deixe tudo vazio para usar os nomes automáticos.',
        });
        const saved = settings.get_strv('eq-names');
        const rows = [];
        const save = () => {
            const names = rows.map(r => r.text.trim());
            while (names.length && !names.at(-1))
                names.pop();
            // Uma lacuna no meio deslocaria os códigos dos botões seguintes.
            settings.set_strv('eq-names', names.map((n, i) => n || `Preset ${i + 1}`));
        };
        for (let i = 0; i < MAX_PRESETS; i++) {
            const row = new Adw.EntryRow({
                title: `Botão ${i + 1}`, text: saved[i] ?? '', show_apply_button: true,
            });
            row.connect('apply', save);
            rows.push(row);
            group.add(row);
        }
        page.add(group);
        window.add(page);
    }
}
